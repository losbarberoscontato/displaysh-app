-- Preserve cancellation requests as a reversible, auditable workflow for both
-- legacy-cycle subscriptions and SESSION_BUNDLE_V1 subscriptions.
alter table public.customer_subscription_cancellation_requests
  add column last_bundle_session_id uuid,
  add column withdrawn_by uuid references auth.users(id),
  add column withdrawn_at timestamptz,
  add constraint customer_subscription_cancellations_bundle_session_fk
    foreign key (last_bundle_session_id, organization_id)
    references public.subscription_bundle_sessions(id, organization_id);

alter table public.customer_subscription_cancellation_requests
  drop constraint customer_subscription_cancellation_requests_status_check,
  add constraint customer_subscription_cancellation_requests_status_check
    check (status in ('PENDING', 'CONFIRMED', 'WITHDRAWN')),
  drop constraint customer_subscription_cancellation_requests_check,
  add constraint customer_subscription_cancellation_request_metadata_check
    check (
      (status = 'PENDING' and confirmed_by is null and confirmed_at is null
        and withdrawn_by is null and withdrawn_at is null)
      or (status = 'CONFIRMED' and confirmed_by is not null and confirmed_at is not null
        and withdrawn_by is null and withdrawn_at is null)
      or (status = 'WITHDRAWN' and confirmed_by is null and confirmed_at is null
        and withdrawn_by is not null and withdrawn_at is not null)
    );

-- Cancellation notifications are events. Keep the existing one-per-subscription
-- behavior for other notification kinds while allowing a new row for every request
-- and withdrawal, each protected by a stable event key.
alter table public.manager_notifications add column event_key text;
drop index if exists public.manager_notifications_subscription_unique;
create unique index manager_notifications_subscription_unique
  on public.manager_notifications (organization_id, recipient_user_id, kind, subscription_id)
  where subscription_id is not null and kind <> 'SUBSCRIPTION_CANCELLATION_REQUEST';
create unique index manager_notifications_event_key_unique
  on public.manager_notifications (organization_id, recipient_user_id, event_key)
  where event_key is not null;

create or replace function public.request_customer_subscription_cancellation(
  p_organization_id uuid,
  p_subscription_id uuid,
  p_last_session_id uuid,
  p_reason text,
  p_observations text default null
)
returns public.customer_subscription_cancellation_requests
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_sub public.customer_subscriptions%rowtype;
  v_customer public.customers%rowtype;
  v_request public.customer_subscription_cancellation_requests%rowtype;
  v_model text;
  v_plan_name text;
  v_owner uuid;
  v_reason text := upper(btrim(coalesce(p_reason, '')));
  v_observations text := nullif(btrim(coalesce(p_observations, '')), '');
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'subscription cancellation request denied';
  end if;

  select * into strict v_sub
    from public.customer_subscriptions
   where id = p_subscription_id and organization_id = p_organization_id
   for update;
  if not public.is_organization_customer(p_organization_id, v_sub.customer_id) then
    raise exception using errcode = '42501', message = 'subscription cancellation request denied';
  end if;
  if v_sub.status <> 'ACTIVE' then
    raise exception using errcode = '22023', message = 'subscription cannot request cancellation';
  end if;

  select * into v_request
    from public.customer_subscription_cancellation_requests
   where organization_id = p_organization_id
     and subscription_id = v_sub.id
     and status = 'PENDING'
   for update;
  if found then return v_request; end if;

  if v_reason not in ('FINANCIAL_DIFFICULTY', 'LACK_OF_TIME', 'ADDRESS_CHANGE', 'OTHER') then
    raise exception using errcode = '22023', message = 'invalid cancellation reason';
  end if;
  if v_reason = 'OTHER' and v_observations is null then
    raise exception using errcode = '22023', message = 'cancellation observations required';
  end if;
  if char_length(coalesce(v_observations, '')) > 2000 then
    raise exception using errcode = '22023', message = 'cancellation observations too long';
  end if;

  select coalesce(version.model, 'LEGACY_CYCLE') into strict v_model
    from public.subscription_plan_versions version
   where version.id = v_sub.plan_version_id and version.organization_id = p_organization_id;
  if p_last_session_id is not null then
    if v_model = 'SESSION_BUNDLE_V1' then
      perform 1 from public.subscription_bundle_sessions session
       where session.id = p_last_session_id and session.subscription_id = v_sub.id
         and session.organization_id = p_organization_id
         and session.status in ('AVAILABLE', 'SCHEDULED');
    else
      perform 1 from public.customer_subscription_sessions session
       where session.id = p_last_session_id and session.subscription_id = v_sub.id
         and session.organization_id = p_organization_id
         and session.status in ('AVAILABLE', 'SCHEDULED');
    end if;
    if not found then
      raise exception using errcode = '22023', message = 'invalid final subscription session';
    end if;
  end if;

  select * into strict v_customer from public.customers
   where id = v_sub.customer_id and organization_id = p_organization_id;
  select name into v_plan_name from public.subscription_plans
   where id = v_sub.plan_id and organization_id = p_organization_id;

  insert into public.customer_subscription_cancellation_requests (
    organization_id, subscription_id, customer_id, status, reason, observations,
    last_session_id, last_bundle_session_id, requested_by
  ) values (
    p_organization_id, v_sub.id, v_sub.customer_id, 'PENDING', v_reason, v_observations,
    case when v_model = 'SESSION_BUNDLE_V1' then null else p_last_session_id end,
    case when v_model = 'SESSION_BUNDLE_V1' then p_last_session_id else null end,
    auth.uid()
  ) returning * into v_request;

  update public.customer_subscriptions
     set cancellation_requested_at = v_request.requested_at,
         cancellation_reason = v_reason || case when v_observations is null then '' else ': ' || v_observations end,
         updated_at = now()
   where id = v_sub.id and organization_id = p_organization_id;

  insert into public.subscription_events (
    organization_id, subscription_id, event_type, actor_user_id, idempotency_key, metadata
  ) values (
    p_organization_id, v_sub.id, 'CANCELLATION_REQUESTED', auth.uid(),
    'cancellation-requested:' || v_request.id::text,
    jsonb_build_object('request_id', v_request.id, 'reason', v_reason,
      'observations', v_observations, 'last_session_id', p_last_session_id,
      'model', v_model)
  ) on conflict (organization_id, idempotency_key) do nothing;

  for v_owner in
    select membership.user_id
      from public.organization_memberships membership
     where membership.organization_id = p_organization_id
       and membership.active and membership.role = 'OWNER'
  loop
    insert into public.manager_notifications (
      organization_id, recipient_user_id, customer_id, subscription_id,
      kind, title, body, href, event_key
    ) values (
      p_organization_id, v_owner, v_sub.customer_id, v_sub.id,
      'SUBSCRIPTION_CANCELLATION_REQUEST', 'Solicitação de cancelamento de assinatura',
      v_customer.full_name || ' solicitou cancelar ' || coalesce(v_plan_name, 'uma assinatura') || '.',
      '/gestor/clientes?cliente=' || v_sub.customer_id::text || '&assinatura=' || v_sub.id::text || '&aba=assinaturas',
      'subscription-cancellation-request:' || v_request.id::text
    ) on conflict (organization_id, recipient_user_id, event_key)
      where event_key is not null do nothing;
  end loop;

  return v_request;
exception when no_data_found then
  raise exception using errcode = 'P0002', message = 'subscription not found';
end;
$$;

revoke all on function public.request_customer_subscription_cancellation(uuid,uuid,uuid,text,text)
  from public, anon;
grant execute on function public.request_customer_subscription_cancellation(uuid,uuid,uuid,text,text)
  to authenticated;

create or replace function public.withdraw_customer_subscription_cancellation(
  p_organization_id uuid,
  p_subscription_id uuid
)
returns public.customer_subscription_cancellation_requests
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_sub public.customer_subscriptions%rowtype;
  v_customer public.customers%rowtype;
  v_request public.customer_subscription_cancellation_requests%rowtype;
  v_plan_name text;
  v_owner uuid;
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'subscription cancellation withdrawal denied';
  end if;

  select * into strict v_sub
    from public.customer_subscriptions
   where id = p_subscription_id and organization_id = p_organization_id
   for update;
  if not public.is_organization_customer(p_organization_id, v_sub.customer_id) then
    raise exception using errcode = '42501', message = 'subscription cancellation withdrawal denied';
  end if;
  if v_sub.status <> 'ACTIVE' then
    raise exception using errcode = '22023', message = 'subscription cancellation cannot be withdrawn';
  end if;

  select * into v_request
    from public.customer_subscription_cancellation_requests
   where organization_id = p_organization_id and subscription_id = v_sub.id
     and status = 'PENDING'
   for update;
  if not found then
    select * into v_request
      from public.customer_subscription_cancellation_requests
     where organization_id = p_organization_id and subscription_id = v_sub.id
       and status = 'WITHDRAWN'
     order by requested_at desc limit 1;
    if found then return v_request; end if;
    raise exception using errcode = '22023', message = 'no pending cancellation request';
  end if;

  update public.customer_subscription_cancellation_requests
     set status = 'WITHDRAWN', withdrawn_by = auth.uid(), withdrawn_at = now()
   where id = v_request.id and organization_id = p_organization_id
   returning * into v_request;

  update public.customer_subscriptions
     set cancellation_requested_at = null,
         cancellation_reason = null,
         updated_at = now()
   where id = v_sub.id and organization_id = p_organization_id;

  insert into public.subscription_events (
    organization_id, subscription_id, event_type, actor_user_id, idempotency_key, metadata
  ) values (
    p_organization_id, v_sub.id, 'CANCELLATION_REQUEST_WITHDRAWN', auth.uid(),
    'cancellation-request-withdrawn:' || v_request.id::text,
    jsonb_build_object('request_id', v_request.id, 'reason', v_request.reason)
  ) on conflict (organization_id, idempotency_key) do nothing;

  select * into strict v_customer from public.customers
   where id = v_sub.customer_id and organization_id = p_organization_id;
  select name into v_plan_name from public.subscription_plans
   where id = v_sub.plan_id and organization_id = p_organization_id;

  for v_owner in
    select membership.user_id
      from public.organization_memberships membership
     where membership.organization_id = p_organization_id
       and membership.active and membership.role = 'OWNER'
  loop
    insert into public.manager_notifications (
      organization_id, recipient_user_id, customer_id, subscription_id,
      kind, title, body, href, event_key
    ) values (
      p_organization_id, v_owner, v_sub.customer_id, v_sub.id,
      'SUBSCRIPTION_CANCELLATION_REQUEST', 'Solicitação de cancelamento retirada',
      v_customer.full_name || ' cancelou a solicitação de cancelamento de ' || coalesce(v_plan_name, 'uma assinatura') || '.',
      '/gestor/clientes?cliente=' || v_sub.customer_id::text || '&assinatura=' || v_sub.id::text || '&aba=assinaturas',
      'subscription-cancellation-withdrawn:' || v_request.id::text
    ) on conflict (organization_id, recipient_user_id, event_key)
      where event_key is not null do nothing;
  end loop;

  return v_request;
exception when no_data_found then
  raise exception using errcode = 'P0002', message = 'subscription not found';
end;
$$;

revoke all on function public.withdraw_customer_subscription_cancellation(uuid,uuid)
  from public, anon;
grant execute on function public.withdraw_customer_subscription_cancellation(uuid,uuid)
  to authenticated;

-- A manager may confirm a bundle cancellation through the newer control RPC.
-- That RPC updates the subscription but does not touch the legacy request row.
create or replace function public.confirm_pending_subscription_cancellation_request()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update public.customer_subscription_cancellation_requests
     set status = 'CONFIRMED',
         confirmed_by = coalesce(auth.uid(), requested_by),
         confirmed_at = now()
   where organization_id = new.organization_id
     and subscription_id = new.id
     and status = 'PENDING';
  return new;
end;
$$;

revoke all on function public.confirm_pending_subscription_cancellation_request() from public, anon, authenticated;
drop trigger if exists customer_subscriptions_confirm_pending_cancellation on public.customer_subscriptions;
create trigger customer_subscriptions_confirm_pending_cancellation
  after update of status on public.customer_subscriptions
  for each row
  when (old.status is distinct from new.status and new.status = 'CANCELED')
  execute function public.confirm_pending_subscription_cancellation_request();
