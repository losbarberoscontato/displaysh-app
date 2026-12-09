-- Keep appointments and appointment_items trigger records separate. Accessing
-- OLD.status inside a combined condition can still evaluate that field when the
-- trigger is running for appointment_items, whose row type has no status field.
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
  if tg_table_name = 'appointments' then
    if tg_op = 'UPDATE'
       and old.status in ('HELD', 'PENDING_PAYMENT', 'CONFIRMED', 'IN_SERVICE')
       and new.status in ('HELD', 'PENDING_PAYMENT', 'CONFIRMED', 'IN_SERVICE')
       and old.barber_id is not distinct from new.barber_id
       and old.location_id is not distinct from new.location_id
       and old.environment_id is not distinct from new.environment_id
       and old.service_period is not distinct from new.service_period
       and old.schedule_override_reason is not distinct from new.schedule_override_reason then
      return null;
    end if;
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
