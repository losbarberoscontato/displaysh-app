-- Keep existing intervals compatible: NULL means all currently enabled
-- professional services. New interval writes require an explicit service list.
alter table public.work_intervals
  add column service_ids uuid[];

alter table public.work_intervals
  add constraint work_intervals_service_ids_nonempty
  check (service_ids is null or cardinality(service_ids) > 0);

comment on column public.work_intervals.service_ids is
  'Enabled services available during this interval; NULL preserves legacy all-enabled behavior.';

create or replace function public.guard_work_interval_service_ids()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_distinct_count integer;
begin
  if new.service_ids is null then
    return new;
  end if;

  select count(distinct requested.service_id)::integer
    into v_distinct_count
  from unnest(new.service_ids) as requested(service_id);

  if v_distinct_count <> cardinality(new.service_ids) then
    raise exception using errcode = '22023', message = 'duplicate schedule services are not allowed';
  end if;

  if exists (
    select 1
    from unnest(new.service_ids) as requested(service_id)
    left join public.barber_services assignment
      on assignment.organization_id = new.organization_id
     and assignment.barber_id = new.barber_id
     and assignment.service_id = requested.service_id
     and assignment.active
    left join public.services service
      on service.organization_id = new.organization_id
     and service.id = requested.service_id
     and service.active
    where assignment.service_id is null or service.id is null
  ) then
    raise exception using errcode = '23514', message = 'schedule services must be active for this professional';
  end if;

  return new;
end;
$$;

revoke all on function public.guard_work_interval_service_ids() from public, anon, authenticated, service_role;
drop trigger if exists work_intervals_guard_service_ids on public.work_intervals;
create trigger work_intervals_guard_service_ids
  before insert or update of service_ids, organization_id, barber_id on public.work_intervals
  for each row execute function public.guard_work_interval_service_ids();

create or replace function public.barber_schedule_allows_services_in_environment(
  p_organization_id uuid,
  p_barber_id uuid,
  p_service_period tstzrange,
  p_service_ids uuid[],
  p_environment_id uuid
)
returns boolean
language plpgsql
stable
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_timezone text;
  v_local_start timestamp;
  v_local_end timestamp;
  v_weekday smallint;
begin
  if p_organization_id is null or p_barber_id is null or p_service_period is null
     or p_environment_id is null or isempty(p_service_period)
     or lower_inf(p_service_period) or upper_inf(p_service_period) then
    return false;
  end if;
  if coalesce(cardinality(p_service_ids), 0) = 0 then
    return true;
  end if;

  select organization.timezone into v_timezone
  from public.organizations organization
  where organization.id = p_organization_id;
  if not found then
    return false;
  end if;

  v_local_start := lower(p_service_period) at time zone v_timezone;
  v_local_end := upper(p_service_period) at time zone v_timezone;
  v_weekday := extract(dow from v_local_start)::smallint;

  if exists (
    select 1
    from unnest(p_service_ids) as requested(service_id)
    left join public.barber_services assignment
      on assignment.organization_id = p_organization_id
     and assignment.barber_id = p_barber_id
     and assignment.service_id = requested.service_id
     and assignment.active
    left join public.services service
      on service.organization_id = p_organization_id
     and service.id = requested.service_id
     and service.active
    where assignment.service_id is null or service.id is null
  ) then
    return false;
  end if;

  if v_local_end::date <> v_local_start::date then
    return exists (
      select 1
      from public.availability_exceptions exception_row
      where exception_row.organization_id = p_organization_id
        and exception_row.barber_id = p_barber_id
        and exception_row.environment_id = p_environment_id
        and exception_row.kind = 'AVAILABLE_OVERRIDE'
        and exception_row.service_period @> p_service_period
    );
  end if;

  if exists (
    select 1
    from public.work_intervals interval_row
    where interval_row.organization_id = p_organization_id
      and interval_row.barber_id = p_barber_id
      and interval_row.environment_id = p_environment_id
      and interval_row.active
      and interval_row.weekday = v_weekday
      and interval_row.starts_at <= v_local_start::time
      and interval_row.ends_at >= v_local_end::time
      and not exists (
        select 1
        from unnest(p_service_ids) as requested(service_id)
        where interval_row.service_ids is not null
          and not requested.service_id = any(interval_row.service_ids)
      )
  ) then
    return true;
  end if;

  return exists (
    select 1 from public.availability_exceptions exception_row
    where exception_row.organization_id = p_organization_id
      and exception_row.barber_id = p_barber_id
      and exception_row.environment_id = p_environment_id
      and exception_row.kind = 'AVAILABLE_OVERRIDE'
      and exception_row.service_period @> p_service_period
  );
end;
$$;

revoke all on function public.barber_schedule_allows_services_in_environment(uuid, uuid, tstzrange, uuid[], uuid)
  from public, anon, authenticated, service_role;

create or replace function public.barber_schedule_allows_services(
  p_organization_id uuid,
  p_barber_id uuid,
  p_service_period tstzrange,
  p_service_ids uuid[],
  p_appointment_id uuid default null
)
returns boolean
language plpgsql
stable
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_location_id uuid;
  v_environment record;
  v_resolved_environment_id uuid;
begin
  if p_organization_id is null or p_barber_id is null or p_service_period is null
     or isempty(p_service_period) or lower_inf(p_service_period) or upper_inf(p_service_period) then
    return false;
  end if;
  if coalesce(cardinality(p_service_ids), 0) = 0 then
    return true;
  end if;

  select barber.location_id into v_location_id
  from public.barbers barber
  where barber.organization_id = p_organization_id
    and barber.id = p_barber_id and barber.active;
  if v_location_id is null then
    return false;
  end if;

  for v_environment in
    select environment.id
    from public.agenda_environments environment
    where environment.organization_id = p_organization_id
      and environment.location_id = v_location_id
      and environment.active
    order by environment.sort_order, environment.id
  loop
    if not public.barber_schedule_allows_services_in_environment(
      p_organization_id, p_barber_id, p_service_period, p_service_ids, v_environment.id
    ) then
      continue;
    end if;

    begin
      v_resolved_environment_id := public.resolve_appointment_environment(
        p_organization_id, p_barber_id, v_location_id, p_service_period,
        v_environment.id, p_appointment_id
      );
    exception
      when sqlstate '22023' or sqlstate '23P01' then
        continue;
    end;

    if v_resolved_environment_id = v_environment.id then
      return true;
    end if;
  end loop;

  return false;
end;
$$;

revoke all on function public.barber_schedule_allows_services(uuid, uuid, tstzrange, uuid[], uuid)
  from public, anon, authenticated, service_role;

-- Manager and project-session flows expose room-specific availability, so
-- filter those exact rooms after their existing capacity checks.
alter function public.get_manager_appointment_environment_slots(uuid, uuid, date, jsonb)
  rename to get_manager_appointment_environment_slots_before_service_scopes;
revoke all on function public.get_manager_appointment_environment_slots_before_service_scopes(uuid, uuid, date, jsonb)
  from public, anon, authenticated, service_role;

create function public.get_manager_appointment_environment_slots(
  p_organization_id uuid,
  p_barber_id uuid,
  p_local_date date,
  p_selections jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_result jsonb;
  v_resolution jsonb;
  v_service_ids uuid[];
begin
  v_result := public.get_manager_appointment_environment_slots_before_service_scopes(
    p_organization_id, p_barber_id, p_local_date, p_selections
  );
  if v_result is null then
    return null;
  end if;

  v_resolution := public.resolve_booking_selection(
    p_organization_id, p_barber_id, p_selections, null
  );
  select array_agg(distinct (item.value ->> 'service_id')::uuid
                   order by (item.value ->> 'service_id')::uuid)
    into v_service_ids
  from jsonb_array_elements(coalesce(v_resolution -> 'items', '[]'::jsonb)) item(value)
  where nullif(item.value ->> 'service_id', '') is not null;

  return jsonb_set(v_result, '{slots}', coalesce((
    select jsonb_agg(slot order by slot ->> 'starts_at', slot ->> 'environment_id')
    from jsonb_array_elements(coalesce(v_result -> 'slots', '[]'::jsonb)) slot
    where public.barber_schedule_allows_services_in_environment(
      p_organization_id, p_barber_id,
      tstzrange((slot ->> 'starts_at')::timestamptz,
                (slot ->> 'ends_at')::timestamptz, '[)'),
      v_service_ids,
      (slot ->> 'environment_id')::uuid
    )
  ), '[]'::jsonb));
end;
$$;

revoke all on function public.get_manager_appointment_environment_slots(uuid, uuid, date, jsonb)
  from public, anon, service_role;
grant execute on function public.get_manager_appointment_environment_slots(uuid, uuid, date, jsonb)
  to authenticated;

alter function public.get_project_session_environments(uuid, uuid, uuid, uuid, timestamptz)
  rename to get_project_session_environments_before_service_scopes;
revoke all on function public.get_project_session_environments_before_service_scopes(uuid, uuid, uuid, uuid, timestamptz)
  from public, anon, authenticated, service_role;

create function public.get_project_session_environments(
  p_organization_id uuid,
  p_session_id uuid,
  p_barber_id uuid,
  p_service_id uuid,
  p_starts_at timestamptz
)
returns table (id uuid, name text, sort_order integer)
language plpgsql
stable
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_occupied integer;
  v_service_period tstzrange;
  v_environment record;
begin
  select ceil(service.duration_minutes::numeric / organization.slot_interval_minutes)::integer
         * organization.slot_interval_minutes
    into v_occupied
  from public.services service
  join public.organizations organization on organization.id = p_organization_id
  where service.id = p_service_id
    and service.organization_id = p_organization_id
    and service.active;
  if v_occupied is null then
    return;
  end if;

  v_service_period := tstzrange(
    p_starts_at, p_starts_at + make_interval(mins => v_occupied), '[)'
  );
  for v_environment in
    select available.id, available.name, available.sort_order
    from public.get_project_session_environments_before_service_scopes(
      p_organization_id, p_session_id, p_barber_id, p_service_id, p_starts_at
    ) available
    order by available.sort_order, available.id
  loop
    if public.barber_schedule_allows_services_in_environment(
      p_organization_id, p_barber_id, v_service_period,
      array[p_service_id], v_environment.id
    ) then
      id := v_environment.id;
      name := v_environment.name;
      sort_order := v_environment.sort_order;
      return next;
    end if;
  end loop;
end;
$$;

revoke all on function public.get_project_session_environments(uuid, uuid, uuid, uuid, timestamptz)
  from public, anon, service_role;
grant execute on function public.get_project_session_environments(uuid, uuid, uuid, uuid, timestamptz)
  to authenticated;

alter function public.get_manager_appointment_reschedule_slots(uuid, uuid, uuid, date)
  rename to get_manager_appointment_reschedule_slots_before_service_scopes;
revoke all on function public.get_manager_appointment_reschedule_slots_before_service_scopes(uuid, uuid, uuid, date)
  from public, anon, authenticated, service_role;

create function public.get_manager_appointment_reschedule_slots(
  p_organization_id uuid,
  p_appointment_id uuid,
  p_barber_id uuid,
  p_local_date date
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_result jsonb;
  v_service_ids uuid[];
begin
  v_result := public.get_manager_appointment_reschedule_slots_before_service_scopes(
    p_organization_id, p_appointment_id, p_barber_id, p_local_date
  );
  if v_result is null then
    return null;
  end if;

  select array_agg(distinct item.service_id order by item.service_id)
    into v_service_ids
  from public.appointment_items item
  where item.organization_id = p_organization_id
    and item.appointment_id = p_appointment_id
    and item.service_id is not null;

  return jsonb_set(v_result, '{slots}', coalesce((
    select jsonb_agg(slot order by slot ->> 'starts_at', slot ->> 'environment_id')
    from jsonb_array_elements(coalesce(v_result -> 'slots', '[]'::jsonb)) slot
    where public.barber_schedule_allows_services_in_environment(
      p_organization_id, p_barber_id,
      tstzrange((slot ->> 'starts_at')::timestamptz,
                (slot ->> 'ends_at')::timestamptz, '[)'),
      v_service_ids,
      (slot ->> 'environment_id')::uuid
    )
  ), '[]'::jsonb));
end;
$$;

revoke all on function public.get_manager_appointment_reschedule_slots(uuid, uuid, uuid, date)
  from public, anon, service_role;
grant execute on function public.get_manager_appointment_reschedule_slots(uuid, uuid, uuid, date)
  to authenticated;

create or replace function public.barber_schedule_has_any_service(
  p_organization_id uuid,
  p_barber_id uuid,
  p_service_period tstzrange
)
returns boolean
language plpgsql
stable
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_service record;
begin
  if p_organization_id is null or p_barber_id is null or p_service_period is null
     or isempty(p_service_period) or lower_inf(p_service_period) or upper_inf(p_service_period) then
    return false;
  end if;

  for v_service in
    select assignment.service_id
    from public.barber_services assignment
    join public.services service
      on service.organization_id = assignment.organization_id
     and service.id = assignment.service_id
    where assignment.organization_id = p_organization_id
      and assignment.barber_id = p_barber_id
      and assignment.active and service.active
  loop
    if public.barber_schedule_allows_services(
      p_organization_id, p_barber_id, p_service_period, array[v_service.service_id]
    ) then
      return true;
    end if;
  end loop;

  return false;
end;
$$;

revoke all on function public.barber_schedule_has_any_service(uuid, uuid, tstzrange)
  from public, anon, authenticated, service_role;

create or replace function public.enforce_appointment_schedule_service_scope()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_appointment public.appointments%rowtype;
  v_appointment_id uuid;
  v_service_ids uuid[];
  v_environment record;
  v_resolved_environment_id uuid;
begin
  if tg_table_name = 'appointments' and tg_op = 'UPDATE'
     and old.status in ('HELD', 'PENDING_PAYMENT', 'CONFIRMED', 'IN_SERVICE')
     and new.status in ('HELD', 'PENDING_PAYMENT', 'CONFIRMED', 'IN_SERVICE')
     and old.barber_id is not distinct from new.barber_id
     and old.location_id is not distinct from new.location_id
     and old.environment_id is not distinct from new.environment_id
     and old.service_period is not distinct from new.service_period
     and old.schedule_override_reason is not distinct from new.schedule_override_reason then
    return null;
  end if;

  if tg_table_name = 'appointments' then
    v_appointment_id := new.id;
  elsif tg_op = 'DELETE' then
    v_appointment_id := old.appointment_id;
  else
    v_appointment_id := new.appointment_id;
  end if;

  select appointment.* into v_appointment
  from public.appointments appointment
  where appointment.id = v_appointment_id;
  if not found or v_appointment.status not in ('HELD', 'PENDING_PAYMENT', 'CONFIRMED', 'IN_SERVICE')
     or v_appointment.schedule_override_reason is not null then
    return null;
  end if;

  select array_agg(distinct item.service_id order by item.service_id)
    into v_service_ids
  from public.appointment_items item
  where item.organization_id = v_appointment.organization_id
    and item.appointment_id = v_appointment.id
    and item.service_id is not null;

  if coalesce(cardinality(v_service_ids), 0) = 0 then
    return null;
  end if;

  if public.barber_schedule_allows_services_in_environment(
    v_appointment.organization_id, v_appointment.barber_id,
    v_appointment.service_period, v_service_ids, v_appointment.environment_id
  ) then
    return null;
  end if;

  for v_environment in
    select environment.id
    from public.agenda_environments environment
    where environment.organization_id = v_appointment.organization_id
      and environment.location_id = v_appointment.location_id
      and environment.active
    order by environment.sort_order, environment.id
  loop
    if not public.barber_schedule_allows_services_in_environment(
      v_appointment.organization_id, v_appointment.barber_id,
      v_appointment.service_period, v_service_ids, v_environment.id
    ) then
      continue;
    end if;

    begin
      v_resolved_environment_id := public.resolve_appointment_environment(
        v_appointment.organization_id, v_appointment.barber_id,
        v_appointment.location_id, v_appointment.service_period,
        v_environment.id, v_appointment.id
      );
    exception
      when sqlstate '22023' or sqlstate '23P01' then
        continue;
    end;

    if v_resolved_environment_id = v_environment.id then
      update public.appointments appointment
      set environment_id = v_environment.id
      where appointment.id = v_appointment.id
        and appointment.organization_id = v_appointment.organization_id;
      return null;
    end if;
  end loop;

  raise exception using errcode = '23514', message = 'appointment includes a service not available in this schedule interval';
end;
$$;

revoke all on function public.enforce_appointment_schedule_service_scope() from public, anon, authenticated, service_role;
drop trigger if exists appointments_schedule_service_scope on public.appointments;
create constraint trigger appointments_schedule_service_scope
  after insert or update on public.appointments
  deferrable initially deferred
  for each row execute function public.enforce_appointment_schedule_service_scope();
drop trigger if exists appointment_items_schedule_service_scope on public.appointment_items;
create constraint trigger appointment_items_schedule_service_scope
  after insert or update or delete on public.appointment_items
  deferrable initially deferred
  for each row execute function public.enforce_appointment_schedule_service_scope();

-- Route old schedule mutations through a service-aware wrapper. Existing
-- exceptions and deletions retain the established validation and audit path.
alter function public.mutate_barber_schedule(
  uuid, uuid, text, uuid, smallint, time, time, uuid, uuid,
  timestamptz, timestamptz, text, public.availability_exception_kind
) rename to mutate_barber_schedule_unscoped;
revoke all on function public.mutate_barber_schedule_unscoped(
  uuid, uuid, text, uuid, smallint, time, time, uuid, uuid,
  timestamptz, timestamptz, text, public.availability_exception_kind
) from public, anon, authenticated, service_role;

create function public.mutate_barber_schedule(
  p_organization_id uuid,
  p_barber_id uuid,
  p_action text,
  p_interval_id uuid default null,
  p_weekday smallint default null,
  p_starts_at time default null,
  p_ends_at time default null,
  p_environment_id uuid default null,
  p_exception_id uuid default null,
  p_exception_start timestamptz default null,
  p_exception_end timestamptz default null,
  p_reason text default null,
  p_exception_kind public.availability_exception_kind default 'UNAVAILABLE',
  p_service_ids uuid[] default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
declare
  v_result jsonb;
  v_interval_id uuid;
begin
  if p_action <> 'ADD_INTERVAL' then
    return public.mutate_barber_schedule_unscoped(
      p_organization_id, p_barber_id, p_action, p_interval_id, p_weekday,
      p_starts_at, p_ends_at, p_environment_id, p_exception_id,
      p_exception_start, p_exception_end, p_reason, p_exception_kind
    );
  end if;

  if p_service_ids is null or cardinality(p_service_ids) = 0 then
    raise exception using errcode = '22023', message = 'select at least one service for this schedule interval';
  end if;
  if p_environment_id is null then
    raise exception using errcode = '22023', message = 'select an active agenda environment';
  end if;

  v_result := public.mutate_barber_schedule_unscoped(
    p_organization_id, p_barber_id, p_action, p_interval_id, p_weekday,
    p_starts_at, p_ends_at, p_environment_id, p_exception_id,
    p_exception_start, p_exception_end, p_reason, p_exception_kind
  );

  select interval_row.id into v_interval_id
  from public.work_intervals interval_row
  where interval_row.organization_id = p_organization_id
    and interval_row.barber_id = p_barber_id
    and interval_row.active
    and interval_row.weekday = p_weekday
    and interval_row.starts_at = p_starts_at
    and interval_row.ends_at = p_ends_at
    and interval_row.environment_id = p_environment_id
  order by interval_row.created_at desc
  limit 1
  for update;
  if v_interval_id is null then
    raise exception using errcode = 'P0002', message = 'created schedule interval could not be found';
  end if;

  update public.work_intervals
  set service_ids = p_service_ids, updated_at = now()
  where id = v_interval_id and organization_id = p_organization_id;

  return v_result;
end;
$$;

revoke all on function public.mutate_barber_schedule(
  uuid, uuid, text, uuid, smallint, time, time, uuid, uuid,
  timestamptz, timestamptz, text, public.availability_exception_kind, uuid[]
) from public, anon, service_role;
grant execute on function public.mutate_barber_schedule(
  uuid, uuid, text, uuid, smallint, time, time, uuid, uuid,
  timestamptz, timestamptz, text, public.availability_exception_kind, uuid[]
) to authenticated;

-- A batch keeps the existing all-or-nothing write and idempotency behavior,
-- now also binding the chosen services to every selected hour.
alter table app_private.barber_schedule_batch_requests
  add column service_ids uuid[];

alter function public.add_my_barber_schedule_intervals(uuid, uuid, smallint, uuid, text[], uuid)
  rename to add_my_barber_schedule_intervals_legacy;
revoke all on function public.add_my_barber_schedule_intervals_legacy(uuid, uuid, smallint, uuid, text[], uuid)
  from public, anon, authenticated, service_role;

alter function app_private.add_my_barber_schedule_intervals(uuid, uuid, smallint, uuid, text[], uuid)
  rename to add_my_barber_schedule_intervals_legacy;
revoke all on function app_private.add_my_barber_schedule_intervals_legacy(uuid, uuid, smallint, uuid, text[], uuid)
  from public, anon, authenticated, service_role;

create function app_private.add_my_barber_schedule_intervals(
  p_organization_id uuid,
  p_barber_id uuid,
  p_weekday smallint,
  p_environment_id uuid,
  p_start_times text[],
  p_request_id uuid,
  p_service_ids uuid[]
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_location_id uuid;
  v_start_times text[];
  v_service_ids uuid[];
  v_start_text text;
  v_start_time time;
  v_existing app_private.barber_schedule_batch_requests%rowtype;
  v_response jsonb;
begin
  if auth.uid() is null then
    raise exception using errcode = '28000', message = 'authentication required';
  end if;
  if p_organization_id is null or p_barber_id is null or p_environment_id is null or p_request_id is null then
    raise exception using errcode = '22023', message = 'organization, professional, environment, and request are required';
  end if;
  if p_weekday is null or p_weekday not between 0 and 6 then
    raise exception using errcode = '22023', message = 'valid weekday required';
  end if;
  if p_start_times is null or cardinality(p_start_times) not between 1 and 14 then
    raise exception using errcode = '22023', message = 'select at least one available time';
  end if;
  if p_service_ids is null or cardinality(p_service_ids) = 0 then
    raise exception using errcode = '22023', message = 'select at least one service for this schedule interval';
  end if;
  if exists (
    select 1
    from unnest(p_start_times) as requested(start_time)
    where requested.start_time is null
      or requested.start_time !~ '^(0[8-9]|1[0-9]|2[01]):00$'
  ) then
    raise exception using errcode = '22023', message = 'select valid one-hour times between 08:00 and 22:00';
  end if;

  select array_agg(distinct requested.start_time order by requested.start_time)
    into v_start_times
  from unnest(p_start_times) as requested(start_time);
  if cardinality(v_start_times) <> cardinality(p_start_times) then
    raise exception using errcode = '22023', message = 'duplicate schedule times are not allowed';
  end if;

  select array_agg(distinct requested.service_id order by requested.service_id)
    into v_service_ids
  from unnest(p_service_ids) as requested(service_id);
  if cardinality(v_service_ids) <> cardinality(p_service_ids) then
    raise exception using errcode = '22023', message = 'duplicate schedule services are not allowed';
  end if;

  select barber.location_id into v_location_id
  from public.barbers barber
  where barber.id = p_barber_id
    and barber.organization_id = p_organization_id
    and barber.auth_user_id = auth.uid()
    and barber.active
    and barber.app_access_enabled;
  if not found then
    raise exception using errcode = '42501', message = 'barber schedule access denied';
  end if;
  if not exists (
    select 1
    from public.agenda_environments environment
    where environment.id = p_environment_id
      and environment.organization_id = p_organization_id
      and environment.location_id = v_location_id
      and environment.active
  ) then
    raise exception using errcode = '22023', message = 'select an active agenda environment';
  end if;
  if exists (
    select 1
    from unnest(v_service_ids) as requested(service_id)
    left join public.barber_services assignment
      on assignment.organization_id = p_organization_id
     and assignment.barber_id = p_barber_id
     and assignment.service_id = requested.service_id
     and assignment.active
    left join public.services service
      on service.organization_id = p_organization_id
     and service.id = requested.service_id
     and service.active
    where assignment.service_id is null or service.id is null
  ) then
    raise exception using errcode = '23514', message = 'schedule services must be active for this professional';
  end if;

  insert into app_private.barber_schedule_batch_requests (
    organization_id, barber_id, request_id, weekday, environment_id, start_times, service_ids
  ) values (
    p_organization_id, p_barber_id, p_request_id, p_weekday, p_environment_id, v_start_times, v_service_ids
  ) on conflict (organization_id, barber_id, request_id) do nothing;

  if not found then
    select request.* into v_existing
    from app_private.barber_schedule_batch_requests request
    where request.organization_id = p_organization_id
      and request.barber_id = p_barber_id
      and request.request_id = p_request_id
    for update;
    if not found then
      raise exception using errcode = '40001', message = 'schedule request could not be locked; retry';
    end if;
    if v_existing.weekday is distinct from p_weekday
       or v_existing.environment_id is distinct from p_environment_id
       or v_existing.start_times is distinct from v_start_times
       or v_existing.service_ids is distinct from v_service_ids then
      raise exception using errcode = '22023', message = 'request ID was already used for a different schedule';
    end if;
    if v_existing.response is null then
      raise exception using errcode = '40001', message = 'schedule request is still processing; retry';
    end if;
    return v_existing.response;
  end if;

  for v_start_text in
    select requested.start_time
    from unnest(v_start_times) as requested(start_time)
    order by requested.start_time
  loop
    v_start_time := v_start_text::time;
    perform public.mutate_barber_schedule(
      p_organization_id,
      p_barber_id,
      'ADD_INTERVAL',
      p_weekday => p_weekday,
      p_starts_at => v_start_time,
      p_ends_at => v_start_time + interval '1 hour',
      p_environment_id => p_environment_id,
      p_service_ids => v_service_ids
    );
  end loop;

  v_response := jsonb_build_object(
    'count', cardinality(v_start_times),
    'start_times', to_jsonb(v_start_times),
    'message', case
      when cardinality(v_start_times) = 1 then '1 horário adicionado à escala.'
      else format('%s horários adicionados à escala.', cardinality(v_start_times))
    end
  );
  update app_private.barber_schedule_batch_requests request
  set response = v_response
  where request.organization_id = p_organization_id
    and request.barber_id = p_barber_id
    and request.request_id = p_request_id;

  return v_response;
end;
$$;

revoke all on function app_private.add_my_barber_schedule_intervals(uuid, uuid, smallint, uuid, text[], uuid, uuid[])
  from public, anon, authenticated, service_role;
grant execute on function app_private.add_my_barber_schedule_intervals(uuid, uuid, smallint, uuid, text[], uuid, uuid[])
  to authenticated;

create function public.add_my_barber_schedule_intervals(
  p_organization_id uuid,
  p_barber_id uuid,
  p_weekday smallint,
  p_environment_id uuid,
  p_start_times text[],
  p_request_id uuid,
  p_service_ids uuid[]
)
returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select app_private.add_my_barber_schedule_intervals(
    p_organization_id, p_barber_id, p_weekday, p_environment_id,
    p_start_times, p_request_id, p_service_ids
  );
$$;

revoke all on function public.add_my_barber_schedule_intervals(uuid, uuid, smallint, uuid, text[], uuid, uuid[])
  from public, anon, service_role;
grant execute on function public.add_my_barber_schedule_intervals(uuid, uuid, smallint, uuid, text[], uuid, uuid[])
  to authenticated;

-- Filter both current and extended booking windows using resolved services,
-- including services expanded from package selections.
create or replace function public.get_available_slots(
  p_organization_slug text,
  p_barber_id uuid,
  p_local_date date,
  p_selections jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_result jsonb;
  v_organization_id uuid;
  v_resolution jsonb;
  v_service_ids uuid[];
begin
  select organization.id into v_organization_id
  from public.organizations organization
  where organization.slug = p_organization_slug;
  if v_organization_id is null then
    return null;
  end if;

  v_result := public.get_available_slots_unblocked(
    p_organization_slug, p_barber_id, p_local_date, p_selections
  );
  if v_result is null then
    return null;
  end if;

  v_resolution := public.resolve_booking_selection(
    v_organization_id, p_barber_id, p_selections, null
  );
  select array_agg(distinct (item.value ->> 'service_id')::uuid order by (item.value ->> 'service_id')::uuid)
    into v_service_ids
  from jsonb_array_elements(coalesce(v_resolution -> 'items', '[]'::jsonb)) item(value)
  where nullif(item.value ->> 'service_id', '') is not null;

  return jsonb_set(v_result, '{slots}', coalesce((
    select jsonb_agg(slot order by slot ->> 'starts_at')
    from jsonb_array_elements(coalesce(v_result -> 'slots', '[]'::jsonb)) slot
    where not public.organization_date_blocked(v_organization_id, tstzrange(
      (slot ->> 'starts_at')::timestamptz, (slot ->> 'ends_at')::timestamptz, '[)'
    ))
    and public.barber_schedule_allows_services(
      v_organization_id, p_barber_id,
      tstzrange((slot ->> 'starts_at')::timestamptz, (slot ->> 'ends_at')::timestamptz, '[)'),
      v_service_ids
    )
  ), '[]'::jsonb));
end;
$$;

revoke all on function public.get_available_slots(text, uuid, date, jsonb) from public;
grant execute on function public.get_available_slots(text, uuid, date, jsonb) to anon, authenticated;

create or replace function public.get_walkin_queue_availability(p_queue_public_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_result jsonb;
  v_organization_id uuid;
begin
  select organization.id into v_organization_id
  from public.organizations organization
  where organization.queue_public_id = p_queue_public_id;
  if v_organization_id is null then
    return null;
  end if;

  v_result := public.get_walkin_queue_availability_unblocked(p_queue_public_id);
  if v_result is null then
    return null;
  end if;

  return jsonb_set(v_result, '{slots}', coalesce((
    select jsonb_agg(slot order by slot ->> 'starts_at')
    from jsonb_array_elements(coalesce(v_result -> 'slots', '[]'::jsonb)) slot
    where not public.organization_date_blocked(v_organization_id, tstzrange(
      (slot ->> 'starts_at')::timestamptz, (slot ->> 'ends_at')::timestamptz, '[)'
    ))
    and public.barber_schedule_has_any_service(
      v_organization_id,
      (slot ->> 'barber_id')::uuid,
      tstzrange((slot ->> 'starts_at')::timestamptz, (slot ->> 'ends_at')::timestamptz, '[)')
    )
  ), '[]'::jsonb));
end;
$$;

revoke all on function public.get_walkin_queue_availability(uuid) from public;
grant execute on function public.get_walkin_queue_availability(uuid) to anon, authenticated;

alter function public.get_available_slots_legacy_window(text, uuid, date, jsonb)
  rename to get_available_slots_legacy_window_before_service_scopes;
revoke all on function public.get_available_slots_legacy_window_before_service_scopes(text, uuid, date, jsonb)
  from public, anon, authenticated, service_role;

create function public.get_available_slots_legacy_window(
  p_organization_slug text,
  p_barber_id uuid,
  p_local_date date,
  p_selections jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_result jsonb;
  v_organization_id uuid;
  v_resolution jsonb;
  v_service_ids uuid[];
begin
  select organization.id into v_organization_id
  from public.organizations organization
  where organization.slug = p_organization_slug;
  if v_organization_id is null then
    return null;
  end if;

  v_result := public.get_available_slots_legacy_window_before_service_scopes(
    p_organization_slug, p_barber_id, p_local_date, p_selections
  );
  if v_result is null then
    return null;
  end if;

  v_resolution := public.resolve_booking_selection(
    v_organization_id, p_barber_id, p_selections, null
  );
  select array_agg(distinct (item.value ->> 'service_id')::uuid order by (item.value ->> 'service_id')::uuid)
    into v_service_ids
  from jsonb_array_elements(coalesce(v_resolution -> 'items', '[]'::jsonb)) item(value)
  where nullif(item.value ->> 'service_id', '') is not null;

  return jsonb_set(v_result, '{slots}', coalesce((
    select jsonb_agg(slot order by slot ->> 'starts_at')
    from jsonb_array_elements(coalesce(v_result -> 'slots', '[]'::jsonb)) slot
    where public.barber_schedule_allows_services(
      v_organization_id, p_barber_id,
      tstzrange((slot ->> 'starts_at')::timestamptz, (slot ->> 'ends_at')::timestamptz, '[)'),
      v_service_ids
    )
  ), '[]'::jsonb));
end;
$$;

revoke all on function public.get_available_slots_legacy_window(text, uuid, date, jsonb)
  from public, anon, authenticated, service_role;

-- Subscription bundle availability carries a single contracted service.
alter function public.get_customer_subscription_bundle_slots(uuid, uuid, uuid, uuid, date)
  rename to get_customer_subscription_bundle_slots_before_service_scopes;
revoke all on function public.get_customer_subscription_bundle_slots_before_service_scopes(uuid, uuid, uuid, uuid, date)
  from public, anon, authenticated, service_role;

create function public.get_customer_subscription_bundle_slots(
  p_organization_id uuid,
  p_customer_id uuid,
  p_session_id uuid,
  p_barber_id uuid,
  p_local_date date
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_result jsonb;
  v_service_id uuid;
begin
  v_result := public.get_customer_subscription_bundle_slots_before_service_scopes(
    p_organization_id, p_customer_id, p_session_id, p_barber_id, p_local_date
  );
  if v_result is null then
    return null;
  end if;

  select contract.service_id into v_service_id
  from public.subscription_bundle_sessions session_row
  join public.customer_subscriptions subscription
    on subscription.id = session_row.subscription_id
   and subscription.organization_id = session_row.organization_id
  join public.subscription_bundle_contracts contract
    on contract.subscription_id = subscription.id
   and contract.organization_id = subscription.organization_id
  where session_row.id = p_session_id
    and session_row.organization_id = p_organization_id
    and subscription.customer_id = p_customer_id;

  return jsonb_set(v_result, '{slots}', coalesce((
    select jsonb_agg(slot order by slot ->> 'starts_at')
    from jsonb_array_elements(coalesce(v_result -> 'slots', '[]'::jsonb)) slot
    where public.barber_schedule_allows_services(
      p_organization_id, p_barber_id,
      tstzrange((slot ->> 'starts_at')::timestamptz, (slot ->> 'ends_at')::timestamptz, '[)'),
      array[v_service_id]
    )
  ), '[]'::jsonb));
end;
$$;

revoke all on function public.get_customer_subscription_bundle_slots(uuid, uuid, uuid, uuid, date)
  from public, anon, service_role;
grant execute on function public.get_customer_subscription_bundle_slots(uuid, uuid, uuid, uuid, date)
  to authenticated;

alter function public.get_manager_subscription_bundle_slots(uuid, uuid, uuid, uuid, date)
  rename to get_manager_subscription_bundle_slots_before_service_scopes;
revoke all on function public.get_manager_subscription_bundle_slots_before_service_scopes(uuid, uuid, uuid, uuid, date)
  from public, anon, authenticated, service_role;

create function public.get_manager_subscription_bundle_slots(
  p_organization_id uuid,
  p_subscription_id uuid,
  p_session_id uuid,
  p_barber_id uuid,
  p_local_date date
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_result jsonb;
  v_service_id uuid;
begin
  v_result := public.get_manager_subscription_bundle_slots_before_service_scopes(
    p_organization_id, p_subscription_id, p_session_id, p_barber_id, p_local_date
  );
  if v_result is null then
    return null;
  end if;

  select version.bundle_service_id into v_service_id
  from public.customer_subscriptions subscription
  join public.subscription_plan_versions version
    on version.id = subscription.plan_version_id
   and version.organization_id = subscription.organization_id
  where subscription.id = p_subscription_id
    and subscription.organization_id = p_organization_id;

  return jsonb_set(v_result, '{slots}', coalesce((
    select jsonb_agg(slot order by slot ->> 'starts_at')
    from jsonb_array_elements(coalesce(v_result -> 'slots', '[]'::jsonb)) slot
    where public.barber_schedule_allows_services(
      p_organization_id, p_barber_id,
      tstzrange((slot ->> 'starts_at')::timestamptz, (slot ->> 'ends_at')::timestamptz, '[)'),
      array[v_service_id]
    )
  ), '[]'::jsonb));
end;
$$;

revoke all on function public.get_manager_subscription_bundle_slots(uuid, uuid, uuid, uuid, date)
  from public, anon, service_role;
grant execute on function public.get_manager_subscription_bundle_slots(uuid, uuid, uuid, uuid, date)
  to authenticated;

alter function public.get_customer_subscription_bundle_reschedule_slots(uuid, uuid, uuid, uuid, date)
  rename to get_customer_subscription_bundle_reschedule_slots_before_service_scopes;
revoke all on function public.get_customer_subscription_bundle_reschedule_slots_before_service_scopes(uuid, uuid, uuid, uuid, date)
  from public, anon, authenticated, service_role;

create function public.get_customer_subscription_bundle_reschedule_slots(
  p_organization_id uuid,
  p_customer_id uuid,
  p_session_id uuid,
  p_barber_id uuid,
  p_local_date date
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_result jsonb;
  v_service_id uuid;
  v_appointment_id uuid;
begin
  v_result := public.get_customer_subscription_bundle_reschedule_slots_before_service_scopes(
    p_organization_id, p_customer_id, p_session_id, p_barber_id, p_local_date
  );
  if v_result is null then
    return null;
  end if;

  select contract.service_id, session_row.appointment_id
    into v_service_id, v_appointment_id
  from public.subscription_bundle_sessions session_row
  join public.customer_subscriptions subscription
    on subscription.id = session_row.subscription_id
   and subscription.organization_id = session_row.organization_id
  join public.subscription_bundle_contracts contract
    on contract.subscription_id = subscription.id
   and contract.organization_id = subscription.organization_id
  where session_row.id = p_session_id
    and session_row.organization_id = p_organization_id
    and subscription.customer_id = p_customer_id;

  return jsonb_set(v_result, '{slots}', coalesce((
    select jsonb_agg(slot order by slot ->> 'starts_at')
    from jsonb_array_elements(coalesce(v_result -> 'slots', '[]'::jsonb)) slot
    where public.barber_schedule_allows_services(
      p_organization_id, p_barber_id,
      tstzrange((slot ->> 'starts_at')::timestamptz, (slot ->> 'ends_at')::timestamptz, '[)'),
      array[v_service_id], v_appointment_id
    )
  ), '[]'::jsonb));
end;
$$;

revoke all on function public.get_customer_subscription_bundle_reschedule_slots(uuid, uuid, uuid, uuid, date)
  from public, anon, service_role;
grant execute on function public.get_customer_subscription_bundle_reschedule_slots(uuid, uuid, uuid, uuid, date)
  to authenticated;

-- The professional read model includes active services for the mobile picker.
create or replace function public.get_my_barber_schedule(p_organization_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
declare
  v_barber public.barbers%rowtype;
  v_timezone text;
begin
  select barber.* into v_barber
  from public.barbers barber
  where barber.organization_id = p_organization_id
    and barber.auth_user_id = auth.uid()
    and barber.active
    and barber.app_access_enabled;
  if not found then
    raise exception using errcode = '42501', message = 'barber schedule access denied';
  end if;

  select organization.timezone into strict v_timezone
  from public.organizations organization
  where organization.id = p_organization_id;

  return jsonb_build_object(
    'barber_id', v_barber.id,
    'intervals', coalesce((
      select jsonb_agg(to_jsonb(interval_row) order by interval_row.weekday, interval_row.starts_at)
      from public.work_intervals interval_row
      where interval_row.organization_id = p_organization_id
        and interval_row.barber_id = v_barber.id
        and interval_row.active
    ), '[]'::jsonb),
    'services', coalesce((
      select jsonb_agg(jsonb_build_object('id', service.id, 'name', service.name)
        order by service.sort_order, service.name, service.id)
      from public.barber_services assignment
      join public.services service
        on service.id = assignment.service_id
       and service.organization_id = assignment.organization_id
      where assignment.organization_id = p_organization_id
        and assignment.barber_id = v_barber.id
        and assignment.active
        and service.active
    ), '[]'::jsonb),
    'environments', coalesce((
      select jsonb_agg(jsonb_build_object('id', environment.id, 'name', environment.name,
        'location_id', environment.location_id) order by environment.sort_order, environment.name)
      from public.agenda_environments environment
      where environment.organization_id = p_organization_id
        and environment.location_id = v_barber.location_id
        and environment.active
    ), '[]'::jsonb),
    'exceptions', coalesce((
      select jsonb_agg(to_jsonb(exception_row) order by lower(exception_row.service_period))
      from public.availability_exceptions exception_row
      where exception_row.organization_id = p_organization_id
        and exception_row.barber_id = v_barber.id
        and upper(exception_row.service_period) > now() - interval '1 day'
    ), '[]'::jsonb),
    'messages', coalesce((
      select jsonb_agg(to_jsonb(message_row) order by message_row.created_at desc)
      from (
        select * from public.barber_schedule_change_messages
        where organization_id = p_organization_id and barber_id = v_barber.id
        order by created_at desc limit 50
      ) message_row
    ), '[]'::jsonb),
    'timezone', v_timezone
  );
end;
$$;

revoke all on function public.get_my_barber_schedule(uuid) from public, anon;
grant execute on function public.get_my_barber_schedule(uuid) to authenticated;
