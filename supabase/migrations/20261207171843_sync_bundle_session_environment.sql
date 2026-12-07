create function public.sync_subscription_bundle_session_environment()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update public.subscription_bundle_sessions session_row
  set environment_id = new.environment_id
  where session_row.organization_id = new.organization_id
    and session_row.appointment_id = new.id
    and session_row.environment_id is distinct from new.environment_id;

  return null;
end;
$$;

revoke all on function public.sync_subscription_bundle_session_environment()
  from public, anon, authenticated, service_role;

create trigger appointments_sync_subscription_bundle_environment
  after update of environment_id on public.appointments
  for each row
  when (old.environment_id is distinct from new.environment_id)
  execute function public.sync_subscription_bundle_session_environment();
