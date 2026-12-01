begin;

-- Professionals can only add a leave period covered by their own recurring
-- work schedule. The guard runs in the database so every write path follows it.
create or replace function public.guard_professional_exception_schedule_coverage()
returns trigger
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
declare
  v_professional_id uuid;
  v_timezone text;
  v_local_start timestamp;
  v_local_end timestamp;
  v_day date;
  v_last_day date;
  v_day_start timestamp;
  v_day_end timestamp;
  v_segment_end time;
  v_covered_until time;
begin
  if new.kind <> 'UNAVAILABLE'::public.availability_exception_kind then
    return new;
  end if;

  if isempty(new.service_period)
     or lower_inf(new.service_period)
     or upper_inf(new.service_period)
     or lower(new.service_period) >= upper(new.service_period) then
    raise exception using errcode = '22023', message = 'valid exception period required';
  end if;

  if auth.uid() is null then
    return new;
  end if;

  select barber.id into v_professional_id
  from public.barbers barber
  where barber.id = new.barber_id
    and barber.organization_id = new.organization_id
    and barber.auth_user_id = auth.uid()
    and barber.active
    and barber.app_access_enabled
  for update;

  -- Manager-created exceptions keep the existing management workflow.
  if v_professional_id is null then
    return new;
  end if;

  select organization.timezone into strict v_timezone
  from public.organizations organization
  where organization.id = new.organization_id;

  v_local_start := lower(new.service_period) at time zone v_timezone;
  v_local_end := upper(new.service_period) at time zone v_timezone;
  v_day := v_local_start::date;
  v_last_day := (v_local_end - interval '1 microsecond')::date;

  while v_day <= v_last_day loop
    v_day_start := greatest(v_local_start, v_day::timestamp);
    v_day_end := least(v_local_end, (v_day + 1)::timestamp);
    v_covered_until := v_day_start::time;
    v_segment_end := case
      when v_day_end = (v_day + 1)::timestamp then time '24:00'
      else v_day_end::time
    end;

    while v_covered_until < v_segment_end loop
      select max(interval_row.ends_at) into v_covered_until
      from public.work_intervals interval_row
      where interval_row.organization_id = new.organization_id
        and interval_row.barber_id = v_professional_id
        and interval_row.active
        and interval_row.weekday = extract(dow from v_day)::smallint
        and interval_row.starts_at <= v_covered_until
        and interval_row.ends_at > v_covered_until;

      if v_covered_until is null then
        raise exception using
          errcode = '22023',
          message = 'no work schedule covers selected exception period';
      end if;
    end loop;

    v_day := v_day + 1;
  end loop;

  return new;
end;
$$;

revoke all on function public.guard_professional_exception_schedule_coverage()
  from public, anon, authenticated, service_role;

drop trigger if exists availability_exceptions_professional_schedule_guard
  on public.availability_exceptions;
create trigger availability_exceptions_professional_schedule_guard
  before insert or update of service_period, kind, barber_id, organization_id
  on public.availability_exceptions
  for each row execute function public.guard_professional_exception_schedule_coverage();

commit;
