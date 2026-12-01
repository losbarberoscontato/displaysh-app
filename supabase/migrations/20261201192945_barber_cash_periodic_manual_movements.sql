-- Keep one open professional cash period until a manager closes it.
alter table public.barber_cash_sessions
  drop constraint if exists barber_cash_sessions_organization_id_barber_id_business_date_key,
  drop constraint if exists barber_cash_sessions_expected_cents_check;
alter table public.barber_cash_sessions
  add constraint barber_cash_sessions_id_org_barber_unique unique (id, organization_id, barber_id);

-- Older versions opened one session per service day. Merge still-open periods
-- per professional without changing or deleting any receipt.
create temporary table barber_cash_open_session_merge on commit drop as
select id, organization_id, barber_id,
       first_value(id) over (partition by organization_id, barber_id order by opened_at, id) as keep_id,
       sum(expected_cents) over (partition by organization_id, barber_id)::bigint as expected_total,
       min(business_date) over (partition by organization_id, barber_id) as first_business_date,
       min(opened_at) over (partition by organization_id, barber_id) as first_opened_at
from public.barber_cash_sessions
where status = 'OPEN';

update public.barber_cash_receipts receipt
set cash_session_id = merge.keep_id
from barber_cash_open_session_merge merge
where receipt.cash_session_id = merge.id
  and merge.id <> merge.keep_id;

update public.barber_cash_sessions session
set expected_cents = merge.expected_total,
    business_date = merge.first_business_date,
    opened_at = merge.first_opened_at,
    updated_at = now()
from barber_cash_open_session_merge merge
where session.id = merge.keep_id;

delete from public.barber_cash_sessions session
using barber_cash_open_session_merge merge
where session.id = merge.id
  and merge.id <> merge.keep_id;

create unique index barber_cash_sessions_one_open_per_barber
  on public.barber_cash_sessions (organization_id, barber_id)
  where status = 'OPEN';

alter table public.barber_cash_reconciliations
  drop constraint if exists barber_cash_reconciliations_expected_cents_check;

create table public.barber_cash_movements (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  cash_session_id uuid not null,
  barber_id uuid not null,
  kind public.financial_entry_kind not null,
  description text not null check (char_length(btrim(description)) between 2 and 500),
  issue_date date not null,
  due_date date not null,
  amount_cents bigint not null check (amount_cents > 0),
  chart_account_id uuid not null,
  financial_account_id uuid not null,
  cost_center_id uuid,
  counterparty_kind public.financial_counterparty_kind,
  customer_id uuid,
  supplier_id uuid,
  counterparty_name_snapshot text,
  document_number text,
  payment_method public.financial_payment_method not null default 'CASH',
  reference text,
  status text not null default 'PENDING_RECONCILIATION'
    check (status in ('PENDING_RECONCILIATION', 'RECONCILED', 'REVERSED')),
  idempotency_key text not null check (nullif(btrim(idempotency_key), '') is not null),
  supersedes_movement_id uuid,
  financial_entry_id uuid,
  reversed_at timestamptz,
  reversed_by uuid references auth.users(id),
  reversal_reason text,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, organization_id),
  unique (organization_id, idempotency_key),
  foreign key (cash_session_id, organization_id, barber_id)
    references public.barber_cash_sessions(id, organization_id, barber_id),
  foreign key (barber_id, organization_id) references public.barbers(id, organization_id),
  foreign key (chart_account_id, organization_id) references public.chart_of_accounts(id, organization_id),
  foreign key (financial_account_id, organization_id) references public.financial_accounts(id, organization_id),
  foreign key (cost_center_id, organization_id) references public.cost_centers(id, organization_id),
  foreign key (customer_id, organization_id) references public.customers(id, organization_id),
  foreign key (supplier_id, organization_id) references public.suppliers(id, organization_id),
  foreign key (supersedes_movement_id, organization_id) references public.barber_cash_movements(id, organization_id),
  foreign key (financial_entry_id, organization_id) references public.financial_entries(id, organization_id),
  check (due_date >= issue_date),
  check ((counterparty_kind = 'CUSTOMER' and customer_id is not null and supplier_id is null)
      or (counterparty_kind = 'SUPPLIER' and supplier_id is not null and customer_id is null)
      or (counterparty_kind is null and customer_id is null and supplier_id is null)),
  check ((status = 'REVERSED' and reversed_at is not null and reversed_by is not null and nullif(btrim(reversal_reason), '') is not null)
      or (status <> 'REVERSED' and reversed_at is null and reversed_by is null and reversal_reason is null)),
  check ((status = 'RECONCILED' and financial_entry_id is not null) or status <> 'RECONCILED')
);

create index barber_cash_movements_period_idx
  on public.barber_cash_movements (organization_id, barber_id, cash_session_id, created_at desc);

create table public.barber_cash_movement_tags (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  movement_id uuid not null,
  tag_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (movement_id, tag_id),
  foreign key (movement_id, organization_id) references public.barber_cash_movements(id, organization_id) on delete cascade,
  foreign key (tag_id, organization_id) references public.financial_tags(id, organization_id)
);

create table public.barber_cash_movement_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  movement_id uuid not null,
  event_kind text not null check (event_kind in ('CREATED', 'EDITED', 'REVERSED', 'RECONCILED')),
  details jsonb not null default '{}'::jsonb,
  idempotency_key text not null check (nullif(btrim(idempotency_key), '') is not null),
  actor_user_id uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  unique (organization_id, idempotency_key),
  foreign key (movement_id, organization_id) references public.barber_cash_movements(id, organization_id)
);

create index barber_cash_movement_events_history_idx
  on public.barber_cash_movement_events (organization_id, movement_id, created_at desc);

alter table public.barber_cash_movements enable row level security;
alter table public.barber_cash_movement_tags enable row level security;
alter table public.barber_cash_movement_events enable row level security;

create policy barber_cash_movement_owner_select on public.barber_cash_movements
  for select to authenticated using (public.is_organization_owner(organization_id));
create policy barber_cash_movement_self_select on public.barber_cash_movements
  for select to authenticated using (
    public.is_organization_barber(organization_id)
    and exists (select 1 from public.barbers barber where barber.id = barber_cash_movements.barber_id
      and barber.organization_id = barber_cash_movements.organization_id
      and barber.auth_user_id = auth.uid() and barber.active and barber.app_access_enabled and barber.cash_access_enabled)
  );
create policy barber_cash_movement_tag_owner_select on public.barber_cash_movement_tags
  for select to authenticated using (public.is_organization_owner(organization_id));
create policy barber_cash_movement_tag_self_select on public.barber_cash_movement_tags
  for select to authenticated using (
    public.is_organization_barber(organization_id)
    and exists (select 1 from public.barber_cash_movements movement
      where movement.id = barber_cash_movement_tags.movement_id
        and movement.organization_id = barber_cash_movement_tags.organization_id
        and movement.barber_id in (select barber.id from public.barbers barber where barber.auth_user_id = auth.uid()))
  );
create policy barber_cash_movement_event_owner_select on public.barber_cash_movement_events
  for select to authenticated using (public.is_organization_owner(organization_id));
create policy barber_cash_movement_event_self_select on public.barber_cash_movement_events
  for select to authenticated using (
    public.is_organization_barber(organization_id)
    and exists (select 1 from public.barber_cash_movements movement
      where movement.id = barber_cash_movement_events.movement_id
        and movement.organization_id = barber_cash_movement_events.organization_id
        and movement.barber_id in (select barber.id from public.barbers barber where barber.auth_user_id = auth.uid()))
  );
do $$ declare table_name text; begin
  foreach table_name in array array['suppliers', 'chart_of_accounts', 'cost_centers', 'financial_tags'] loop
    execute format(
      'create policy %I on public.%I for select to authenticated using (public.is_organization_barber(organization_id) and exists (select 1 from public.barbers barber where barber.organization_id = %I.organization_id and barber.auth_user_id = auth.uid() and barber.active and barber.app_access_enabled and barber.cash_access_enabled))',
      table_name || '_professional_cash_select', table_name, table_name
    );
  end loop;
end $$;

create trigger barber_cash_movement_events_append_only
  before update or delete on public.barber_cash_movement_events
  for each row execute function public.prevent_financial_ledger_mutation();

grant select on public.barber_cash_movements, public.barber_cash_movement_tags, public.barber_cash_movement_events to authenticated;
revoke insert, update, delete on public.barber_cash_movements, public.barber_cash_movement_tags, public.barber_cash_movement_events from authenticated, anon;

-- Appointment work never opens a drawer by itself; the first actual receipt
-- or expense opens the period.
create or replace function public.barber_transition_appointment(
  p_appointment_id uuid, p_expected_status public.appointment_status, p_new_status public.appointment_status
)
returns public.appointments language plpgsql security definer set search_path = public, pg_temp as $$
declare v_appointment public.appointments%rowtype; v_item public.appointment_items%rowtype; v_commission bigint;
begin
  select * into strict v_appointment from public.appointments where id = p_appointment_id for update;
  if not public.can_operate_barber_agenda(v_appointment.organization_id, v_appointment.barber_id) then raise exception using errcode = '42501', message = 'barber agenda access denied'; end if;
  if not public.organization_allows_existing_operations(v_appointment.organization_id) then raise exception using errcode = '42501', message = 'organization access does not allow appointment operations'; end if;
  if v_appointment.status <> p_expected_status then raise exception using errcode = '40001', message = 'appointment status changed concurrently'; end if;
  if not ((p_expected_status = 'CONFIRMED' and p_new_status in ('IN_SERVICE', 'NO_SHOW')) or (p_expected_status = 'IN_SERVICE' and p_new_status = 'COMPLETED')) then raise exception using errcode = '22023', message = 'invalid appointment transition'; end if;
  update public.appointments set status = p_new_status, amount_waived_cents = case when p_new_status = 'NO_SHOW' then total_cents_snapshot else amount_waived_cents end, version = version + 1 where id = p_appointment_id returning * into v_appointment;
  insert into public.appointment_status_events (organization_id, appointment_id, from_status, to_status, reason, actor_user_id) values (v_appointment.organization_id, v_appointment.id, p_expected_status, p_new_status, 'barber_' || lower(p_new_status::text), auth.uid());
  if p_new_status = 'COMPLETED' then
    for v_item in select * from public.appointment_items where appointment_id = v_appointment.id and organization_id = v_appointment.organization_id order by position loop
      v_commission := case v_item.commission_mode_snapshot when 'PERCENT' then round(v_item.list_price_cents_snapshot::numeric * v_item.commission_percentage_bps_snapshot / 10000)::bigint when 'FIXED' then v_item.commission_fixed_cents_snapshot * v_item.quantity else 0 end;
      if v_commission > 0 then insert into public.commission_ledger (organization_id, barber_id, appointment_id, appointment_item_id, kind, amount_cents, idempotency_key, earned_at, created_by) values (v_appointment.organization_id, v_appointment.barber_id, v_appointment.id, v_item.id, 'EARNED', v_commission, 'earned:' || v_appointment.id || ':' || v_item.id, now(), auth.uid()) on conflict (organization_id, idempotency_key) do nothing; end if;
    end loop;
  end if;
  return v_appointment;
exception when no_data_found then raise exception using errcode = 'P0002', message = 'appointment not found'; end;
$$;

create or replace function public.save_barber_cash_movement(
  p_organization_id uuid, p_movement_id uuid, p_kind public.financial_entry_kind,
  p_description text, p_issue_date date, p_due_date date, p_total_cents bigint,
  p_chart_account_id uuid, p_cost_center_id uuid, p_counterparty_kind public.financial_counterparty_kind,
  p_customer_id uuid, p_supplier_id uuid, p_document_number text, p_tag_ids uuid[],
  p_financial_account_id uuid, p_payment_method public.financial_payment_method,
  p_reference text, p_idempotency_key text
) returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_barber public.barbers%rowtype;
  v_session public.barber_cash_sessions%rowtype;
  v_old public.barber_cash_movements%rowtype;
  v_chart_kind public.financial_entry_kind;
  v_counterparty_name text;
  v_movement_id uuid;
  v_existing_id uuid;
  v_business_date date;
  v_old_signed bigint := 0;
  v_new_signed bigint;
  v_tags uuid[];
begin
  if p_total_cents <= 0 or nullif(btrim(p_description), '') is null
     or p_issue_date is null or p_due_date is null or p_due_date < p_issue_date
     or nullif(btrim(p_idempotency_key), '') is null then
    raise exception using errcode = '22023', message = 'valid description, dates, positive amount and idempotency key are required';
  end if;
  select * into strict v_barber from public.barbers barber
   where barber.organization_id = p_organization_id and barber.auth_user_id = auth.uid()
     and barber.active and barber.app_access_enabled and barber.cash_access_enabled;
  if not public.organization_allows_existing_operations(p_organization_id) then
    raise exception using errcode = '42501', message = 'organization access does not allow cash operations';
  end if;
  select movement.id into v_existing_id from public.barber_cash_movements movement
    where movement.organization_id = p_organization_id and movement.barber_id = v_barber.id and movement.idempotency_key = p_idempotency_key;
  if found then return v_existing_id; end if;
  if exists (select 1 from public.barber_cash_movements movement where movement.organization_id = p_organization_id and movement.idempotency_key = p_idempotency_key) then
    raise exception using errcode = '22023', message = 'idempotency key belongs to another professional';
  end if;
  if not public.is_barber_financial_account_allowed(p_organization_id, p_financial_account_id) then
    raise exception using errcode = '42501', message = 'financial account is not allowed';
  end if;
  select chart.kind into v_chart_kind from public.chart_of_accounts chart
   where chart.id = p_chart_account_id and chart.organization_id = p_organization_id and chart.active;
  if not found or v_chart_kind <> p_kind then
    raise exception using errcode = '22023', message = 'active chart account must match movement type';
  end if;
  if p_counterparty_kind = 'CUSTOMER' then
    select customer.full_name into v_counterparty_name from public.customers customer
     where customer.id = p_customer_id and customer.organization_id = p_organization_id and customer.active;
    if not found or p_supplier_id is not null then raise exception using errcode = '22023', message = 'active customer is required'; end if;
  elsif p_counterparty_kind = 'SUPPLIER' then
    select supplier.name into v_counterparty_name from public.suppliers supplier
     where supplier.id = p_supplier_id and supplier.organization_id = p_organization_id and supplier.active;
    if not found or p_customer_id is not null then raise exception using errcode = '22023', message = 'active supplier is required'; end if;
  elsif p_customer_id is not null or p_supplier_id is not null then
    raise exception using errcode = '22023', message = 'counterparty type is required';
  end if;
  if p_cost_center_id is not null and not exists (
    select 1 from public.cost_centers center where center.id = p_cost_center_id and center.organization_id = p_organization_id and center.active
  ) then raise exception using errcode = '22023', message = 'active cost center is required'; end if;
  if exists (select 1 from unnest(coalesce(p_tag_ids, '{}'::uuid[])) tag_id
    where not exists (select 1 from public.financial_tags tag where tag.id = tag_id and tag.organization_id = p_organization_id and tag.active)) then
    raise exception using errcode = '22023', message = 'all selected tags must be active and belong to the organization';
  end if;
  select array_agg(distinct tag_id) into v_tags from unnest(coalesce(p_tag_ids, '{}'::uuid[])) tag_id;
  select (now() at time zone organization.timezone)::date into v_business_date
    from public.organizations organization where organization.id = p_organization_id;

  if p_movement_id is not null then
    select * into strict v_old from public.barber_cash_movements movement where movement.id = p_movement_id for update;
    if v_old.organization_id <> p_organization_id or v_old.barber_id <> v_barber.id then
      raise exception using errcode = '42501', message = 'cash movement belongs to another professional';
    end if;
    select * into strict v_session from public.barber_cash_sessions session where session.id = v_old.cash_session_id for update;
    if v_old.status <> 'PENDING_RECONCILIATION' or v_session.status <> 'OPEN' then
      raise exception using errcode = '22023', message = 'only movements in the open cash period can be edited';
    end if;
    v_old_signed := case when v_old.kind = 'REVENUE' then v_old.amount_cents else -v_old.amount_cents end;
    update public.barber_cash_movements set status = 'REVERSED', reversed_at = now(), reversed_by = auth.uid(),
      reversal_reason = 'Substituído por edição', updated_at = now() where id = v_old.id;
    update public.barber_cash_sessions set expected_cents = expected_cents - v_old_signed, updated_at = now() where id = v_session.id;
  else
    insert into public.barber_cash_sessions (organization_id, barber_id, business_date)
      values (p_organization_id, v_barber.id, v_business_date)
      on conflict (organization_id, barber_id) where status = 'OPEN'
      do update set updated_at = now()
      returning * into v_session;
  end if;

  v_new_signed := case when p_kind = 'REVENUE' then p_total_cents else -p_total_cents end;
  insert into public.barber_cash_movements (
    organization_id, cash_session_id, barber_id, kind, description, issue_date, due_date, amount_cents,
    chart_account_id, financial_account_id, cost_center_id, counterparty_kind, customer_id, supplier_id,
    counterparty_name_snapshot, document_number, payment_method, reference, idempotency_key,
    supersedes_movement_id, created_by
  ) values (
    p_organization_id, v_session.id, v_barber.id, p_kind, btrim(p_description), p_issue_date, p_due_date, p_total_cents,
    p_chart_account_id, p_financial_account_id, p_cost_center_id, p_counterparty_kind, p_customer_id, p_supplier_id,
    v_counterparty_name, nullif(btrim(p_document_number), ''), coalesce(p_payment_method, 'CASH'), nullif(btrim(p_reference), ''),
    p_idempotency_key, p_movement_id, auth.uid()
  ) returning id into v_movement_id;
  insert into public.barber_cash_movement_tags (organization_id, movement_id, tag_id)
    select p_organization_id, v_movement_id, tag_id from unnest(coalesce(v_tags, '{}'::uuid[])) tag_id
    on conflict do nothing;
  insert into public.barber_cash_movement_events (organization_id, movement_id, event_kind, details, idempotency_key, actor_user_id)
    values (p_organization_id, v_movement_id, 'CREATED', jsonb_build_object('kind', p_kind, 'amount_cents', p_total_cents), p_idempotency_key, auth.uid());
  if p_movement_id is not null then
    insert into public.barber_cash_movement_events (organization_id, movement_id, event_kind, details, idempotency_key, actor_user_id)
      values (p_organization_id, v_old.id, 'EDITED', jsonb_build_object('replacement_movement_id', v_movement_id), p_idempotency_key || ':edit', auth.uid());
  end if;
  update public.barber_cash_sessions set expected_cents = expected_cents + v_new_signed, updated_at = now() where id = v_session.id;
  return v_movement_id;
exception when no_data_found then raise exception using errcode = 'P0002', message = 'cash movement, organization or professional not found';
end;
$$;

create or replace function public.record_barber_appointment_receipt(
  p_appointment_id uuid, p_amount_cents bigint, p_payment_method public.financial_payment_method,
  p_financial_account_id uuid, p_reference text, p_idempotency_key text
)
returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_appointment public.appointments%rowtype;
  v_barber public.barbers%rowtype;
  v_existing public.payment_transactions%rowtype;
  v_order_id uuid;
  v_transaction_id uuid;
  v_session_id uuid;
  v_receipt_id uuid;
  v_paid bigint;
  v_outstanding bigint;
  v_business_date date;
begin
  if p_amount_cents <= 0 or nullif(btrim(p_idempotency_key), '') is null then raise exception using errcode = '22023', message = 'positive payment amount and idempotency key are required'; end if;
  select * into strict v_appointment from public.appointments where id = p_appointment_id for update;
  select * into strict v_barber from public.barbers where organization_id = v_appointment.organization_id and auth_user_id = auth.uid() and active and app_access_enabled and cash_access_enabled;
  if not public.can_operate_barber_agenda(v_appointment.organization_id, v_appointment.barber_id) then raise exception using errcode = '42501', message = 'barber cannot receive this appointment'; end if;
  if v_appointment.status <> 'COMPLETED' then raise exception using errcode = '22023', message = 'only completed appointment can be received'; end if;
  if not public.is_barber_financial_account_allowed(v_appointment.organization_id, p_financial_account_id) then raise exception using errcode = '42501', message = 'financial account is not allowed'; end if;
  select * into v_existing from public.payment_transactions where organization_id = v_appointment.organization_id and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.appointment_id <> v_appointment.id or v_existing.provider <> 'MANUAL' or v_existing.kind <> 'CAPTURE'
       or v_existing.metadata ->> 'received_by_barber_id' is distinct from v_barber.id::text then
      raise exception using errcode = '22023', message = 'idempotency key belongs to another receipt';
    end if;
    return v_existing.id;
  end if;
  select coalesce(sum(case when kind in ('CAPTURE','ADJUSTMENT') then amount_cents when kind in ('REFUND','REVERSAL') then -amount_cents end), 0)
    into v_paid from public.payment_transactions where organization_id = v_appointment.organization_id and appointment_id = v_appointment.id;
  v_outstanding := greatest(v_appointment.total_cents_snapshot - v_appointment.amount_waived_cents - v_paid, 0);
  if p_amount_cents > v_outstanding then raise exception using errcode = '22023', message = 'payment exceeds outstanding balance'; end if;
  select (now() at time zone organization.timezone)::date into v_business_date from public.organizations organization where organization.id = v_appointment.organization_id;
  insert into public.barber_cash_sessions (organization_id, barber_id, business_date)
    values (v_appointment.organization_id, v_barber.id, v_business_date)
    on conflict (organization_id, barber_id) where status = 'OPEN'
    do update set updated_at = now()
    returning id into v_session_id;
  insert into public.payment_orders (organization_id, appointment_id, provider, kind, status, amount_cents, currency, idempotency_key, metadata)
    values (v_appointment.organization_id, v_appointment.id, 'MANUAL', 'BALANCE', 'PAID', p_amount_cents, v_appointment.currency, p_idempotency_key || ':order', jsonb_build_object('reference', p_reference, 'received_by_barber_id', v_barber.id)) returning id into v_order_id;
  insert into public.payment_transactions (organization_id, payment_order_id, appointment_id, provider, kind, amount_cents, currency, idempotency_key, metadata)
    values (v_appointment.organization_id, v_order_id, v_appointment.id, 'MANUAL', 'CAPTURE', p_amount_cents, v_appointment.currency, p_idempotency_key, jsonb_build_object('reference', p_reference, 'received_by_barber_id', v_barber.id)) returning id into v_transaction_id;
  insert into public.barber_cash_receipts (organization_id, cash_session_id, appointment_id, received_by_barber_id, payment_transaction_id, financial_account_id, payment_method, amount_cents, notes, created_by)
    values (v_appointment.organization_id, v_session_id, v_appointment.id, v_barber.id, v_transaction_id, p_financial_account_id, p_payment_method, p_amount_cents, nullif(btrim(p_reference), ''), auth.uid()) returning id into v_receipt_id;
  update public.barber_cash_sessions set expected_cents = expected_cents + p_amount_cents, updated_at = now() where id = v_session_id;
  return v_receipt_id;
exception when no_data_found then raise exception using errcode = '42501', message = 'barber cash access denied';
end;
$$;

create or replace function public.reverse_barber_cash_movement(
  p_movement_id uuid, p_reason text, p_idempotency_key text
) returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare v_movement public.barber_cash_movements%rowtype; v_session public.barber_cash_sessions%rowtype;
begin
  if nullif(btrim(p_reason), '') is null or nullif(btrim(p_idempotency_key), '') is null then
    raise exception using errcode = '22023', message = 'reason and idempotency key are required';
  end if;
  select * into strict v_movement from public.barber_cash_movements movement where movement.id = p_movement_id for update;
  select * into strict v_session from public.barber_cash_sessions session where session.id = v_movement.cash_session_id for update;
  if not exists (select 1 from public.barbers barber where barber.id = v_movement.barber_id and barber.organization_id = v_movement.organization_id and barber.auth_user_id = auth.uid() and barber.active and barber.app_access_enabled and barber.cash_access_enabled) then
    raise exception using errcode = '42501', message = 'barber cash access denied';
  end if;
  if exists (select 1 from public.barber_cash_movement_events where organization_id = v_movement.organization_id and movement_id = v_movement.id and idempotency_key = p_idempotency_key) then return; end if;
  if v_movement.status <> 'PENDING_RECONCILIATION' or v_session.status <> 'OPEN' then
    raise exception using errcode = '22023', message = 'only movements in the open cash period can be reversed';
  end if;
  update public.barber_cash_movements set status = 'REVERSED', reversed_at = now(), reversed_by = auth.uid(), reversal_reason = btrim(p_reason), updated_at = now() where id = v_movement.id;
  update public.barber_cash_sessions set expected_cents = expected_cents - case when v_movement.kind = 'REVENUE' then v_movement.amount_cents else -v_movement.amount_cents end, updated_at = now() where id = v_session.id;
  insert into public.barber_cash_movement_events (organization_id, movement_id, event_kind, details, idempotency_key, actor_user_id)
    values (v_movement.organization_id, v_movement.id, 'REVERSED', jsonb_build_object('reason', btrim(p_reason)), p_idempotency_key, auth.uid());
exception when no_data_found then raise exception using errcode = 'P0002', message = 'cash movement not found';
end;
$$;

-- A manual appointment receipt can be canceled by its professional while it
-- is still pending; the refund transaction and cash balance change atomically.
create or replace function public.reverse_barber_cash_receipt(
  p_receipt_id uuid, p_reason text, p_idempotency_key text
) returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_receipt public.barber_cash_receipts%rowtype;
  v_session public.barber_cash_sessions%rowtype;
  v_source public.payment_transactions%rowtype;
  v_appointment public.appointments%rowtype;
  v_order_id uuid;
  v_transaction_id uuid;
  v_existing public.payment_transactions%rowtype;
  v_refunded bigint;
begin
  if nullif(btrim(p_reason), '') is null or nullif(btrim(p_idempotency_key), '') is null then
    raise exception using errcode = '22023', message = 'reason and idempotency key are required';
  end if;
  select * into strict v_receipt from public.barber_cash_receipts where id = p_receipt_id for update;
  select * into strict v_session from public.barber_cash_sessions where id = v_receipt.cash_session_id for update;
  if not exists (select 1 from public.barbers barber where barber.id = v_receipt.received_by_barber_id and barber.organization_id = v_receipt.organization_id and barber.auth_user_id = auth.uid() and barber.active and barber.app_access_enabled and barber.cash_access_enabled) then
    raise exception using errcode = '42501', message = 'barber cash access denied';
  end if;
  select * into v_existing from public.payment_transactions where organization_id = v_receipt.organization_id and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.source_payment_transaction_id is distinct from v_receipt.payment_transaction_id or v_existing.kind <> 'REFUND' then raise exception using errcode = '22023', message = 'idempotency key belongs to another receipt reversal'; end if;
    return v_existing.id;
  end if;
  if v_receipt.status <> 'PENDING_RECONCILIATION' or v_session.status <> 'OPEN' then
    raise exception using errcode = '22023', message = 'only receipts in the open cash period can be reversed';
  end if;
  select * into strict v_source from public.payment_transactions where id = v_receipt.payment_transaction_id and organization_id = v_receipt.organization_id for update;
  select * into strict v_appointment from public.appointments where id = v_receipt.appointment_id and organization_id = v_receipt.organization_id for update;
  if v_source.provider <> 'MANUAL' or v_source.kind <> 'CAPTURE' then
    raise exception using errcode = '22023', message = 'only manual appointment receipts can be reversed by the professional';
  end if;
  select coalesce(sum(refund.amount_cents), 0)::bigint into v_refunded
    from public.payment_transactions refund
   where refund.organization_id = v_source.organization_id
     and refund.source_payment_transaction_id = v_source.id
     and refund.kind in ('REFUND', 'REVERSAL');
  if v_refunded + v_receipt.amount_cents > v_source.amount_cents then
    raise exception using errcode = '22023', message = 'receipt has already been refunded';
  end if;
  insert into public.payment_orders (organization_id, appointment_id, provider, kind, status, amount_cents, currency, idempotency_key, metadata)
    values (v_receipt.organization_id, v_appointment.id, 'MANUAL', 'REFUND', 'REFUNDED', v_receipt.amount_cents, v_appointment.currency,
      p_idempotency_key || ':order', jsonb_build_object('reason', btrim(p_reason), 'source_payment_transaction_id', v_source.id, 'received_by_barber_id', v_receipt.received_by_barber_id))
    returning id into v_order_id;
  insert into public.payment_transactions (organization_id, payment_order_id, appointment_id, provider, kind, amount_cents, currency, idempotency_key, metadata, source_payment_transaction_id)
    values (v_receipt.organization_id, v_order_id, v_appointment.id, 'MANUAL', 'REFUND', v_receipt.amount_cents, v_appointment.currency,
      p_idempotency_key, jsonb_build_object('reason', btrim(p_reason), 'source_payment_transaction_id', v_source.id), v_source.id)
    returning id into v_transaction_id;
  update public.barber_cash_receipts set status = 'REVERSED' where id = v_receipt.id;
  update public.barber_cash_sessions set expected_cents = expected_cents - v_receipt.amount_cents, updated_at = now() where id = v_session.id;
  return v_transaction_id;
exception when no_data_found then raise exception using errcode = 'P0002', message = 'cash receipt not found';
end;
$$;

-- Reconcile signed movement totals per account, then post manual items into the
-- establishment's normal financial ledger only after owner confirmation.
create or replace function public.reconcile_barber_cash_session(
  p_session_id uuid, p_reconciled_cents bigint, p_variance_reason text default null,
  p_account_breakdown jsonb default null, p_idempotency_key text default null
) returns bigint language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_session public.barber_cash_sessions%rowtype;
  v_receipt public.barber_cash_receipts%rowtype;
  v_movement public.barber_cash_movements%rowtype;
  v_variance bigint;
  v_reconciled_cents bigint;
  v_computed_expected bigint;
  v_expected_breakdown jsonb;
  v_breakdown jsonb;
  v_reconciliation_id bigint;
  v_existing public.barber_cash_reconciliations%rowtype;
  v_key text;
  v_invalid boolean;
  v_movement_entry_id uuid;
  v_tag_ids uuid[];
begin
  select * into strict v_session from public.barber_cash_sessions where id = p_session_id for update;
  perform public.require_financial_owner(v_session.organization_id, 'barber cash reconciliation');
  select * into v_existing from public.barber_cash_reconciliations where organization_id = v_session.organization_id and cash_session_id = v_session.id;
  if found then return v_existing.id; end if;
  if v_session.status <> 'OPEN' or p_reconciled_cents is null or p_reconciled_cents < 0 then
    raise exception using errcode = '22023', message = 'open session and non-negative count required';
  end if;
  v_key := coalesce(nullif(btrim(p_idempotency_key), ''), 'barber-cash-session:' || v_session.id::text);
  select * into v_existing from public.barber_cash_reconciliations where organization_id = v_session.organization_id and idempotency_key = v_key;
  if found then
    if v_existing.cash_session_id <> v_session.id then raise exception using errcode = '22023', message = 'idempotency key belongs to another reconciliation'; end if;
    return v_existing.id;
  end if;

  with account_totals as (
    select receipt.financial_account_id, sum(receipt.amount_cents)::bigint as amount_cents
      from public.barber_cash_receipts receipt where receipt.cash_session_id = v_session.id and receipt.status = 'PENDING_RECONCILIATION'
      group by receipt.financial_account_id
    union all
    select movement.financial_account_id,
      sum(case when movement.kind = 'REVENUE' then movement.amount_cents else -movement.amount_cents end)::bigint
      from public.barber_cash_movements movement where movement.cash_session_id = v_session.id and movement.status = 'PENDING_RECONCILIATION'
      group by movement.financial_account_id
  ), grouped as (select financial_account_id, sum(amount_cents)::bigint as expected_cents from account_totals group by financial_account_id)
  select coalesce(jsonb_agg(jsonb_build_object('financial_account_id', grouped.financial_account_id, 'expected_cents', grouped.expected_cents, 'reconciled_cents', greatest(grouped.expected_cents, 0)) order by grouped.financial_account_id), '[]'::jsonb)
    into v_expected_breakdown from grouped;
  select coalesce(sum(input.expected_cents), 0)::bigint into v_computed_expected
    from jsonb_to_recordset(v_expected_breakdown) as input(expected_cents bigint);
  if v_computed_expected <> v_session.expected_cents then
    raise exception using errcode = '22023', message = 'cash session balance does not match pending movements';
  end if;
  v_breakdown := case when p_account_breakdown is null then v_expected_breakdown when jsonb_typeof(p_account_breakdown) <> 'array' then null else p_account_breakdown end;
  if v_breakdown is null then raise exception using errcode = '22023', message = 'account breakdown must be an array'; end if;
  if exists (
    select input.financial_account_id from jsonb_to_recordset(v_breakdown) as input(financial_account_id uuid, expected_cents bigint, reconciled_cents bigint)
    group by input.financial_account_id having count(*) > 1
  ) or exists (
    select 1 from jsonb_to_recordset(v_breakdown) as input(financial_account_id uuid, expected_cents bigint, reconciled_cents bigint)
    where input.financial_account_id is null or input.expected_cents is null or input.reconciled_cents is null or input.reconciled_cents < 0
  ) then
    raise exception using errcode = '22023', message = 'account breakdown contains duplicate or invalid rows';
  end if;

  with input_rows as (
    select financial_account_id, expected_cents, reconciled_cents from jsonb_to_recordset(v_breakdown) as input(financial_account_id uuid, expected_cents bigint, reconciled_cents bigint)
  ), account_totals as (
    select receipt.financial_account_id, sum(receipt.amount_cents)::bigint as amount_cents
      from public.barber_cash_receipts receipt where receipt.cash_session_id = v_session.id and receipt.status = 'PENDING_RECONCILIATION' group by receipt.financial_account_id
    union all
    select movement.financial_account_id, sum(case when movement.kind = 'REVENUE' then movement.amount_cents else -movement.amount_cents end)::bigint
      from public.barber_cash_movements movement where movement.cash_session_id = v_session.id and movement.status = 'PENDING_RECONCILIATION' group by movement.financial_account_id
  ), expected_rows as (select financial_account_id, sum(amount_cents)::bigint as expected_cents from account_totals group by financial_account_id), compared as (
    select coalesce(expected_rows.financial_account_id, input_rows.financial_account_id) as financial_account_id,
      expected_rows.financial_account_id is not null as has_expected_row, input_rows.financial_account_id is not null as has_input_row,
      coalesce(expected_rows.expected_cents, 0)::bigint as expected_cents, coalesce(input_rows.expected_cents, 0)::bigint as input_expected_cents,
      coalesce(input_rows.reconciled_cents, 0)::bigint as input_reconciled_cents
    from expected_rows full join input_rows using (financial_account_id)
  ) select exists (select 1 from compared where not has_expected_row or not has_input_row or expected_cents <> input_expected_cents or input_reconciled_cents < 0) into v_invalid;
  if v_invalid then raise exception using errcode = '22023', message = 'account breakdown does not match pending cash movements'; end if;
  select coalesce(sum(input.reconciled_cents), 0)::bigint into v_reconciled_cents from jsonb_to_recordset(v_breakdown) as input(financial_account_id uuid, expected_cents bigint, reconciled_cents bigint);
  if v_reconciled_cents <> p_reconciled_cents then raise exception using errcode = '22023', message = 'reconciled total does not match account breakdown'; end if;
  v_variance := p_reconciled_cents - v_session.expected_cents;
  if v_variance <> 0 and nullif(btrim(p_variance_reason), '') is null then raise exception using errcode = '22023', message = 'variance reason is required'; end if;

  insert into public.barber_cash_reconciliations (organization_id, cash_session_id, expected_cents, reconciled_cents, variance_cents, variance_reason, reconciled_on, reconciled_by, idempotency_key)
    select v_session.organization_id, v_session.id, v_session.expected_cents, p_reconciled_cents, v_variance, nullif(btrim(p_variance_reason), ''),
      (now() at time zone organization.timezone)::date, auth.uid(), v_key from public.organizations organization where organization.id = v_session.organization_id
    returning id into v_reconciliation_id;

  select chart.id into v_movement_entry_id from public.chart_of_accounts chart
   where chart.organization_id = v_session.organization_id and chart.kind = 'REVENUE' and chart.active order by chart.code nulls last, chart.created_at limit 1;
  if exists (select 1 from public.barber_cash_receipts where cash_session_id = v_session.id and status = 'PENDING_RECONCILIATION') and v_movement_entry_id is null then
    raise exception using errcode = '22023', message = 'active revenue chart account is required';
  end if;
  for v_receipt in select * from public.barber_cash_receipts where cash_session_id = v_session.id and status = 'PENDING_RECONCILIATION' for update loop
    insert into public.appointment_receipt_classifications (organization_id, payment_transaction_id, financial_account_id, chart_account_id, payment_method, reference, created_by)
      values (v_session.organization_id, v_receipt.payment_transaction_id, v_receipt.financial_account_id, v_movement_entry_id, v_receipt.payment_method, v_receipt.notes, auth.uid())
      on conflict (organization_id, payment_transaction_id) do nothing;
    update public.barber_cash_receipts set status = 'RECONCILED' where id = v_receipt.id;
  end loop;
  for v_movement in select * from public.barber_cash_movements where cash_session_id = v_session.id and status = 'PENDING_RECONCILIATION' order by created_at, id for update loop
    select coalesce(array_agg(tag_id order by tag_id), '{}'::uuid[]) into v_tag_ids
      from public.barber_cash_movement_tags where movement_id = v_movement.id and organization_id = v_movement.organization_id;
    v_movement_entry_id := public.create_and_settle_financial_entry(
      v_movement.organization_id, v_movement.kind, v_movement.description, v_movement.issue_date, v_movement.due_date,
      v_movement.amount_cents, v_movement.chart_account_id, v_movement.cost_center_id, v_movement.financial_account_id,
      v_movement.counterparty_kind, v_movement.customer_id, v_movement.supplier_id, v_movement.document_number, v_tag_ids,
      v_movement.financial_account_id, v_movement.payment_method, v_movement.reference,
      'barber-cash-movement:' || v_movement.id::text
    );
    update public.barber_cash_movements set status = 'RECONCILED', financial_entry_id = v_movement_entry_id, updated_at = now() where id = v_movement.id;
    insert into public.barber_cash_movement_events (organization_id, movement_id, event_kind, details, idempotency_key, actor_user_id)
      values (v_movement.organization_id, v_movement.id, 'RECONCILED', jsonb_build_object('financial_entry_id', v_movement_entry_id, 'closure_id', v_reconciliation_id), 'barber-cash-movement-reconciled:' || v_movement.id::text, auth.uid());
  end loop;
  update public.barber_cash_sessions set status = 'RECONCILED', reconciled_cents = p_reconciled_cents, variance_cents = v_variance,
    variance_reason = nullif(btrim(p_variance_reason), ''), reconciled_at = now(), reconciled_by = auth.uid(), updated_at = now()
    where id = v_session.id;
  return v_reconciliation_id;
exception when no_data_found then raise exception using errcode = 'P0002', message = 'cash session not found';
end;
$$;

revoke all on function public.save_barber_cash_movement(uuid, uuid, public.financial_entry_kind, text, date, date, bigint, uuid, uuid, public.financial_counterparty_kind, uuid, uuid, text, uuid[], uuid, public.financial_payment_method, text, text),
  public.reverse_barber_cash_movement(uuid, text, text), public.reverse_barber_cash_receipt(uuid, text, text) from public, anon, service_role;
grant execute on function public.save_barber_cash_movement(uuid, uuid, public.financial_entry_kind, text, date, date, bigint, uuid, uuid, public.financial_counterparty_kind, uuid, uuid, text, uuid[], uuid, public.financial_payment_method, text, text),
  public.reverse_barber_cash_movement(uuid, text, text), public.reverse_barber_cash_receipt(uuid, text, text) to authenticated;
grant execute on function public.reconcile_barber_cash_session(uuid, bigint, text, jsonb, text) to authenticated;
