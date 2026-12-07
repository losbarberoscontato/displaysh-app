begin;

alter function public.set_subscription_plan_external_link(uuid, uuid, text)
  security invoker;

alter function public.set_subscription_plan_external_link(uuid, uuid, text)
  set search_path = '';

revoke all on function public.set_subscription_plan_external_link(uuid, uuid, text)
  from public, anon, service_role;
grant execute on function public.set_subscription_plan_external_link(uuid, uuid, text)
  to authenticated;

commit;
