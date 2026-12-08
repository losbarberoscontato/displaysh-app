-- Return only dates that still have a bookable slot for the selected service
-- and professional. Slot eligibility stays centralized in the existing RPCs.
-- Queue-held times remain visible only when they also match the selected
-- service's professional schedule.
alter function public.get_available_slots(text, uuid, date, jsonb, uuid)
  rename to get_available_slots_before_service_scope_queue;
revoke all on function public.get_available_slots_before_service_scope_queue(text, uuid, date, jsonb, uuid)
  from public, anon, authenticated, service_role;

create function public.get_available_slots(
  p_organization_slug text,
  p_barber_id uuid,
  p_local_date date,
  p_selections jsonb,
  p_walkin_queue_hold_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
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

  v_result := public.get_available_slots_before_service_scope_queue(
    p_organization_slug, p_barber_id, p_local_date, p_selections, p_walkin_queue_hold_id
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

revoke all on function public.get_available_slots(text, uuid, date, jsonb, uuid) from public, anon;
grant execute on function public.get_available_slots(text, uuid, date, jsonb, uuid) to authenticated;

create function public.get_available_booking_dates(
  p_organization_slug text,
  p_barber_id uuid,
  p_local_dates date[],
  p_selections jsonb,
  p_organization_id uuid,
  p_customer_id uuid,
  p_subscription_bundle_session_id uuid,
  p_walkin_queue_hold_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_organization_id uuid;
  v_timezone text;
  v_today date;
  v_local_date date;
  v_availability jsonb;
  v_dates jsonb := '[]'::jsonb;
begin
  if p_local_dates is null or cardinality(p_local_dates) = 0 or cardinality(p_local_dates) > 16 then
    raise exception using errcode = '22023', message = 'invalid booking date list';
  end if;

  select organization.id, organization.timezone
    into v_organization_id, v_timezone
  from public.organizations organization
  where organization.slug = p_organization_slug;
  if v_organization_id is null then
    return null;
  end if;

  v_today := (now() at time zone v_timezone)::date;
  if exists (
    select 1
    from unnest(p_local_dates) as requested(local_date)
    where requested.local_date is null
       or requested.local_date < v_today
       or requested.local_date > v_today + 15
  ) then
    raise exception using errcode = '22023', message = 'availability date outside allowed window';
  end if;

  if p_subscription_bundle_session_id is not null then
    if p_barber_id is null
       or p_walkin_queue_hold_id is not null
       or p_organization_id is distinct from v_organization_id
       or p_customer_id is null
       or auth.uid() is null
       or not public.is_organization_customer(p_organization_id, p_customer_id, auth.uid()) then
      raise exception using errcode = '42501', message = 'customer booking denied';
    end if;
  elsif p_organization_id is not null or p_customer_id is not null
     or (p_walkin_queue_hold_id is not null and p_barber_id is null) then
    raise exception using errcode = '22023', message = 'unexpected subscription booking context';
  end if;

  for v_local_date in
    select distinct requested.local_date
    from unnest(p_local_dates) as requested(local_date)
    order by requested.local_date
  loop
    if p_subscription_bundle_session_id is not null then
      begin
        v_availability := public.get_customer_subscription_bundle_slots(
          p_organization_id,
          p_customer_id,
          p_subscription_bundle_session_id,
          p_barber_id,
          v_local_date
        );
      exception when sqlstate '22023' then
        -- Bundle sessions may be limited to the current release month.
        continue;
      end;
    elsif p_barber_id is not null then
      if p_walkin_queue_hold_id is not null then
        v_availability := public.get_available_slots(
          p_organization_slug,
          p_barber_id,
          v_local_date,
          p_selections,
          p_walkin_queue_hold_id
        );
      else
        v_availability := public.get_available_slots(
          p_organization_slug,
          p_barber_id,
          v_local_date,
          p_selections
        );
      end if;
    else
      v_availability := public.get_available_slots_for_date(
        p_organization_slug,
        v_local_date,
        p_selections
      );
    end if;

    if coalesce(jsonb_array_length(v_availability -> 'slots'), 0) > 0
       or coalesce(jsonb_array_length(v_availability -> 'options'), 0) > 0 then
      v_dates := v_dates || jsonb_build_array(to_char(v_local_date, 'YYYY-MM-DD'));
    end if;
  end loop;

  return jsonb_build_object('dates', v_dates);
end;
$$;

revoke all on function public.get_available_booking_dates(text, uuid, date[], jsonb, uuid, uuid, uuid, uuid)
  from public, service_role;
grant execute on function public.get_available_booking_dates(text, uuid, date[], jsonb, uuid, uuid, uuid, uuid)
  to anon, authenticated;
