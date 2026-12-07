-- Fotos de aceite: exclusão cinco anos após encerramento. Uploads órfãos: 24 horas.
create function public.contract_evidence_purge_candidates(p_limit integer default 100)
returns table(evidence_id uuid,storage_path text)
language sql security definer set search_path=public,storage,pg_temp as $$
  select e.id,e.storage_path
    from public.subscription_contract_evidence e
    join public.customer_subscriptions s on s.id=e.subscription_id and s.organization_id=e.organization_id
   where e.purged_at is null and s.status::text in ('CANCELED','EXPIRED','DECLINED')
     and now() >= coalesce(s.cancellation_effective_date,s.end_date,s.created_at::date)::timestamptz + interval '5 years'
  union all
  select null::uuid,o.name
    from storage.objects o
   where o.bucket_id='contract-evidence' and o.created_at < now() - interval '1 day'
     and not exists(select 1 from public.subscription_contract_evidence e where e.storage_path=o.name)
  limit least(greatest(p_limit,1),500)
$$;
create function public.mark_contract_evidence_purged(p_evidence_id uuid,p_storage_path text)
returns void language plpgsql security definer set search_path=public,pg_temp as $$
begin
  perform public.require_service_role();
  update public.subscription_contract_evidence set purged_at=now()
   where id=p_evidence_id and storage_path=p_storage_path and purged_at is null;
end $$;
revoke all on function public.contract_evidence_purge_candidates(integer),public.mark_contract_evidence_purged(uuid,text)
  from public,anon,authenticated;
grant execute on function public.contract_evidence_purge_candidates(integer),public.mark_contract_evidence_purged(uuid,text)
  to service_role;
select cron.schedule('display_contract_evidence_purge','23 4 * * *',
  $job$select app_private.dispatch_edge_function('contract-evidence-purge','{}'::jsonb)$job$)
where not exists(select 1 from cron.job where jobname='display_contract_evidence_purge');
