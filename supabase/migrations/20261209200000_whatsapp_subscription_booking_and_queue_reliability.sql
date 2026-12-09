-- Restore configured booking notices for fixed subscription sessions, avoid
-- sending stale reminders with misleading timing copy, and keep event cleanup
-- out of the hot worker claim path.

create or replace function public.whatsapp_v2_subscription_job_is_paused(
  p_organization_id uuid,
  p_appointment_id uuid,
  p_job_type text,
  p_payload jsonb
)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(
    p_payload ->> 'message_kind' = 'SUBSCRIPTION_CREATED_CLIENT'
    or p_payload ->> 'payment_mode' = 'SUBSCRIPTION'
    or (
      p_appointment_id is not null
      and p_job_type not in (
        'BOOKING_CREATED_CLIENT',
        'BOOKING_CREATED_STAFF',
        'REMINDER_T24_CLIENT',
        'REMINDER_MORNING_CLIENT',
        'REMINDER_T180_CLIENT',
        'REMINDER_T45_CLIENT',
        'CANCELLATION_ACK_CLIENT',
        'APPOINTMENT_CANCELED_STAFF',
        'CONFIRMATION_ACK_CLIENT',
        'APPOINTMENT_CONFIRMED_STAFF'
      )
      and not (
        p_job_type = 'MANUAL_OUTBOUND_TEXT'
        and p_payload ->> 'message_kind' in (
          'MANUAL_CONFIRMATION_CLIENT',
          'MANUAL_CONFIRMATION_STAFF',
          'APPOINTMENT_RESCHEDULED_CLIENT',
          'APPOINTMENT_RESCHEDULED_STAFF',
          'APPOINTMENT_RESCHEDULED_AUXILIARY',
          'ATTENDANT_REQUEST_MANAGER'
        )
      )
      and (
        exists (
          select 1 from public.appointments appointment
          where appointment.id = p_appointment_id
            and appointment.organization_id = p_organization_id
            and (appointment.subscription_session_id is not null
              or appointment.subscription_bundle_session_id is not null)
        )
        or exists (
          select 1 from public.customer_subscription_sessions session
          where session.appointment_id = p_appointment_id
            and session.organization_id = p_organization_id
        )
        or exists (
          select 1 from public.subscription_bundle_sessions session
          where session.appointment_id = p_appointment_id
            and session.organization_id = p_organization_id
        )
      )
    ),
    false
  );
$$;

revoke all on function public.whatsapp_v2_subscription_job_is_paused(uuid, uuid, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.whatsapp_v2_subscription_job_is_paused(uuid, uuid, text, jsonb)
  to service_role;

create or replace function public.schedule_whatsapp_v2_for_appointment()
returns trigger
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_connection public.whatsapp_business_connections%rowtype;
  v_settings public.whatsapp_automation_settings_v2%rowtype;
  v_customer public.customers%rowtype;
  v_barber public.barbers%rowtype;
  v_org public.organizations%rowtype;
  v_start timestamptz;
  v_confirmed_transition boolean := new.status = 'CONFIRMED'
    and (tg_op = 'INSERT' or old.status is distinct from 'CONFIRMED');
  v_changed boolean := tg_op = 'UPDATE' and (
    old.service_period is distinct from new.service_period
    or old.barber_id is distinct from new.barber_id
    or old.customer_id is distinct from new.customer_id
    or old.version is distinct from new.version
  );
  v_client_consented boolean;
  v_service_names text;
  v_payload jsonb;
begin
  if new.status in ('CANCELED', 'COMPLETED', 'EXPIRED', 'IN_SERVICE', 'NO_SHOW') then
    update public.whatsapp_automation_jobs
    set status = 'CANCELED', updated_at = now(), locked_by = null,
        lease_token = null, lock_expires_at = null,
        last_error_code = case
          when new.status = 'CANCELED' then 'APPOINTMENT_CANCELED'
          when new.status = 'EXPIRED' then 'APPOINTMENT_EXPIRED'
          else 'APPOINTMENT_COMPLETED'
        end
    where appointment_id = new.id and organization_id = new.organization_id
      and job_type in ('REMINDER_T24_CLIENT', 'REMINDER_MORNING_CLIENT', 'REMINDER_T180_CLIENT', 'REMINDER_T45_CLIENT')
      and (status in ('PENDING', 'RETRY') or (status = 'PROCESSING' and send_started_at is null));

    update public.whatsapp_confirmation_requests_v2
    set status = 'EXPIRED', updated_at = now()
    where appointment_id = new.id and organization_id = new.organization_id and status = 'PENDING';
    return new;
  end if;

  if not (tg_op = 'INSERT' or v_confirmed_transition or v_changed) then return new; end if;
  select * into v_connection
  from public.whatsapp_business_connections
  where organization_id = new.organization_id and provider = 'QR_WEB' and is_active
  order by updated_at desc limit 1;
  if not found then return new; end if;
  select * into v_settings from public.whatsapp_automation_settings_v2
  where organization_id = new.organization_id;
  if not found or v_settings.mode <> 'ACTIVE' or v_settings.dispatch_paused then return new; end if;

  if v_changed then
    update public.whatsapp_automation_jobs
    set status = 'CANCELED', updated_at = now(), last_error_code = 'APPOINTMENT_VERSION_SUPERSEDED'
    where appointment_id = new.id and organization_id = new.organization_id
      and appointment_version <> new.version
      and (status in ('PENDING', 'RETRY') or (status = 'PROCESSING' and send_started_at is null));
    update public.whatsapp_confirmation_requests_v2
    set status = 'SUPERSEDED', updated_at = now()
    where appointment_id = new.id and organization_id = new.organization_id
      and appointment_version <> new.version and status = 'PENDING';
  end if;

  select * into strict v_customer from public.customers
  where id = new.customer_id and organization_id = new.organization_id;
  select * into strict v_barber from public.barbers
  where id = new.barber_id and organization_id = new.organization_id;
  select * into strict v_org from public.organizations where id = new.organization_id;
  select coalesce(nullif(string_agg(ai.service_name_snapshot, ', ' order by ai.position), ''), 'Serviço não informado')
  into v_service_names from public.appointment_items ai
  where ai.organization_id = new.organization_id and ai.appointment_id = new.id;
  v_client_consented := public.whatsapp_v2_consented(new.organization_id, new.customer_id);
  v_start := lower(new.service_period);
  v_payload := jsonb_build_object(
    'customer_name', v_customer.full_name,
    'barber_name', v_barber.display_name,
    'service_names', v_service_names,
    'starts_at', v_start,
    'timezone', v_org.timezone,
    'currency', new.currency,
    'total_cents', new.total_cents_snapshot,
    'templates', public.whatsapp_v2_default_message_templates() || v_settings.templates
  );

  -- Respect the existing per-organization controls for both audiences.
  if v_confirmed_transition and v_settings.booking_client_enabled
     and v_customer.phone_e164 is not null and v_client_consented then
    insert into public.whatsapp_automation_jobs (
      organization_id, connection_id, appointment_id, appointment_version,
      job_type, recipient_e164, payload, valid_until, dedupe_key
    ) values (
      new.organization_id, v_connection.id, new.id, new.version,
      'BOOKING_CREATED_CLIENT', v_customer.phone_e164, v_payload, v_start,
      'v2:' || new.id || ':v' || new.version || ':booking:client'
    ) on conflict (organization_id, dedupe_key) do nothing;
  end if;
  if v_confirmed_transition and v_settings.booking_staff_enabled
     and v_settings.staff_notifications_enabled and v_barber.whatsapp_e164 is not null then
    insert into public.whatsapp_automation_jobs (
      organization_id, connection_id, appointment_id, appointment_version,
      job_type, recipient_e164, payload, valid_until, dedupe_key
    ) values (
      new.organization_id, v_connection.id, new.id, new.version,
      'BOOKING_CREATED_STAFF', v_barber.whatsapp_e164, v_payload, v_start,
      'v2:' || new.id || ':v' || new.version || ':booking:staff'
    ) on conflict (organization_id, dedupe_key) do nothing;
  end if;

  if v_start > now() and v_confirmed_transition then
    perform public.whatsapp_v2_enqueue_presence_reminder(
      new.organization_id, new.id, v_connection.id, v_settings.templates
    );
  end if;
  return new;
end;
$$;
revoke all on function public.schedule_whatsapp_v2_for_appointment() from public, anon, authenticated;

create or replace function public.whatsapp_v2_enqueue_presence_reminder(
  p_organization_id uuid,
  p_appointment_id uuid,
  p_connection_id uuid,
  p_templates jsonb,
  p_dedupe_suffix text default null
)
returns boolean
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_appointment public.appointments%rowtype;
  v_settings public.whatsapp_automation_settings_v2%rowtype;
  v_customer public.customers%rowtype;
  v_barber public.barbers%rowtype;
  v_org public.organizations%rowtype;
  v_reminder_type public.whatsapp_v2_job_type;
  v_reminder_name text;
  v_reminder_at timestamptz;
  v_candidate record;
  v_start timestamptz;
  v_service_names text;
  v_payload jsonb;
  v_dedupe_key text;
begin
  select * into v_appointment from public.appointments
  where id = p_appointment_id and organization_id = p_organization_id;
  if not found or v_appointment.version is null or v_appointment.status <> 'CONFIRMED' then
    return false;
  end if;
  v_start := lower(v_appointment.service_period);
  if v_start <= now() then return false; end if;

  select * into v_settings from public.whatsapp_automation_settings_v2
  where organization_id = p_organization_id;
  if not found then return false; end if;
  select * into v_org from public.organizations where id = p_organization_id;
  if not found then return false; end if;

  -- Keep the configured priority, but skip reminder times already in the past.
  -- A late T24 is never sent immediately with stale "daqui a 24 horas" copy.
  for v_candidate in
    select candidate.job_type, candidate.reminder_name, candidate.send_at
    from (values
      (1, 'REMINDER_T24_CLIENT'::text, 't24'::text, v_start - interval '24 hours', v_settings.reminder_t24_enabled),
      (2, 'REMINDER_MORNING_CLIENT'::text, 'morning'::text,
        ((v_start at time zone v_org.timezone)::date + v_settings.morning_local_time) at time zone v_org.timezone,
        v_settings.reminder_morning_enabled),
      (3, 'REMINDER_T180_CLIENT'::text, 't180'::text, v_start - interval '180 minutes', v_settings.reminder_t180_enabled),
      (4, 'REMINDER_T45_CLIENT'::text, 't45'::text,
        v_start - make_interval(mins => v_settings.t45_offset_minutes), v_settings.reminder_t45_enabled)
    ) as candidate(priority, job_type, reminder_name, send_at, enabled)
    where candidate.enabled and candidate.send_at > now() and candidate.send_at < v_start
    order by candidate.priority
  loop
    v_reminder_type := v_candidate.job_type::public.whatsapp_v2_job_type;
    v_reminder_name := v_candidate.reminder_name;
    v_reminder_at := v_candidate.send_at;
    exit;
  end loop;
  if v_reminder_at is null then return false; end if;

  select * into v_customer from public.customers
  where id = v_appointment.customer_id and organization_id = p_organization_id;
  if not found or v_customer.phone_e164 is null
     or not public.whatsapp_v2_consented(p_organization_id, v_customer.id) then return false; end if;
  select * into v_barber from public.barbers
  where id = v_appointment.barber_id and organization_id = p_organization_id;
  if not found then return false; end if;
  if exists (
    select 1 from public.whatsapp_automation_jobs job
    where job.organization_id = p_organization_id
      and job.appointment_id = v_appointment.id
      and job.appointment_version = v_appointment.version
      and job.job_type in ('REMINDER_T24_CLIENT', 'REMINDER_MORNING_CLIENT', 'REMINDER_T180_CLIENT', 'REMINDER_T45_CLIENT')
      and (job.status in ('SUBMITTED', 'DELIVERED', 'READ', 'SEND_UNKNOWN')
        or (job.status = 'PROCESSING' and job.send_started_at is not null))
  ) then return false; end if;

  select coalesce(nullif(string_agg(item.service_name_snapshot, ', ' order by item.position), ''), 'Serviço não informado')
  into v_service_names from public.appointment_items item
  where item.organization_id = p_organization_id and item.appointment_id = v_appointment.id;
  v_payload := jsonb_build_object(
    'customer_name', v_customer.full_name,
    'barber_name', v_barber.display_name,
    'service_names', v_service_names,
    'starts_at', v_start,
    'timezone', v_org.timezone,
    'currency', v_appointment.currency,
    'total_cents', v_appointment.total_cents_snapshot,
    'templates', public.whatsapp_v2_default_message_templates() || coalesce(p_templates, v_settings.templates)
  );
  v_dedupe_key := 'v2:' || v_appointment.id || ':v' || v_appointment.version || ':' || v_reminder_name || ':client'
    || coalesce(p_dedupe_suffix, '');
  insert into public.whatsapp_automation_jobs (
    organization_id, connection_id, appointment_id, appointment_version,
    job_type, recipient_e164, payload, scheduled_for, next_attempt_at,
    valid_until, status, dedupe_key
  ) values (
    p_organization_id, p_connection_id, v_appointment.id, v_appointment.version,
    v_reminder_type, v_customer.phone_e164, v_payload, v_reminder_at, v_reminder_at,
    v_start, 'PENDING', v_dedupe_key
  ) on conflict (organization_id, dedupe_key) do nothing;
  return found;
end;
$$;
revoke all on function public.whatsapp_v2_enqueue_presence_reminder(uuid, uuid, uuid, jsonb, text)
  from public, anon, authenticated, service_role;

-- Claiming events only processes a bounded batch. Expensive retry exhaustion
-- cleanup runs on its own bounded maintenance schedule instead of every poll.
create or replace function public.whatsapp_runtime_claim_events(p_worker text, p_limit integer default 10)
returns setof public.whatsapp_webhook_events_v2
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform public.require_service_role();
  return query
  with due as (
    select event.id
    from public.whatsapp_webhook_events_v2 event
    join public.whatsapp_automation_settings_v2 settings using (organization_id)
    where settings.runtime_engine = 'ACTIVE'
      and event.attempt_count < 5
      and event.next_attempt_at <= now()
      and (event.processing_status in ('RECEIVED', 'FAILED')
        or (event.processing_status = 'PROCESSING' and event.lock_expires_at < now()))
    order by event.received_at, event.id
    limit greatest(1, least(coalesce(p_limit, 10), 25))
    for update of event skip locked
  )
  update public.whatsapp_webhook_events_v2 event
  set processing_status = 'PROCESSING',
      attempt_count = event.attempt_count + 1,
      lease_token = gen_random_uuid(),
      locked_by = p_worker,
      locked_at = now(),
      lock_expires_at = now() + interval '90 seconds'
  from due
  where event.id = due.id
  returning event.*;
end;
$$;

create or replace function public.whatsapp_runtime_cleanup_exhausted_events(p_limit integer default 500)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_count integer;
begin
  with exhausted as (
    select event.id
    from public.whatsapp_webhook_events_v2 event
    where event.attempt_count >= 5
      and event.processing_status = 'PROCESSING'
      and event.lock_expires_at < now()
    order by event.lock_expires_at, event.id
    limit greatest(1, least(coalesce(p_limit, 500), 2000))
    for update skip locked
  ), marked as (
    update public.whatsapp_webhook_events_v2 event
    set processing_status = 'DEAD', last_error = 'EVENT_ATTEMPTS_EXHAUSTED',
        processed_at = now(), locked_by = null, lease_token = null,
        lock_expires_at = null
    from exhausted
    where event.id = exhausted.id
    returning event.id
  )
  select count(*)::integer into v_count from marked;
  return v_count;
end;
$$;
revoke all on function public.whatsapp_runtime_cleanup_exhausted_events(integer)
  from public, anon, authenticated, service_role;

do $$
begin
  if not exists (select 1 from cron.job where jobname = 'whatsapp-v2-cleanup-exhausted-events') then
    perform cron.schedule(
      'whatsapp-v2-cleanup-exhausted-events',
      '* * * * *',
      $job$select public.whatsapp_runtime_cleanup_exhausted_events(500)$job$
    );
  end if;
end;
$$;
