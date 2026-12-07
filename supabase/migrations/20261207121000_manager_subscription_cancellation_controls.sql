-- Persist manager-approved cancellation on bundle contracts so retained sessions
-- remain bookable after the subscription itself moves to CANCELED.
alter table public.subscription_bundle_contracts
  add column if not exists manager_cancellation_confirmed_at timestamptz;

-- Manager cancellation of a subscription cancels linked appointments through the
-- regular appointment RPC, then suppresses all queued WhatsApp notices for them.
create or replace function public.cancel_appointment(
  p_appointment_id uuid,
  p_reason text,
  p_requested_by_customer boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_appointment public.appointments%rowtype;
  v_net_paid bigint;
  v_refund_amount bigint;
  v_refund_order_id uuid;
  v_provider public.payment_provider;
  v_outcome text;
  v_actor_name text;
  v_cancelled_at timestamptz := now();
begin
  select * into strict v_appointment
    from public.appointments where id = p_appointment_id for update;
  if not (
    coalesce(auth.role(), '') = 'service_role'
    or public.is_organization_owner(v_appointment.organization_id)
    or (p_requested_by_customer and public.is_organization_customer(v_appointment.organization_id, v_appointment.customer_id))
  ) then
    raise exception using errcode = '42501', message = 'appointment cancellation denied';
  end if;
  if coalesce(auth.role(), '') <> 'service_role'
     and not public.organization_allows_existing_operations(v_appointment.organization_id) then
    raise exception using errcode = '42501', message = 'organization access does not allow appointment operations';
  end if;
  if v_appointment.status not in ('HELD', 'PENDING_PAYMENT', 'CONFIRMED') then
    raise exception using errcode = '22023', message = 'appointment cannot be canceled';
  end if;

  v_outcome := public.subscription_cancellation_outcome(
    v_appointment.service_period,
    v_appointment.cancellation_lead_minutes_snapshot
  );
  if p_requested_by_customer then
    v_actor_name := 'Próprio cliente';
  else
    select nullif(trim(display_name), '') into v_actor_name
      from public.profiles where id = auth.uid();
    v_actor_name := coalesce(v_actor_name, 'Usuário autenticado');
  end if;

  select coalesce(sum(case
    when kind in ('CAPTURE', 'ADJUSTMENT') then amount_cents
    when kind in ('REFUND', 'REVERSAL') then -amount_cents
  end), 0)::bigint into v_net_paid
    from public.payment_transactions
   where appointment_id = v_appointment.id
     and organization_id = v_appointment.organization_id;
  v_net_paid := greatest(v_net_paid, 0);
  v_refund_amount := case
    when v_outcome = 'ON_TIME' then v_net_paid
    else greatest(v_net_paid - v_appointment.deposit_required_cents_snapshot, 0)
  end;

  update public.appointments
     set status = 'CANCELED', hold_expires_at = null,
         amount_waived_cents = total_cents_snapshot, version = version + 1,
         cancellation_outcome = v_outcome,
         cancellation_actor_name = v_actor_name,
         cancelled_at = v_cancelled_at,
         cancellation_source = case when p_requested_by_customer then 'CLIENT_APP' else 'MANAGER' end
   where id = v_appointment.id;
  if not p_requested_by_customer
     and p_reason = 'Cancelamento de assinatura confirmado pelo gestor' then
    update public.notification_outbox
       set status = 'CANCELED', last_error = 'SUBSCRIPTION_CANCELLATION_NO_WHATSAPP',
           claimed_at = null, claimed_by = null, lease_expires_at = null, updated_at = now()
     where organization_id = v_appointment.organization_id and appointment_id = v_appointment.id
       and status in ('PENDING', 'FAILED', 'PROCESSING', 'SENDING');
    update public.whatsapp_automation_jobs
       set status = 'CANCELED', last_error_code = 'SUBSCRIPTION_CANCELLATION_NO_WHATSAPP',
           locked_at = null, locked_by = null, lock_expires_at = null, updated_at = now()
     where organization_id = v_appointment.organization_id and appointment_id = v_appointment.id
       and status in ('PENDING', 'PROCESSING', 'RETRY', 'FAILED');
  end if;

  insert into public.appointment_status_events (
    organization_id, appointment_id, from_status, to_status, reason, actor_user_id, metadata
  ) values (
    v_appointment.organization_id, v_appointment.id, v_appointment.status, 'CANCELED',
    left(coalesce(p_reason, 'Cancelamento solicitado'), 500), auth.uid(),
    jsonb_build_object('cancellation_outcome', v_outcome, 'cancellation_actor_name', v_actor_name, 'cancelled_at', v_cancelled_at)
  );

  update public.payment_orders
     set status = 'CANCELED', failure_code = 'APPOINTMENT_CANCELED',
         failure_message = 'Uncaptured payment canceled with appointment'
   where appointment_id = v_appointment.id
     and organization_id = v_appointment.organization_id
     and kind in ('DEPOSIT', 'FULL', 'BALANCE')
     and status in ('CREATED', 'PENDING', 'REQUIRES_ACTION');

  if v_refund_amount > 0 then
    select provider into v_provider
      from public.payment_transactions
     where appointment_id = v_appointment.id
       and organization_id = v_appointment.organization_id
       and kind = 'CAPTURE'
     order by occurred_at desc limit 1;
    v_provider := coalesce(v_provider, 'MANUAL');
    insert into public.payment_orders (
      organization_id, appointment_id, provider, kind, status, amount_cents, currency, idempotency_key, metadata
    ) values (
      v_appointment.organization_id, v_appointment.id, v_provider, 'REFUND',
      case when v_provider = 'MERCADO_PAGO' then 'CREATED'::public.payment_order_status else 'REQUIRES_ACTION'::public.payment_order_status end,
      v_refund_amount, v_appointment.currency,
      'cancellation-refund:' || v_appointment.id || ':v' || (v_appointment.version + 1),
      jsonb_build_object('reason', p_reason, 'cancellation_outcome', v_outcome)
    ) returning id into v_refund_order_id;
  end if;

  return jsonb_build_object(
    'appointment_id', v_appointment.id,
    'status', 'CANCELED',
    'refund_amount_cents', v_refund_amount,
    'refund_order_id', v_refund_order_id,
    'cancellation_outcome', v_outcome,
    'cancellation_actor_name', v_actor_name,
    'cancelled_at', v_cancelled_at
  );
exception when no_data_found then
  raise exception using errcode = 'P0002', message = 'appointment not found';
end;
$$;

revoke all on function public.cancel_appointment(uuid, text, boolean) from public, anon;
grant execute on function public.cancel_appointment(uuid, text, boolean) to authenticated;

create or replace function public.manager_cancel_customer_subscription(
  p_organization_id uuid,
  p_subscription_id uuid,
  p_reason text,
  p_observations text default null,
  p_last_cycle_id uuid default null,
  p_last_session_id uuid default null,
  p_last_installment_id uuid default null,
  p_keep_available_sessions smallint default 0,
  p_keep_future_installments smallint default 0,
  p_cancel_future_scheduled boolean default false
)
returns public.customer_subscriptions
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_sub public.customer_subscriptions%rowtype;
  v_version public.subscription_plan_versions%rowtype;
  v_contract public.subscription_bundle_contracts%rowtype;
  v_timezone text;
  v_today date;
  v_model text;
  v_scheduling_mode text;
  v_reason text := upper(btrim(coalesce(p_reason, '')));
  v_observations text := nullif(btrim(coalesce(p_observations, '')), '');
  v_cutoff_cycle smallint;
  v_cutoff_session_cycle smallint;
  v_cutoff_session_number smallint;
  v_cutoff_installment smallint;
  v_keep_sessions smallint := greatest(coalesce(p_keep_available_sessions, 0), 0);
  v_keep_installments smallint := greatest(coalesce(p_keep_future_installments, 0), 0);
  v_available_count integer;
  v_future_installment_count integer;
  v_session_to_cancel record;
  v_cycle_to_cancel record;
  v_financial_entry public.financial_entries%rowtype;
  v_active_entry_count integer;
  v_appointment_status public.appointment_status;
  v_cancelled_sessions integer := 0;
  v_cancelled_appointments integer := 0;
  v_cancelled_installments integer := 0;
  v_effective_date date;
  v_recorded_session_id uuid := p_last_session_id;
  v_recorded_cycle_id uuid := p_last_cycle_id;
  v_request_id uuid;
begin
  if auth.uid() is null or not public.is_organization_owner(p_organization_id)
     or not public.organization_allows_management_mutations(p_organization_id) then
    raise exception using errcode = '42501', message = 'subscription cancellation confirmation denied';
  end if;
  select * into strict v_sub from public.customer_subscriptions
   where id = p_subscription_id and organization_id = p_organization_id for update;
  if v_sub.status = 'CANCELED' then return v_sub; end if;
  if v_sub.status not in ('ACTIVE', 'PENDING_PAYMENT') then
    raise exception using errcode = '22023', message = 'subscription cannot be canceled';
  end if;
  select * into strict v_version from public.subscription_plan_versions
   where id = v_sub.plan_version_id and organization_id = p_organization_id;
  select timezone into strict v_timezone from public.organizations where id = p_organization_id;
  v_today := (now() at time zone coalesce(v_timezone, 'America/Sao_Paulo'))::date;
  v_model := coalesce(v_version.model, 'LEGACY_CYCLE');
  if v_model = 'SESSION_BUNDLE_V1' then
    select * into strict v_contract from public.subscription_bundle_contracts
     where subscription_id = v_sub.id and organization_id = p_organization_id for update;
    v_scheduling_mode := v_contract.scheduling_mode;
  else
    v_scheduling_mode := v_version.scheduling_mode;
  end if;
  if v_scheduling_mode not in ('FREE', 'FIXED') then
    raise exception using errcode = '22023', message = 'subscription scheduling mode is invalid';
  end if;
  if v_reason not in ('FINANCIAL_DIFFICULTY', 'LACK_OF_TIME', 'ADDRESS_CHANGE', 'OTHER') then
    raise exception using errcode = '22023', message = 'invalid cancellation reason';
  end if;
  if v_reason = 'OTHER' and v_observations is null then
    raise exception using errcode = '22023', message = 'cancellation observations required';
  end if;
  if char_length(coalesce(v_observations, '')) > 2000 then
    raise exception using errcode = '22023', message = 'cancellation observations too long';
  end if;

  if v_model = 'SESSION_BUNDLE_V1' then
    select count(*) into v_available_count from public.subscription_bundle_sessions
     where subscription_id = v_sub.id and organization_id = p_organization_id and status = 'AVAILABLE';
    select count(*) into v_future_installment_count from public.subscription_bundle_installments
     where subscription_id = v_sub.id and organization_id = p_organization_id
       and kind = 'INSTALLMENT' and due_on > v_today and status in ('OPEN', 'OVERDUE');
    if v_scheduling_mode = 'FIXED' and p_last_session_id is not null then
      select session.session_number into strict v_cutoff_session_number
        from public.subscription_bundle_sessions session
       where session.id = p_last_session_id and session.subscription_id = v_sub.id
         and session.organization_id = p_organization_id
         and session.status in ('AVAILABLE', 'SCHEDULED', 'COMPLETED', 'CONSUMED');
    elsif v_scheduling_mode = 'FREE' and p_last_session_id is not null then
      raise exception using errcode = '22023', message = 'free subscription cancellation uses a remaining session count';
    end if;
    if v_scheduling_mode = 'FIXED' and p_last_installment_id is not null then
      select installment.installment_number into strict v_cutoff_installment
        from public.subscription_bundle_installments installment
       where installment.id = p_last_installment_id and installment.subscription_id = v_sub.id
         and installment.organization_id = p_organization_id and installment.kind = 'INSTALLMENT'
         and installment.status in ('OPEN', 'OVERDUE', 'PAID');
    elsif v_scheduling_mode = 'FREE'
       and (v_keep_sessions > v_available_count or v_keep_installments > v_future_installment_count) then
      raise exception using errcode = '22023', message = 'requested remaining sessions or installments exceed available amounts';
    end if;

    update public.subscription_bundle_contracts
       set manager_cancellation_confirmed_at = coalesce(manager_cancellation_confirmed_at, now())
     where id = v_contract.id and organization_id = p_organization_id;

    if v_scheduling_mode = 'FIXED' then
      update public.subscription_bundle_sessions
         set status = 'CANCELED', canceled_at = coalesce(canceled_at, now())
       where subscription_id = v_sub.id and organization_id = p_organization_id
         and status = 'AVAILABLE'
         and (v_cutoff_session_number is null or session_number > v_cutoff_session_number);
    else
      with ranked_available as (
        select session.id, row_number() over (order by session.session_number) as sort_position
          from public.subscription_bundle_sessions session
         where session.subscription_id = v_sub.id and session.organization_id = p_organization_id
           and session.status = 'AVAILABLE'
      )
      update public.subscription_bundle_sessions session
         set status = 'CANCELED', canceled_at = coalesce(session.canceled_at, now())
        from ranked_available ranked
       where session.id = ranked.id and ranked.sort_position > v_keep_sessions;
    end if;
    get diagnostics v_cancelled_sessions = row_count;

    for v_session_to_cancel in
      select session.id, session.appointment_id
        from public.subscription_bundle_sessions session
        join public.appointments appointment
          on appointment.id = session.appointment_id and appointment.organization_id = session.organization_id
       where session.subscription_id = v_sub.id and session.organization_id = p_organization_id
         and session.status = 'SCHEDULED'
         and (
           (v_scheduling_mode = 'FIXED' and (
             (v_cutoff_session_number is not null and session.session_number > v_cutoff_session_number)
             or (v_cutoff_session_number is null and (lower(appointment.service_period) at time zone v_timezone)::date >= v_today)
           ))
           or (v_scheduling_mode = 'FREE' and coalesce(p_cancel_future_scheduled, false)
             and (lower(appointment.service_period) at time zone v_timezone)::date > v_today)
         )
       order by session.session_number
       for update of session
    loop
      select appointment.status into strict v_appointment_status from public.appointments appointment
       where appointment.id = v_session_to_cancel.appointment_id and appointment.organization_id = p_organization_id
       for update;
      if v_appointment_status in ('HELD', 'PENDING_PAYMENT', 'CONFIRMED') then
        perform public.cancel_appointment(v_session_to_cancel.appointment_id,
          'Cancelamento de assinatura confirmado pelo gestor', false);
        v_cancelled_appointments := v_cancelled_appointments + 1;
      elsif v_appointment_status not in ('CANCELED', 'NO_SHOW', 'EXPIRED') then
        raise exception using errcode = '22023', message = 'a future subscription session cannot be canceled in its current appointment state';
      end if;
      update public.subscription_bundle_sessions
         set status = 'CANCELED', appointment_id = v_session_to_cancel.appointment_id,
             canceled_at = coalesce(canceled_at, now())
       where id = v_session_to_cancel.id and organization_id = p_organization_id;
      v_cancelled_sessions := v_cancelled_sessions + 1;
    end loop;

    if v_scheduling_mode = 'FIXED' then
      update public.subscription_bundle_installments
         set status = 'CANCELED'
       where subscription_id = v_sub.id and organization_id = p_organization_id
         and kind = 'INSTALLMENT' and status in ('OPEN', 'OVERDUE') and due_on > v_today
         and (v_cutoff_installment is null or installment_number > v_cutoff_installment);
    else
      with retained_installments as (
        select installment.id
          from public.subscription_bundle_installments installment
         where installment.subscription_id = v_sub.id and installment.organization_id = p_organization_id
           and installment.kind = 'INSTALLMENT' and installment.status in ('OPEN', 'OVERDUE')
           and installment.due_on > v_today
         order by installment.installment_number
         limit v_keep_installments
      )
      update public.subscription_bundle_installments installment
         set status = 'CANCELED'
       where installment.subscription_id = v_sub.id and installment.organization_id = p_organization_id
         and installment.kind = 'INSTALLMENT' and installment.status in ('OPEN', 'OVERDUE')
         and installment.due_on > v_today
         and not exists (select 1 from retained_installments retained where retained.id = installment.id);
    end if;
    get diagnostics v_cancelled_installments = row_count;

    select greatest(v_today, coalesce(max(coalesce((session.scheduled_for at time zone v_timezone)::date, session.release_on)), v_today))
      into v_effective_date
      from public.subscription_bundle_sessions session
     where session.subscription_id = v_sub.id and session.organization_id = p_organization_id
       and session.status <> 'CANCELED';
  else
    select count(*) into v_available_count from public.customer_subscription_sessions
     where subscription_id = v_sub.id and organization_id = p_organization_id and status = 'AVAILABLE';
    select count(*) into v_future_installment_count from public.customer_subscription_cycles
     where subscription_id = v_sub.id and organization_id = p_organization_id
       and due_on > v_today and status in ('OPEN', 'OVERDUE');
    if v_scheduling_mode = 'FIXED' and p_last_cycle_id is not null then
      select cycle.cycle_number into strict v_cutoff_cycle
        from public.customer_subscription_cycles cycle
       where cycle.id = p_last_cycle_id and cycle.subscription_id = v_sub.id
         and cycle.organization_id = p_organization_id and cycle.status in ('OPEN', 'OVERDUE', 'PAID');
    elsif v_scheduling_mode = 'FREE'
       and (v_keep_sessions > v_available_count or v_keep_installments > v_future_installment_count) then
      raise exception using errcode = '22023', message = 'requested remaining sessions or installments exceed available amounts';
    end if;
    if v_scheduling_mode = 'FIXED' and p_last_session_id is not null then
      select cycle.cycle_number, session.session_number
        into strict v_cutoff_session_cycle, v_cutoff_session_number
        from public.customer_subscription_sessions session
        join public.customer_subscription_cycles cycle
          on cycle.id = session.cycle_id and cycle.organization_id = session.organization_id
       where session.id = p_last_session_id and session.subscription_id = v_sub.id
         and session.organization_id = p_organization_id
         and session.status in ('AVAILABLE', 'SCHEDULED', 'COMPLETED', 'CONSUMED');
    elsif v_scheduling_mode = 'FREE' and p_last_session_id is not null then
      raise exception using errcode = '22023', message = 'free subscription cancellation uses a remaining session count';
    end if;

    if v_scheduling_mode = 'FIXED' then
      update public.customer_subscription_sessions session
         set status = 'CANCELED', canceled_at = coalesce(session.canceled_at, now())
        from public.customer_subscription_cycles cycle
       where session.cycle_id = cycle.id and session.organization_id = cycle.organization_id
         and session.subscription_id = v_sub.id and session.organization_id = p_organization_id
         and session.status = 'AVAILABLE'
         and (v_cutoff_session_cycle is null
           or (cycle.cycle_number, session.session_number) > (v_cutoff_session_cycle, v_cutoff_session_number));
    else
      with ranked_available as (
        select session.id, row_number() over (order by cycle.cycle_number, session.session_number) as sort_position
          from public.customer_subscription_sessions session
          join public.customer_subscription_cycles cycle
            on cycle.id = session.cycle_id and cycle.organization_id = session.organization_id
         where session.subscription_id = v_sub.id and session.organization_id = p_organization_id
           and session.status = 'AVAILABLE'
      )
      update public.customer_subscription_sessions session
         set status = 'CANCELED', canceled_at = coalesce(session.canceled_at, now())
        from ranked_available ranked
       where session.id = ranked.id and ranked.sort_position > v_keep_sessions;
    end if;
    get diagnostics v_cancelled_sessions = row_count;

    for v_session_to_cancel in
      select session.id, session.appointment_id
        from public.customer_subscription_sessions session
        join public.customer_subscription_cycles cycle
          on cycle.id = session.cycle_id and cycle.organization_id = session.organization_id
        join public.appointments appointment
          on appointment.id = session.appointment_id and appointment.organization_id = session.organization_id
       where session.subscription_id = v_sub.id and session.organization_id = p_organization_id
         and session.status = 'SCHEDULED'
         and (
           (v_scheduling_mode = 'FIXED' and (
             (v_cutoff_session_cycle is not null
               and (cycle.cycle_number, session.session_number) > (v_cutoff_session_cycle, v_cutoff_session_number))
             or (v_cutoff_session_cycle is null and (lower(appointment.service_period) at time zone v_timezone)::date >= v_today)
           ))
           or (v_scheduling_mode = 'FREE' and coalesce(p_cancel_future_scheduled, false)
             and (lower(appointment.service_period) at time zone v_timezone)::date > v_today)
         )
       order by cycle.cycle_number, session.session_number
       for update of session
    loop
      select appointment.status into strict v_appointment_status from public.appointments appointment
       where appointment.id = v_session_to_cancel.appointment_id and appointment.organization_id = p_organization_id
       for update;
      if v_appointment_status in ('HELD', 'PENDING_PAYMENT', 'CONFIRMED') then
        perform public.cancel_appointment(v_session_to_cancel.appointment_id,
          'Cancelamento de assinatura confirmado pelo gestor', false);
        v_cancelled_appointments := v_cancelled_appointments + 1;
      elsif v_appointment_status not in ('CANCELED', 'NO_SHOW', 'EXPIRED') then
        raise exception using errcode = '22023', message = 'a future subscription session cannot be canceled in its current appointment state';
      end if;
      update public.customer_subscription_sessions
         set status = 'CANCELED', appointment_id = v_session_to_cancel.appointment_id,
             canceled_at = coalesce(canceled_at, now())
       where id = v_session_to_cancel.id and organization_id = p_organization_id;
      v_cancelled_sessions := v_cancelled_sessions + 1;
    end loop;

    for v_cycle_to_cancel in
      with ranked_future_cycles as (
        select cycle.id, row_number() over (order by cycle.cycle_number) as sort_position
          from public.customer_subscription_cycles cycle
         where cycle.subscription_id = v_sub.id and cycle.organization_id = p_organization_id
           and cycle.status in ('OPEN', 'OVERDUE') and cycle.due_on > v_today
      )
      select cycle.id
        from public.customer_subscription_cycles cycle
        left join ranked_future_cycles ranked on ranked.id = cycle.id
       where cycle.subscription_id = v_sub.id and cycle.organization_id = p_organization_id
         and cycle.status in ('OPEN', 'OVERDUE') and cycle.due_on > v_today
         and (
           (v_scheduling_mode = 'FIXED' and (v_cutoff_cycle is null or cycle.cycle_number > v_cutoff_cycle))
           or (v_scheduling_mode = 'FREE' and ranked.sort_position > v_keep_installments)
         )
       order by cycle.cycle_number
       for update of cycle
    loop
      select count(*) into v_active_entry_count
        from public.financial_entries entry
       where entry.organization_id = p_organization_id and entry.source = 'SUBSCRIPTION'
         and entry.subscription_cycle_id = v_cycle_to_cancel.id and entry.canceled_at is null;
      if v_active_entry_count > 1 then
        raise exception using errcode = '23514', message = 'subscription cycle has multiple active financial entries';
      end if;
      select * into v_financial_entry
        from public.financial_entries entry
       where entry.organization_id = p_organization_id and entry.source = 'SUBSCRIPTION'
         and entry.subscription_cycle_id = v_cycle_to_cancel.id and entry.canceled_at is null
       for update;
      if v_financial_entry.id is not null then
        if exists (
          select 1 from public.financial_settlements settlement
           where settlement.organization_id = p_organization_id
             and settlement.entry_id = v_financial_entry.id
        ) then
          raise exception using errcode = '22023', message = 'settled subscription cycle requires reversal';
        end if;
        perform public.cancel_financial_entry(
          v_financial_entry.id, 'Parcela encerrada pelo cancelamento da assinatura'
        );
      end if;
    end loop;

    if v_scheduling_mode = 'FIXED' then
      update public.customer_subscription_cycles
         set status = 'CANCELED', canceled_at = coalesce(canceled_at, now())
       where subscription_id = v_sub.id and organization_id = p_organization_id
         and status in ('OPEN', 'OVERDUE') and due_on > v_today
         and (v_cutoff_cycle is null or cycle_number > v_cutoff_cycle);
    else
      with retained_cycles as (
        select cycle.id
          from public.customer_subscription_cycles cycle
         where cycle.subscription_id = v_sub.id and cycle.organization_id = p_organization_id
           and cycle.status in ('OPEN', 'OVERDUE') and cycle.due_on > v_today
         order by cycle.cycle_number
         limit v_keep_installments
      )
      update public.customer_subscription_cycles cycle
         set status = 'CANCELED', canceled_at = coalesce(cycle.canceled_at, now())
       where cycle.subscription_id = v_sub.id and cycle.organization_id = p_organization_id
         and cycle.status in ('OPEN', 'OVERDUE') and cycle.due_on > v_today
         and not exists (select 1 from retained_cycles retained where retained.id = cycle.id);
    end if;
    get diagnostics v_cancelled_installments = row_count;

    if v_scheduling_mode = 'FREE' then
      select session.id into v_recorded_session_id
        from public.customer_subscription_sessions session
        join public.customer_subscription_cycles cycle
          on cycle.id = session.cycle_id and cycle.organization_id = session.organization_id
       where session.subscription_id = v_sub.id and session.organization_id = p_organization_id
         and session.status <> 'CANCELED'
       order by cycle.cycle_number desc, session.session_number desc limit 1;
      select cycle.id into v_recorded_cycle_id
        from public.customer_subscription_cycles cycle
       where cycle.subscription_id = v_sub.id and cycle.organization_id = p_organization_id
         and cycle.status <> 'CANCELED'
       order by cycle.cycle_number desc limit 1;
    end if;
    if v_scheduling_mode = 'FIXED' then
      v_recorded_cycle_id := p_last_cycle_id;
      v_recorded_session_id := p_last_session_id;
    end if;

    select greatest(v_today, coalesce(max(cycle.ends_on), v_today)) into v_effective_date
      from public.customer_subscription_cycles cycle
     where cycle.subscription_id = v_sub.id and cycle.organization_id = p_organization_id
       and cycle.status <> 'CANCELED';

    update public.customer_subscription_cancellation_requests
       set status = 'CONFIRMED', reason = v_reason, observations = v_observations,
           last_session_id = v_recorded_session_id, last_cycle_id = v_recorded_cycle_id,
           confirmed_by = auth.uid(), confirmed_at = coalesce(confirmed_at, now())
     where subscription_id = v_sub.id and organization_id = p_organization_id and status = 'PENDING'
     returning id into v_request_id;
    if v_request_id is null then
      insert into public.customer_subscription_cancellation_requests (
        organization_id, subscription_id, customer_id, status, reason, observations,
        last_session_id, last_cycle_id, requested_by, confirmed_by, confirmed_at
      ) values (
        p_organization_id, v_sub.id, v_sub.customer_id, 'CONFIRMED', v_reason, v_observations,
        v_recorded_session_id, v_recorded_cycle_id, auth.uid(), auth.uid(), now()
      ) returning id into v_request_id;
    end if;
  end if;

  update public.customer_subscriptions
     set status = 'CANCELED',
         cancellation_requested_at = coalesce(cancellation_requested_at, now()),
         cancellation_effective_date = coalesce(v_effective_date, v_today),
         cancellation_reason = left(v_reason || case when v_observations is null then '' else ': ' || v_observations end, 500),
         updated_at = now()
   where id = v_sub.id and organization_id = p_organization_id returning * into v_sub;

  insert into public.subscription_events (
    organization_id, subscription_id, event_type, actor_user_id, idempotency_key, metadata
  ) values (
    p_organization_id, v_sub.id, 'CANCELED', auth.uid(),
    case when v_model = 'SESSION_BUNDLE_V1' then 'manager-cancellation-bundle:' || v_sub.id::text
         else 'manager-cancellation:' || v_request_id::text end,
    jsonb_build_object(
      'source', 'MANAGER', 'model', v_model, 'scheduling_mode', v_scheduling_mode,
      'reason', v_reason, 'observations', v_observations,
      'last_cycle_id', v_recorded_cycle_id, 'last_session_id', v_recorded_session_id,
      'last_installment_id', p_last_installment_id,
      'keep_available_sessions', case when v_scheduling_mode = 'FREE' then v_keep_sessions else null end,
      'keep_future_installments', case when v_scheduling_mode = 'FREE' then v_keep_installments else null end,
      'cancel_future_scheduled', coalesce(p_cancel_future_scheduled, false),
      'cancelled_sessions', v_cancelled_sessions,
      'cancelled_appointments', v_cancelled_appointments,
      'cancelled_installments', v_cancelled_installments,
      'effective_date', v_sub.cancellation_effective_date
    )
  ) on conflict (organization_id, idempotency_key) do nothing;
  update public.manager_notifications set read_at = coalesce(read_at, now())
   where organization_id = p_organization_id and subscription_id = v_sub.id
     and kind = 'SUBSCRIPTION_CANCELLATION_REQUEST';
  return v_sub;
exception when no_data_found then
  raise exception using errcode = 'P0002', message = 'subscription, bundle contract or cancellation cutoff was not found';
end;
$$;

revoke all on function public.manager_cancel_customer_subscription(
  uuid, uuid, text, text, uuid, uuid, uuid, smallint, smallint, boolean
) from public, anon;
grant execute on function public.manager_cancel_customer_subscription(
  uuid, uuid, text, text, uuid, uuid, uuid, smallint, smallint, boolean
) to authenticated;

create or replace function public.get_customer_subscription_bundle_booking_context(
  p_organization_id uuid,
  p_customer_id uuid,
  p_session_id uuid
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_sub public.customer_subscriptions%rowtype;
  v_session public.subscription_bundle_sessions%rowtype;
  v_contract public.subscription_bundle_contracts%rowtype;
  v_version public.subscription_plan_versions%rowtype;
  v_service public.services%rowtype;
  v_today date;
  v_services jsonb;
  v_barbers jsonb;
begin
  if auth.uid() is null or not public.is_organization_customer(p_organization_id, p_customer_id, auth.uid()) then
    raise exception using errcode = '42501', message = 'customer booking denied';
  end if;
  select * into strict v_session from public.subscription_bundle_sessions
   where id = p_session_id and organization_id = p_organization_id;
  select * into strict v_sub from public.customer_subscriptions
   where id = v_session.subscription_id and organization_id = p_organization_id;
  select * into strict v_contract from public.subscription_bundle_contracts
   where subscription_id = v_sub.id and organization_id = p_organization_id;
  select * into strict v_version from public.subscription_plan_versions
   where id = v_sub.plan_version_id and organization_id = p_organization_id;
  select (now() at time zone org.timezone)::date into strict v_today
    from public.organizations org where org.id = p_organization_id;
  if v_sub.customer_id <> p_customer_id
     or (v_sub.status <> 'ACTIVE' and not (v_sub.status = 'CANCELED' and v_contract.manager_cancellation_confirmed_at is not null))
     or v_contract.scheduling_mode <> 'FREE' or v_session.status <> 'AVAILABLE'
     or v_session.release_on > v_today or v_contract.first_session_date > v_today
     or exists (select 1 from public.subscription_bundle_installments installment
       where installment.organization_id = p_organization_id and installment.subscription_id = v_sub.id
         and installment.due_on < v_today and installment.status in ('OPEN', 'OVERDUE')) then
    raise exception using errcode = '22023', message = 'subscription bundle session is unavailable or has overdue installments';
  end if;
  select * into strict v_service from public.services
   where id = v_contract.service_id and organization_id = p_organization_id and active;
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', v_service.id, 'name', v_service.name, 'description', v_service.description,
    'price_cents', v_contract.price_per_session_cents,
    'duration_minutes', v_contract.session_duration_minutes
  )), '[]'::jsonb) into v_services;
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', barber.id, 'name', barber.display_name, 'bio', barber.bio,
    'avatar_url', barber.avatar_url, 'service_ids', jsonb_build_array(v_service.id),
    'subscription_plan_ids', jsonb_build_array(v_sub.plan_id)
  ) order by barber.display_name), '[]'::jsonb) into v_barbers
  from public.barbers barber
  join public.barber_services barber_service on barber_service.organization_id = p_organization_id
    and barber_service.barber_id = barber.id and barber_service.service_id = v_service.id and barber_service.active
  join public.barber_subscription_plans assignment on assignment.organization_id = p_organization_id
    and assignment.barber_id = barber.id and assignment.plan_id = v_sub.plan_id and assignment.active
  where barber.organization_id = p_organization_id and barber.active
    and exists (select 1 from public.commission_rules rule where rule.organization_id = p_organization_id
      and rule.barber_id = barber.id and rule.subscription_plan_id = v_sub.plan_id
      and rule.active and rule.effective_period @> now());
  if jsonb_array_length(v_barbers) = 0 then
    raise exception using errcode = '22023', message = 'no professional is configured for this subscription service and plan';
  end if;
  return jsonb_build_object('plan_id', v_sub.plan_id, 'services', v_services, 'barbers', v_barbers);
exception when no_data_found then
  raise exception using errcode = 'P0002', message = 'subscription bundle session not found';
end;
$$;
revoke all on function public.get_customer_subscription_bundle_booking_context(uuid, uuid, uuid) from public, anon;
grant execute on function public.get_customer_subscription_bundle_booking_context(uuid, uuid, uuid) to authenticated;

create or replace function public.get_customer_subscription_bundle_slots(
  p_organization_id uuid,
  p_customer_id uuid,
  p_session_id uuid,
  p_barber_id uuid,
  p_local_date date
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_org public.organizations%rowtype;
  v_sub public.customer_subscriptions%rowtype;
  v_session public.subscription_bundle_sessions%rowtype;
  v_contract public.subscription_bundle_contracts%rowtype;
  v_version public.subscription_plan_versions%rowtype;
  v_barber public.barbers%rowtype;
  v_source record;
  v_local_start timestamp;
  v_start timestamptz;
  v_period tstzrange;
  v_occupied integer;
  v_slots jsonb := '[]'::jsonb;
  v_seen_starts timestamptz[] := array[]::timestamptz[];
  v_today date;
begin
  if auth.uid() is null or not public.is_organization_customer(p_organization_id, p_customer_id, auth.uid()) then
    raise exception using errcode = '42501', message = 'customer booking denied';
  end if;
  select * into strict v_org from public.organizations where id = p_organization_id;
  select * into strict v_session from public.subscription_bundle_sessions
   where id = p_session_id and organization_id = p_organization_id;
  select * into strict v_sub from public.customer_subscriptions
   where id = v_session.subscription_id and organization_id = p_organization_id;
  select * into strict v_contract from public.subscription_bundle_contracts
   where subscription_id = v_sub.id and organization_id = p_organization_id;
  select * into strict v_version from public.subscription_plan_versions
   where id = v_sub.plan_version_id and organization_id = p_organization_id;
  select * into strict v_barber from public.barbers
   where id = p_barber_id and organization_id = p_organization_id and active;
  v_today := (now() at time zone v_org.timezone)::date;
  if v_sub.customer_id <> p_customer_id
     or (v_sub.status <> 'ACTIVE' and not (v_sub.status = 'CANCELED' and v_contract.manager_cancellation_confirmed_at is not null))
     or v_contract.scheduling_mode <> 'FREE' or v_session.status <> 'AVAILABLE'
     or v_session.release_on > v_today or v_contract.first_session_date > v_today
     or exists (select 1 from public.subscription_bundle_installments installment
       where installment.organization_id = p_organization_id and installment.subscription_id = v_sub.id
         and installment.due_on < v_today and installment.status in ('OPEN', 'OVERDUE'))
     or date_trunc('month', p_local_date::timestamp)::date <> date_trunc('month', v_today::timestamp)::date
     or p_local_date < v_today
     or p_local_date < v_contract.first_session_date
     or not public.organization_accepts_new_bookings(p_organization_id) then
    raise exception using errcode = '22023', message = 'subscription bundle booking date is not available';
  end if;
  if not exists (select 1 from public.barber_services service_assignment where service_assignment.organization_id = p_organization_id
      and service_assignment.barber_id = p_barber_id and service_assignment.service_id = v_contract.service_id and service_assignment.active)
     or not exists (select 1 from public.barber_subscription_plans plan_assignment where plan_assignment.organization_id = p_organization_id
      and plan_assignment.barber_id = p_barber_id and plan_assignment.plan_id = v_sub.plan_id and plan_assignment.active)
     or not exists (select 1 from public.commission_rules commission_rule where commission_rule.organization_id = p_organization_id
      and commission_rule.barber_id = p_barber_id and commission_rule.subscription_plan_id = v_sub.plan_id
      and commission_rule.active and commission_rule.effective_period @> now()) then
    raise exception using errcode = '22023', message = 'professional is not configured for this subscription';
  end if;
  v_occupied := ceil(v_contract.session_duration_minutes::numeric / v_org.slot_interval_minutes)::integer
    * v_org.slot_interval_minutes;
  for v_source in
    select sources.local_start, sources.local_limit
      from (
        select p_local_date + interval_data.starts_at as local_start,
               p_local_date + interval_data.ends_at as local_limit
          from public.work_intervals interval_data
         where interval_data.organization_id = p_organization_id and interval_data.barber_id = p_barber_id
           and interval_data.active and interval_data.weekday = extract(dow from p_local_date)::smallint
        union all
        select timezone(v_org.timezone,
                 greatest(lower(exception_row.service_period), p_local_date::timestamp at time zone v_org.timezone)) as local_start,
               timezone(v_org.timezone,
                 least(upper(exception_row.service_period), (p_local_date + 1)::timestamp at time zone v_org.timezone)) as local_limit
          from public.availability_exceptions exception_row
         where exception_row.organization_id = p_organization_id and exception_row.barber_id = p_barber_id
           and exception_row.kind = 'AVAILABLE_OVERRIDE'
           and exception_row.service_period && tstzrange(p_local_date::timestamp at time zone v_org.timezone,
             (p_local_date + 1)::timestamp at time zone v_org.timezone, '[)')
      ) sources where sources.local_start < sources.local_limit
      order by sources.local_start, sources.local_limit
  loop
    v_local_start := date_trunc('day', v_source.local_start) + make_interval(mins =>
      ceil(extract(epoch from (v_source.local_start - date_trunc('day', v_source.local_start))) / 60 / v_org.slot_interval_minutes)::integer * v_org.slot_interval_minutes);
    while v_local_start + make_interval(mins => v_occupied) <= v_source.local_limit loop
      v_start := v_local_start at time zone v_org.timezone;
      v_period := tstzrange(v_start, v_start + make_interval(mins => v_occupied), '[)');
      if v_start > now() and not (v_start = any(v_seen_starts))
         and not public.organization_date_blocked(p_organization_id, v_period)
         and public.is_barber_available(p_organization_id, p_barber_id, v_period)
         and public.resolve_appointment_environment(p_organization_id, p_barber_id, v_barber.location_id, v_period, null) is not null
         and (v_barber.allow_parallel_environment_appointments or not exists (
           select 1 from public.appointments appointment where appointment.organization_id = p_organization_id
             and appointment.barber_id = p_barber_id and appointment.status in ('HELD', 'PENDING_PAYMENT', 'CONFIRMED', 'IN_SERVICE')
             and appointment.service_period && v_period)) then
        v_slots := v_slots || jsonb_build_array(jsonb_build_object('starts_at', v_start, 'ends_at', upper(v_period)));
        v_seen_starts := array_append(v_seen_starts, v_start);
      end if;
      v_local_start := v_local_start + make_interval(mins => v_org.slot_interval_minutes);
    end loop;
  end loop;
  return jsonb_build_object('duration_minutes', v_contract.session_duration_minutes,
    'occupied_minutes', v_occupied, 'total_cents', 0, 'slots', v_slots);
exception when no_data_found then
  raise exception using errcode = 'P0002', message = 'subscription bundle session or professional not found';
end;
$$;
revoke all on function public.get_customer_subscription_bundle_slots(uuid, uuid, uuid, uuid, date) from public, anon;
grant execute on function public.get_customer_subscription_bundle_slots(uuid, uuid, uuid, uuid, date) to authenticated;

create or replace function public.book_customer_subscription_bundle_session(
  p_organization_id uuid,
  p_customer_id uuid,
  p_session_id uuid,
  p_barber_id uuid,
  p_starts_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_session public.subscription_bundle_sessions%rowtype;
  v_sub public.customer_subscriptions%rowtype;
  v_contract public.subscription_bundle_contracts%rowtype;
  v_org public.organizations%rowtype;
  v_local_date date;
  v_week_start date;
  v_week_count integer;
  v_month_count integer;
  v_month_start date;
  v_today date;
  v_appointment_id uuid;
begin
  if not public.is_organization_customer(p_organization_id, p_customer_id) then
    raise exception using errcode = '42501', message = 'customer booking denied';
  end if;
  select * into strict v_session from public.subscription_bundle_sessions
   where id = p_session_id and organization_id = p_organization_id and deleted_at is null for update;
  select * into strict v_sub from public.customer_subscriptions
   where id = v_session.subscription_id and organization_id = p_organization_id for update;
  select * into strict v_contract from public.subscription_bundle_contracts
   where subscription_id = v_sub.id and organization_id = p_organization_id;
  select * into strict v_org from public.organizations where id = p_organization_id;
  v_today := (now() at time zone v_org.timezone)::date;
  v_local_date := (p_starts_at at time zone v_org.timezone)::date;
  v_week_start := date_trunc('week', v_local_date::timestamp)::date;
  v_month_start := date_trunc('month', v_local_date::timestamp)::date;
  if v_sub.customer_id <> p_customer_id
     or (v_sub.status <> 'ACTIVE' and not (v_sub.status = 'CANCELED' and v_contract.manager_cancellation_confirmed_at is not null))
     or v_contract.scheduling_mode <> 'FREE' or v_session.status <> 'AVAILABLE'
     or v_session.release_on > v_today or v_contract.first_session_date > v_today
     or date_trunc('month', v_local_date::timestamp)::date <> date_trunc('month', v_today::timestamp)::date
     or v_local_date < v_contract.first_session_date or p_starts_at <= now()
     or not public.organization_accepts_new_bookings(p_organization_id) then
    raise exception using errcode = '22023', message = 'subscription bundle session is not available this month';
  end if;
  if exists (select 1 from public.subscription_bundle_installments installment
      where installment.organization_id = p_organization_id and installment.subscription_id = v_sub.id
        and installment.due_on < v_today and installment.status in ('OPEN', 'OVERDUE')) then
    raise exception using errcode = '22023', message = 'subscription_overdue_installment';
  end if;
  if v_contract.sessions_per_month is not null then
    select count(*) into v_month_count from public.subscription_bundle_sessions session
     where session.organization_id = p_organization_id and session.subscription_id = v_sub.id
       and session.deleted_at is null and session.status in ('SCHEDULED', 'COMPLETED') and session.scheduled_for is not null
       and (session.scheduled_for at time zone v_org.timezone)::date >= v_month_start
       and (session.scheduled_for at time zone v_org.timezone)::date < (v_month_start + interval '1 month')::date;
    if v_month_count >= v_contract.sessions_per_month then
      raise exception using errcode = '22023', message = 'subscription_monthly_booking_limit';
    end if;
  else
    select count(*) into v_week_count from public.subscription_bundle_sessions session
     where session.organization_id = p_organization_id and session.subscription_id = v_sub.id
       and session.deleted_at is null and session.status in ('SCHEDULED', 'COMPLETED') and session.scheduled_for is not null
       and (session.scheduled_for at time zone v_org.timezone)::date >= v_week_start
       and (session.scheduled_for at time zone v_org.timezone)::date < v_week_start + 7;
    if v_week_count >= v_contract.sessions_per_week then
      raise exception using errcode = '22023', message = 'subscription_weekly_booking_limit';
    end if;
  end if;
  v_appointment_id := public.create_subscription_bundle_appointment(
    p_organization_id, p_customer_id, v_sub.id, v_session.id, p_barber_id,
    null, p_starts_at, auth.uid(), 'CUSTOMER'
  );
  return jsonb_build_object('appointment_id', v_appointment_id,
    'subscription_bundle_session_id', v_session.id, 'session_number', v_session.session_number);
exception when no_data_found then
  raise exception using errcode = 'P0002', message = 'subscription bundle session not found';
end;
$$;
revoke all on function public.book_customer_subscription_bundle_session(uuid, uuid, uuid, uuid, timestamptz) from public, anon;
grant execute on function public.book_customer_subscription_bundle_session(uuid, uuid, uuid, uuid, timestamptz) to authenticated;

create or replace function public.cancel_customer_subscription_bundle_session(
  p_organization_id uuid,
  p_customer_id uuid,
  p_session_id uuid,
  p_reason text default 'Cancelada pelo cliente'
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_session public.subscription_bundle_sessions%rowtype;
  v_sub public.customer_subscriptions%rowtype;
  v_contract public.subscription_bundle_contracts%rowtype;
  v_appointment public.appointments%rowtype;
begin
  if not public.is_organization_customer(p_organization_id, p_customer_id) then
    raise exception using errcode = '42501', message = 'session cancellation denied';
  end if;
  select * into strict v_session from public.subscription_bundle_sessions
   where id = p_session_id and organization_id = p_organization_id for update;
  select * into strict v_sub from public.customer_subscriptions
   where id = v_session.subscription_id and organization_id = p_organization_id for update;
  select * into strict v_contract from public.subscription_bundle_contracts
   where subscription_id = v_sub.id and organization_id = p_organization_id;
  if v_sub.customer_id <> p_customer_id
     or (v_sub.status <> 'ACTIVE' and not (v_sub.status = 'CANCELED' and v_contract.manager_cancellation_confirmed_at is not null))
     or v_session.status <> 'SCHEDULED' or v_session.appointment_id is null then
    raise exception using errcode = '22023', message = 'subscription bundle session is not scheduled';
  end if;
  select * into strict v_appointment from public.appointments
   where id = v_session.appointment_id and organization_id = p_organization_id for update;
  perform public.cancel_appointment(v_appointment.id, left(coalesce(p_reason, 'Cancelada pelo cliente'), 500), true);
  return jsonb_build_object('session_id', v_session.id,
    'status', (select session.status from public.subscription_bundle_sessions session where session.id = v_session.id));
exception when no_data_found then
  raise exception using errcode = 'P0002', message = 'subscription bundle session not found';
end;
$$;
revoke all on function public.cancel_customer_subscription_bundle_session(uuid, uuid, uuid, text) from public, anon;
grant execute on function public.cancel_customer_subscription_bundle_session(uuid, uuid, uuid, text) to authenticated;

notify pgrst, 'reload schema';
