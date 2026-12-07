-- Free subscription sessions are booked only in their release month and only
-- for dates in the organization's current month. A later release day in the
-- same month does not hide the session; the first-session date still limits
-- the earliest appointment date.

create or replace function public.get_customer_subscription_booking_context(
  p_organization_id uuid,
  p_customer_id uuid,
  p_subscription_session_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_subscription_id uuid;
  v_plan_id uuid;
  v_plan_version_id uuid;
  v_scheduling_mode text;
  v_cycle_start date;
  v_timezone text;
  v_today date;
  v_services jsonb;
  v_barbers jsonb;
begin
  if auth.uid() is null
     or not public.is_organization_customer(p_organization_id, p_customer_id, auth.uid()) then
    raise exception using errcode = '42501', message = 'customer booking denied';
  end if;

  select subscription.id, subscription.plan_id, subscription.plan_version_id,
         version.scheduling_mode, cycle.starts_on, organization.timezone
    into strict v_subscription_id, v_plan_id, v_plan_version_id, v_scheduling_mode, v_cycle_start, v_timezone
    from public.customer_subscription_sessions session
    join public.customer_subscriptions subscription
      on subscription.id = session.subscription_id
     and subscription.organization_id = session.organization_id
    join public.subscription_plan_versions version
      on version.id = subscription.plan_version_id
     and version.organization_id = subscription.organization_id
    join public.customer_subscription_cycles cycle
      on cycle.id = session.cycle_id
     and cycle.organization_id = session.organization_id
    join public.organizations organization
      on organization.id = session.organization_id
   where session.id = p_subscription_session_id
     and session.organization_id = p_organization_id
     and session.status = 'AVAILABLE'
     and subscription.customer_id = p_customer_id
     and subscription.status = 'ACTIVE';

  v_today := (now() at time zone v_timezone)::date;
  if v_scheduling_mode = 'FREE' and (
      date_trunc('month', v_cycle_start::timestamp)::date <> date_trunc('month', v_today::timestamp)::date
      or exists (
        select 1
        from public.customer_subscription_cycles overdue_cycle
        where overdue_cycle.organization_id = p_organization_id
          and overdue_cycle.subscription_id = v_subscription_id
          and overdue_cycle.due_on < v_today
          and overdue_cycle.status in ('OPEN', 'OVERDUE')
      )
    ) then
    raise exception using errcode = '22023', message = 'subscription session is unavailable this month or has overdue installments';
  end if;

  if exists (
    select 1
      from public.subscription_plan_services plan_service
      left join public.services service
        on service.id = plan_service.service_id
       and service.organization_id = plan_service.organization_id
     where plan_service.organization_id = p_organization_id
       and plan_service.plan_version_id = v_plan_version_id
       and (service.id is null or not service.active)
  ) then
    raise exception using errcode = '22023', message = 'subscription plan contains inactive services';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', service.id,
    'name', plan_service.service_name_snapshot,
    'description', service.description,
    'price_cents', plan_service.list_price_cents_snapshot,
    'duration_minutes', plan_service.duration_minutes_snapshot
  ) order by plan_service.position, service.id), '[]'::jsonb)
    into v_services
    from public.subscription_plan_services plan_service
    join public.services service
      on service.id = plan_service.service_id
     and service.organization_id = plan_service.organization_id
   where plan_service.organization_id = p_organization_id
     and plan_service.plan_version_id = v_plan_version_id
     and service.active;

  if jsonb_array_length(v_services) = 0 then
    raise exception using errcode = '22023', message = 'subscription plan has no active services';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', barber.id,
    'name', barber.display_name,
    'bio', barber.bio,
    'avatar_url', barber.avatar_url,
    'service_ids', v_services_ids.ids,
    'subscription_plan_ids', jsonb_build_array(v_plan_id)
  ) order by barber.display_name), '[]'::jsonb)
    into v_barbers
    from public.barbers barber
    join public.barber_subscription_plans assignment
      on assignment.organization_id = barber.organization_id
     and assignment.barber_id = barber.id
     and assignment.plan_id = v_plan_id
     and assignment.active
    cross join lateral (
      select coalesce(jsonb_agg((service.value ->> 'id')::uuid order by service.ordinality), '[]'::jsonb) as ids
        from jsonb_array_elements(v_services) with ordinality as service(value, ordinality)
    ) v_services_ids
   where barber.organization_id = p_organization_id
     and barber.active
     and not exists (
       select 1
         from public.subscription_plan_services plan_service
         join public.services service
           on service.id = plan_service.service_id
          and service.organization_id = plan_service.organization_id
        where plan_service.organization_id = p_organization_id
          and plan_service.plan_version_id = v_plan_version_id
          and service.active
          and not exists (
            select 1
              from public.barber_services barber_service
             where barber_service.organization_id = p_organization_id
               and barber_service.barber_id = barber.id
               and barber_service.service_id = service.id
               and barber_service.active
          )
     );

  return jsonb_build_object(
    'plan_id', v_plan_id,
    'scheduling_mode', v_scheduling_mode,
    'available_from', greatest(v_today, v_cycle_start),
    'services', v_services,
    'barbers', v_barbers
  );
exception
  when no_data_found then
    raise exception using errcode = 'P0002', message = 'subscription session not available';
end;
$$;

revoke all on function public.get_customer_subscription_booking_context(uuid, uuid, uuid) from public, anon;
grant execute on function public.get_customer_subscription_booking_context(uuid, uuid, uuid) to authenticated;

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
  v_month_start date;
  v_next_month_start date;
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
  v_month_start := date_trunc('month', v_today::timestamp)::date;
  v_next_month_start := (v_month_start + interval '1 month')::date;
  if v_sub.customer_id <> p_customer_id
     or (v_sub.status <> 'ACTIVE' and not (v_sub.status = 'CANCELED' and v_contract.manager_cancellation_confirmed_at is not null))
     or v_contract.scheduling_mode <> 'FREE' or v_session.status <> 'AVAILABLE'
     or v_session.release_on < v_month_start or v_session.release_on >= v_next_month_start
     or v_contract.first_session_date >= v_next_month_start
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
  return jsonb_build_object(
    'plan_id', v_sub.plan_id,
    'scheduling_mode', v_contract.scheduling_mode,
    'available_from', greatest(v_today, v_contract.first_session_date),
    'services', v_services,
    'barbers', v_barbers
  );
exception when no_data_found then
  raise exception using errcode = 'P0002', message = 'subscription bundle session not found';
end;
$$;
revoke all on function public.get_customer_subscription_bundle_booking_context(uuid, uuid, uuid) from public, anon;
grant execute on function public.get_customer_subscription_bundle_booking_context(uuid, uuid, uuid) to authenticated;

-- Replace the internal slots routine retained by the service-scope wrapper.
create or replace function public.get_customer_subscription_bundle_slots_before_service_scopes(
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
  v_month_start date;
  v_next_month_start date;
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
  v_month_start := date_trunc('month', v_today::timestamp)::date;
  v_next_month_start := (v_month_start + interval '1 month')::date;
  if v_sub.customer_id <> p_customer_id
     or (v_sub.status <> 'ACTIVE' and not (v_sub.status = 'CANCELED' and v_contract.manager_cancellation_confirmed_at is not null))
     or v_contract.scheduling_mode <> 'FREE' or v_session.status <> 'AVAILABLE'
     or v_session.release_on < v_month_start or v_session.release_on >= v_next_month_start
     or v_contract.first_session_date >= v_next_month_start
     or exists (select 1 from public.subscription_bundle_installments installment
       where installment.organization_id = p_organization_id and installment.subscription_id = v_sub.id
         and installment.due_on < v_today and installment.status in ('OPEN', 'OVERDUE'))
     or date_trunc('month', p_local_date::timestamp)::date <> v_month_start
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
  v_next_month_start date;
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
  v_next_month_start := (date_trunc('month', v_today::timestamp)::date + interval '1 month')::date;
  if v_sub.customer_id <> p_customer_id
     or (v_sub.status <> 'ACTIVE' and not (v_sub.status = 'CANCELED' and v_contract.manager_cancellation_confirmed_at is not null))
     or v_contract.scheduling_mode <> 'FREE' or v_session.status <> 'AVAILABLE'
     or v_session.release_on < date_trunc('month', v_today::timestamp)::date
     or v_session.release_on >= v_next_month_start
     or v_contract.first_session_date >= v_next_month_start
     or date_trunc('month', v_local_date::timestamp)::date <> date_trunc('month', v_today::timestamp)::date
     or v_local_date < v_today
     or v_local_date < v_contract.first_session_date
     or p_starts_at <= now()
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

create or replace function public.guard_free_subscription_session_current_month()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_scheduling_mode text;
  v_cycle_start date;
  v_timezone text;
  v_service_period tstzrange;
  v_today date;
  v_appointment_date date;
begin
  if old.status <> 'AVAILABLE' or new.status <> 'SCHEDULED' then
    return new;
  end if;

  select version.scheduling_mode, cycle.starts_on, organization.timezone, appointment.service_period
    into strict v_scheduling_mode, v_cycle_start, v_timezone, v_service_period
    from public.customer_subscription_sessions session
    join public.customer_subscriptions subscription
      on subscription.id = session.subscription_id
     and subscription.organization_id = session.organization_id
    join public.subscription_plan_versions version
      on version.id = subscription.plan_version_id
     and version.organization_id = subscription.organization_id
    join public.customer_subscription_cycles cycle
      on cycle.id = session.cycle_id
     and cycle.organization_id = session.organization_id
    join public.organizations organization
      on organization.id = session.organization_id
    left join public.appointments appointment
      on appointment.id = new.appointment_id
     and appointment.organization_id = session.organization_id
   where session.id = new.id
     and session.organization_id = new.organization_id;

  if v_scheduling_mode = 'FREE' then
    v_today := (now() at time zone v_timezone)::date;
    v_appointment_date := case when v_service_period is null then null
      else (lower(v_service_period) at time zone v_timezone)::date end;
    if v_appointment_date is null
       or date_trunc('month', v_cycle_start::timestamp)::date <> date_trunc('month', v_today::timestamp)::date
       or date_trunc('month', v_appointment_date::timestamp)::date <> date_trunc('month', v_today::timestamp)::date then
      raise exception using errcode = '22023', message = 'free subscription sessions can only be booked in the current month';
    end if;
  end if;
  return new;
exception when no_data_found then
  raise exception using errcode = 'P0002', message = 'subscription session not found';
end;
$$;
revoke all on function public.guard_free_subscription_session_current_month() from public, anon, authenticated, service_role;
drop trigger if exists customer_subscription_sessions_free_month_booking on public.customer_subscription_sessions;
create trigger customer_subscription_sessions_free_month_booking
  before update of status, appointment_id on public.customer_subscription_sessions
  for each row execute function public.guard_free_subscription_session_current_month();
