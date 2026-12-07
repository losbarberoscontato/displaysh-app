-- Modelos versionados e documentos de assinatura isolados por organização.
insert into public.platform_modules(key,name,description)
values ('contracts','Contratos','Modelos de contrato, documentos e comprovantes de aceite de clientes.')
on conflict (key) do update set name=excluded.name,description=excluded.description,updated_at=now();

create table public.contract_templates (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 2 and 120),
  active boolean not null default true,
  current_version_id uuid,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(id,organization_id)
);
create table public.contract_template_versions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  template_id uuid not null,
  version integer not null check(version > 0),
  acceptance_mode text not null check(acceptance_mode in ('CLICK','SELFIE','PHOTO_ID')),
  settings jsonb not null default '{}'::jsonb check(jsonb_typeof(settings)='object'),
  items jsonb not null check(jsonb_typeof(items)='array'),
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  unique(id,organization_id), unique(template_id,version),
  foreign key(template_id,organization_id) references public.contract_templates(id,organization_id)
);
alter table public.contract_templates add constraint contract_templates_current_version_fk
  foreign key(current_version_id,organization_id) references public.contract_template_versions(id,organization_id);
alter table public.subscription_plans add column if not exists contract_template_id uuid;
alter table public.subscription_plans add constraint subscription_plans_contract_template_fk
  foreign key(contract_template_id,organization_id) references public.contract_templates(id,organization_id);

create table public.subscription_contract_documents (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  subscription_id uuid not null,
  template_version_id uuid not null,
  template_name text not null,
  acceptance_mode text not null check(acceptance_mode in ('CLICK','SELFIE','PHOTO_ID')),
  settings jsonb not null,
  items jsonb not null,
  values_snapshot jsonb not null,
  rendered_text text not null,
  body_sha256 text not null check(body_sha256 ~ '^[0-9a-f]{64}$'),
  missing_variables text[] not null default '{}',
  created_at timestamptz not null default now(),
  unique(subscription_id), unique(id,organization_id),
  foreign key(subscription_id,organization_id) references public.customer_subscriptions(id,organization_id) on delete cascade,
  foreign key(template_version_id,organization_id) references public.contract_template_versions(id,organization_id)
);
create table public.subscription_contract_evidence (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  subscription_id uuid not null,
  kind text not null check(kind in ('SELFIE','PHOTO_ID')),
  storage_path text not null unique,
  uploaded_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  purged_at timestamptz,
  unique(subscription_id),
  foreign key(subscription_id,organization_id) references public.customer_subscriptions(id,organization_id) on delete cascade
);

alter table public.contract_templates enable row level security;
alter table public.contract_templates force row level security;
alter table public.contract_template_versions enable row level security;
alter table public.contract_template_versions force row level security;
alter table public.subscription_contract_documents enable row level security;
alter table public.subscription_contract_documents force row level security;
alter table public.subscription_contract_evidence enable row level security;
alter table public.subscription_contract_evidence force row level security;
create policy contract_templates_owner_read on public.contract_templates for select to authenticated
  using(public.is_organization_owner(organization_id));
create policy contract_template_versions_owner_read on public.contract_template_versions for select to authenticated
  using(public.is_organization_owner(organization_id));
create policy subscription_contract_documents_participant_read on public.subscription_contract_documents for select to authenticated
  using(public.is_organization_owner(organization_id) or exists(
    select 1 from public.customer_subscriptions s where s.id=subscription_id and s.organization_id=organization_id
      and public.is_organization_customer(organization_id,s.customer_id)));
create policy subscription_contract_evidence_participant_read on public.subscription_contract_evidence for select to authenticated
  using(public.is_organization_owner(organization_id) or exists(
    select 1 from public.customer_subscriptions s where s.id=subscription_id and s.organization_id=organization_id
      and public.is_organization_customer(organization_id,s.customer_id)));
grant select on public.contract_templates,public.contract_template_versions,
  public.subscription_contract_documents,public.subscription_contract_evidence to authenticated;

create function public.save_contract_template(p_organization_id uuid,p_template_id uuid,p_name text,p_acceptance_mode text,p_settings jsonb,p_items jsonb)
returns uuid language plpgsql security definer set search_path=public,pg_temp as $$
declare v_template public.contract_templates; v_id uuid; v_item jsonb; v_token text; v_version integer;
begin
  if not public.is_organization_owner(p_organization_id) or not public.organization_module_enabled(p_organization_id,'contracts') then
    raise exception using errcode='42501',message='Módulo Contratos inativo ou acesso negado'; end if;
  if char_length(btrim(coalesce(p_name,''))) not between 2 and 120 or p_acceptance_mode not in ('CLICK','SELFIE','PHOTO_ID')
    or jsonb_typeof(p_settings)<>'object' or jsonb_typeof(p_items)<>'array' or jsonb_array_length(p_items) not between 1 and 100 then
    raise exception using errcode='22023',message='Modelo de contrato inválido'; end if;
  for v_item in select value from jsonb_array_elements(p_items) loop
    if jsonb_typeof(v_item)<>'object' or v_item->>'kind' not in ('TITLE','NUMBER','PARTY','CLAUSE','PARAGRAPH','TEXT','DATE','SIGNATURE','IMAGE')
      or char_length(coalesce(v_item->>'text','')) > 10000
      or (v_item->>'kind'<>'IMAGE' and char_length(btrim(coalesce(v_item->>'text','')))=0) then
      raise exception using errcode='22023',message='Item de contrato inválido'; end if;
    if v_item->>'kind'='IMAGE' and ((v_item->>'asset_path') !~ ('^'||p_organization_id::text||'/[0-9a-f-]{36}\.(jpg|jpeg|png)$')
      or not exists(select 1 from storage.objects where bucket_id='contract-assets' and name=v_item->>'asset_path')) then
      raise exception using errcode='22023',message='Imagem de contrato inválida'; end if;
    for v_token in select captures[1] from regexp_matches(coalesce(v_item->>'text',''),'\{\{([a-z_]+)\}\}','g') as matched(captures) loop
      if v_token not in ('customer_name','customer_cpf','customer_birth_date','customer_phone','customer_email',
        'organization_name','plan_name','service_name','contract_number','total_price','entry_price','installment_count',
        'installment_price','total_sessions','duration_months','session_duration','scheduling_mode','first_session_date',
        'first_due_date','contract_date') then
        raise exception using errcode='22023',message='Variável de contrato não permitida: '||v_token; end if;
    end loop;
  end loop;
  if char_length(public.contract_render_items(p_items,'{}'::jsonb,p_settings)) < 20 then
    raise exception using errcode='22023',message='Contrato deve conter pelo menos 20 caracteres'; end if;
  if p_template_id is null then
    insert into public.contract_templates(organization_id,name,created_by)
    values(p_organization_id,btrim(p_name),auth.uid()) returning * into v_template;
  else
    select * into v_template from public.contract_templates where id=p_template_id and organization_id=p_organization_id for update;
    if v_template.id is null then raise exception using errcode='P0002',message='Modelo não encontrado'; end if;
    update public.contract_templates set name=btrim(p_name),updated_at=now() where id=v_template.id;
  end if;
  select coalesce(max(version),0)+1 into v_version from public.contract_template_versions where template_id=v_template.id;
  insert into public.contract_template_versions(organization_id,template_id,version,acceptance_mode,settings,items,created_by)
  values(p_organization_id,v_template.id,v_version,p_acceptance_mode,p_settings,p_items,auth.uid()) returning id into v_id;
  update public.contract_templates set current_version_id=v_id where id=v_template.id;
  return v_template.id;
end $$;
create function public.set_contract_template_active(p_organization_id uuid,p_template_id uuid,p_active boolean)
returns void language plpgsql security definer set search_path=public,pg_temp as $$
begin
  if not public.is_organization_owner(p_organization_id) or not public.organization_module_enabled(p_organization_id,'contracts') then
    raise exception using errcode='42501',message='Módulo Contratos inativo ou acesso negado'; end if;
  update public.contract_templates set active=p_active,updated_at=now() where id=p_template_id and organization_id=p_organization_id;
  if not found then raise exception using errcode='P0002',message='Modelo não encontrado'; end if;
end $$;
create function public.set_subscription_plan_contract_template(p_organization_id uuid,p_plan_id uuid,p_template_id uuid)
returns void language plpgsql security definer set search_path=public,pg_temp as $$
begin
  if not public.is_organization_owner(p_organization_id) or not public.organization_module_enabled(p_organization_id,'contracts') then
    raise exception using errcode='42501',message='Módulo Contratos inativo ou acesso negado'; end if;
  if p_template_id is not null and not exists(select 1 from public.contract_templates
    where id=p_template_id and organization_id=p_organization_id and active and current_version_id is not null) then
    raise exception using errcode='22023',message='Selecione modelo ativo'; end if;
  update public.subscription_plans set contract_template_id=p_template_id,updated_at=now()
    where id=p_plan_id and organization_id=p_organization_id;
  if not found then raise exception using errcode='P0002',message='Plano não encontrado'; end if;
end $$;

create function public.contract_subscription_values(p_subscription_id uuid)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_sub public.customer_subscriptions; v_customer public.customers; v_plan public.subscription_plans;
  v_version public.subscription_plan_versions; v_bundle public.subscription_bundle_contracts; v_org public.organizations; v_service text;
begin
  select * into strict v_sub from public.customer_subscriptions where id=p_subscription_id;
  select * into v_customer from public.customers where id=v_sub.customer_id and organization_id=v_sub.organization_id;
  select * into v_plan from public.subscription_plans where id=v_sub.plan_id and organization_id=v_sub.organization_id;
  select * into v_version from public.subscription_plan_versions where id=v_sub.plan_version_id and organization_id=v_sub.organization_id;
  select * into v_bundle from public.subscription_bundle_contracts where subscription_id=v_sub.id and organization_id=v_sub.organization_id;
  select * into v_org from public.organizations where id=v_sub.organization_id;
  select name into v_service from public.services where id=v_version.bundle_service_id and organization_id=v_sub.organization_id;
  if v_service is null then
    select service_name_snapshot into v_service from public.subscription_plan_services
      where plan_version_id=v_version.id and organization_id=v_sub.organization_id order by position limit 1;
  end if;
  return jsonb_build_object(
    'customer_name',v_customer.full_name,'customer_cpf',v_customer.cpf_cnpj,
    'customer_birth_date',to_char(v_customer.birth_date,'DD/MM/YYYY'),'customer_phone',v_customer.phone_e164,
    'customer_email',v_customer.email,'organization_name',v_org.name,'plan_name',v_plan.name,
    'service_name',v_service,'contract_number',v_sub.contract_number::text,
    'total_price','R$ '||replace(to_char(coalesce(v_bundle.total_price_cents,v_version.price_cents)/100.0,'FM999999990D00'),'.',','),
    'entry_price','R$ '||replace(to_char(coalesce(v_bundle.entry_cents,v_version.bundle_entry_cents,0)/100.0,'FM999999990D00'),'.',','),
    'installment_count',coalesce(v_bundle.installment_count,v_version.bundle_installment_count,1)::text,
    'installment_price','R$ '||replace(to_char(
      ((coalesce(v_bundle.total_price_cents,v_version.price_cents)-coalesce(v_bundle.entry_cents,v_version.bundle_entry_cents,0)) /
       greatest(coalesce(v_bundle.installment_count,v_version.bundle_installment_count,1),1))::numeric/100.0,'FM999999990D00'),'.',','),
    'total_sessions',coalesce(v_bundle.total_sessions,v_version.bundle_total_sessions,v_version.sessions_per_cycle)::text,
    'duration_months',v_version.duration_months::text,
    'session_duration',coalesce(v_bundle.session_duration_minutes,v_version.bundle_session_duration_minutes)::text,
    'scheduling_mode',case coalesce(v_bundle.scheduling_mode,v_version.bundle_scheduling_mode) when 'FIXED' then 'Fixo' when 'FREE' then 'Livre' else null end,
    'first_session_date',to_char(coalesce(v_bundle.first_session_date,v_sub.start_date),'DD/MM/YYYY'),
    'first_due_date',to_char(coalesce(v_bundle.first_installment_due_on,v_sub.first_due_date),'DD/MM/YYYY'),
    'contract_date',to_char((v_sub.created_at at time zone v_org.timezone)::date,'DD/MM/YYYY'));
end $$;

create function public.contract_missing_variables(p_items jsonb,p_values jsonb)
returns text[] language plpgsql immutable set search_path=public,pg_temp as $$
declare v_item jsonb; v_token text; v_missing text[]:='{}';
begin
  for v_item in select value from jsonb_array_elements(p_items) loop
    for v_token in select captures[1] from regexp_matches(coalesce(v_item->>'text',''),'\{\{([a-z_]+)\}\}','g') as matched(captures) loop
      if nullif(btrim(p_values->>v_token),'') is null and not v_token=any(v_missing) then v_missing:=array_append(v_missing,v_token); end if;
    end loop;
  end loop;
  return v_missing;
end $$;
create function public.contract_render_items(p_items jsonb,p_values jsonb,p_settings jsonb)
returns text language plpgsql immutable set search_path=public,pg_temp as $$
declare v_item jsonb; v_text text; v_token text; v_result text:=''; v_clause integer:=0; v_paragraph integer:=0; v_prefix text;
begin
  for v_item in select value from jsonb_array_elements(p_items) loop
    v_text:=coalesce(v_item->>'text','');
    for v_token in select captures[1] from regexp_matches(v_text,'\{\{([a-z_]+)\}\}','g') as matched(captures) loop
      v_text:=replace(v_text,'{{'||v_token||'}}',coalesce(nullif(p_values->>v_token,''),'[INFORMAR '||v_token||']'));
    end loop;
    v_prefix:='';
    if v_item->>'kind'='CLAUSE' then
      v_clause:=v_clause+1; v_paragraph:=0;
      v_prefix:=case p_settings->>'clause_format' when 'CLAUSULA' then 'CLÁUSULA '||v_clause||'ª — ' else v_clause||'. ' end;
    elsif v_item->>'kind'='PARAGRAPH' then
      v_paragraph:=v_paragraph+1;
      v_prefix:=case p_settings->>'paragraph_format' when 'DECIMAL' then v_clause||'.'||v_paragraph||' ' when 'WORD' then 'PARÁGRAFO '||v_paragraph||'º — ' else '§ '||v_paragraph||'º — ' end;
    elsif v_item->>'kind'='IMAGE' then v_prefix:='[Imagem: ';
      v_text:=v_text||']';
    end if;
    v_result:=v_result||case when v_result='' then '' else E'\n\n' end||v_prefix||v_text;
  end loop;
  return v_result;
end $$;

create function public.issue_subscription_contract_document(p_subscription_id uuid)
returns void language plpgsql security definer set search_path=public,pg_temp as $$
declare v_sub public.customer_subscriptions; v_template public.contract_templates; v_version public.contract_template_versions;
  v_values jsonb; v_body text;
begin
  select * into v_sub from public.customer_subscriptions where id=p_subscription_id for update;
  if v_sub.id is null or v_sub.contract_accepted_at is not null or not public.organization_module_enabled(v_sub.organization_id,'contracts') then return; end if;
  select * into v_template from public.contract_templates where id=(select contract_template_id from public.subscription_plans
    where id=v_sub.plan_id and organization_id=v_sub.organization_id) and organization_id=v_sub.organization_id and active;
  if v_template.id is null then return; end if;
  select * into v_version from public.contract_template_versions where id=v_template.current_version_id and organization_id=v_sub.organization_id;
  if v_version.id is null then return; end if;
  v_values:=public.contract_subscription_values(v_sub.id);
  v_body:=public.contract_render_items(v_version.items,v_values,v_version.settings);
  insert into public.subscription_contract_documents(organization_id,subscription_id,template_version_id,template_name,acceptance_mode,settings,items,values_snapshot,rendered_text,body_sha256,missing_variables)
  values(v_sub.organization_id,v_sub.id,v_version.id,v_template.name,v_version.acceptance_mode,v_version.settings,v_version.items,v_values,v_body,
    encode(extensions.digest(v_body,'sha256'),'hex'),
    public.contract_missing_variables(v_version.items,v_values)) on conflict(subscription_id) do nothing;
  if found then update public.customer_subscriptions set contract_body_snapshot=v_body where id=v_sub.id; end if;
end $$;
create function public.issue_subscription_contract_after_insert() returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
begin
  if not exists(select 1 from public.subscription_plan_versions where id=new.plan_version_id and model='SESSION_BUNDLE_V1') then
    perform public.issue_subscription_contract_document(new.id); end if;
  return new;
end $$;
create trigger issue_subscription_contract_after_insert after insert on public.customer_subscriptions
  for each row execute function public.issue_subscription_contract_after_insert();
create function public.issue_bundle_contract_after_insert() returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
begin perform public.issue_subscription_contract_document(new.subscription_id); return new; end $$;
create trigger issue_bundle_contract_after_insert after insert on public.subscription_bundle_contracts
  for each row execute function public.issue_bundle_contract_after_insert();

create function public.complete_subscription_contract_fields(p_organization_id uuid,p_subscription_id uuid,p_values jsonb)
returns text[] language plpgsql security definer set search_path=public,pg_temp as $$
declare v_doc public.subscription_contract_documents; v_sub public.customer_subscriptions; v_key text; v_value text; v_values jsonb;
begin
  select * into strict v_sub from public.customer_subscriptions where id=p_subscription_id and organization_id=p_organization_id for update;
  if not public.is_organization_customer(p_organization_id,v_sub.customer_id) or v_sub.contract_accepted_at is not null then
    raise exception using errcode='42501',message='Contrato não pode ser alterado'; end if;
  select * into strict v_doc from public.subscription_contract_documents where subscription_id=p_subscription_id and organization_id=p_organization_id for update;
  if jsonb_typeof(p_values)<>'object' then raise exception using errcode='22023',message='Dados inválidos'; end if;
  v_values:=v_doc.values_snapshot;
  for v_key,v_value in select key,value from jsonb_each_text(p_values) loop
    if v_key not in ('customer_cpf','customer_birth_date','customer_phone','customer_email') or not v_key=any(v_doc.missing_variables)
      or char_length(btrim(v_value)) not between 3 and 160 then
      raise exception using errcode='22023',message='Campo contratual inválido'; end if;
    if v_key='customer_cpf' and v_value !~ '^([0-9]{11}|[0-9]{14})$' then raise exception using errcode='22023',message='CPF/CNPJ inválido'; end if;
    if v_key='customer_birth_date' and v_value !~ '^[0-3][0-9]/[0-1][0-9]/[12][0-9]{3}$' then raise exception using errcode='22023',message='Data de nascimento inválida'; end if;
    if v_key='customer_email' and v_value !~ '^[^@ ]+@[^@ ]+\.[^@ ]+$' then raise exception using errcode='22023',message='E-mail inválido'; end if;
    if v_key='customer_phone' and v_value !~ '^\+[1-9][0-9]{7,14}$' then raise exception using errcode='22023',message='Telefone inválido'; end if;
    v_values:=jsonb_set(v_values,array[v_key],to_jsonb(btrim(v_value)));
  end loop;
  update public.subscription_contract_documents set values_snapshot=v_values,
    rendered_text=public.contract_render_items(v_doc.items,v_values,v_doc.settings),
    body_sha256=encode(extensions.digest(public.contract_render_items(v_doc.items,v_values,v_doc.settings),'sha256'),'hex'),
    missing_variables=public.contract_missing_variables(v_doc.items,v_values)
    where id=v_doc.id returning missing_variables into v_doc.missing_variables;
  update public.customer_subscriptions set contract_body_snapshot=public.contract_render_items(v_doc.items,v_values,v_doc.settings) where id=v_sub.id;
  return v_doc.missing_variables;
end $$;
create function public.guard_accepted_contract_document() returns trigger language plpgsql set search_path=public,pg_temp as $$
begin
  if exists(select 1 from public.customer_subscriptions where id=old.subscription_id and organization_id=old.organization_id and contract_accepted_at is not null) then
    raise exception using errcode='42501',message='Contrato aceito é imutável'; end if;
  return new;
end $$;
create trigger guard_accepted_contract_document before update or delete on public.subscription_contract_documents
  for each row execute function public.guard_accepted_contract_document();

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values('contract-evidence','contract-evidence',false,10485760,array['image/jpeg','image/png','image/webp'])
on conflict(id) do nothing;
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values('contract-assets','contract-assets',false,10485760,array['image/jpeg','image/png'])
on conflict(id) do nothing;
create policy contract_assets_owner_insert on storage.objects for insert to authenticated with check (
  bucket_id='contract-assets' and public.is_organization_owner(((storage.foldername(name))[1])::uuid));
create policy contract_assets_owner_read on storage.objects for select to authenticated using (
  bucket_id='contract-assets' and public.is_organization_owner(((storage.foldername(name))[1])::uuid));
create policy contract_assets_customer_read on storage.objects for select to authenticated using (
  bucket_id='contract-assets' and exists(
    select 1 from public.subscription_contract_documents d
    join public.customer_subscriptions s on s.id=d.subscription_id and s.organization_id=d.organization_id
    where d.items @> jsonb_build_array(jsonb_build_object('asset_path',name))
      and public.is_organization_customer(s.organization_id,s.customer_id)));
create policy contract_evidence_insert on storage.objects for insert to authenticated with check (
  bucket_id='contract-evidence' and (storage.foldername(name))[3]=auth.uid()::text
  and exists(select 1 from public.customer_subscriptions s where s.organization_id::text=(storage.foldername(name))[1]
    and s.id::text=(storage.foldername(name))[2] and public.is_organization_customer(s.organization_id,s.customer_id)
    and s.contract_accepted_at is null));
create policy contract_evidence_read on storage.objects for select to authenticated using (
  bucket_id='contract-evidence' and exists(select 1 from public.customer_subscriptions s
    where s.organization_id::text=(storage.foldername(name))[1] and s.id::text=(storage.foldername(name))[2]
    and (public.is_organization_owner(s.organization_id) or public.is_organization_customer(s.organization_id,s.customer_id))));

create function public.register_subscription_contract_evidence(p_organization_id uuid,p_subscription_id uuid,p_storage_path text)
returns void language plpgsql security definer set search_path=public,pg_temp as $$
declare v_sub public.customer_subscriptions; v_doc public.subscription_contract_documents;
begin
  select * into strict v_sub from public.customer_subscriptions where id=p_subscription_id and organization_id=p_organization_id for update;
  if not public.is_organization_customer(p_organization_id,v_sub.customer_id) or v_sub.contract_accepted_at is not null then
    raise exception using errcode='42501',message='Envio de comprovante negado'; end if;
  select * into strict v_doc from public.subscription_contract_documents where subscription_id=v_sub.id and organization_id=p_organization_id;
  if v_doc.acceptance_mode='CLICK' or p_storage_path !~ ('^'||p_organization_id::text||'/'||p_subscription_id::text||'/'||auth.uid()::text||'/[0-9a-f-]{36}\.(jpg|jpeg|png|webp)$')
    or not exists(select 1 from storage.objects where bucket_id='contract-evidence' and name=p_storage_path) then
    raise exception using errcode='22023',message='Comprovante inválido'; end if;
  insert into public.subscription_contract_evidence(organization_id,subscription_id,kind,storage_path,uploaded_by)
  values(p_organization_id,p_subscription_id,v_doc.acceptance_mode,p_storage_path,auth.uid())
  on conflict(subscription_id) do update set storage_path=excluded.storage_path,created_at=now(),uploaded_by=excluded.uploaded_by
    where public.subscription_contract_evidence.uploaded_by=auth.uid() and v_sub.contract_accepted_at is null;
end $$;
create function public.guard_subscription_contract_acceptance() returns trigger language plpgsql set search_path=public,pg_temp as $$
declare v_doc public.subscription_contract_documents;
begin
  if old.contract_accepted_at is null and new.contract_accepted_at is not null then
    select * into v_doc from public.subscription_contract_documents where subscription_id=new.id and organization_id=new.organization_id;
    if v_doc.id is not null then
      if cardinality(v_doc.missing_variables)>0 then raise exception using errcode='22023',message='Preencha os dados pendentes do contrato'; end if;
      if v_doc.acceptance_mode<>'CLICK' and not exists(select 1 from public.subscription_contract_evidence e
        where e.subscription_id=new.id and e.organization_id=new.organization_id and e.kind=v_doc.acceptance_mode and e.purged_at is null) then
        raise exception using errcode='22023',message='Envie o comprovante antes do aceite'; end if;
    end if;
  end if;
  return new;
end $$;
create trigger guard_subscription_contract_acceptance before update of contract_accepted_at on public.customer_subscriptions
  for each row execute function public.guard_subscription_contract_acceptance();

-- O texto específico legado permanece como fallback enquanto o módulo estiver inativo.
do $$
declare v_plan public.subscription_plans; v_owner uuid; v_template_id uuid; v_version_id uuid;
begin
  for v_plan in select * from public.subscription_plans where contract_body_override is not null loop
    select user_id into v_owner from public.organization_memberships
     where organization_id=v_plan.organization_id and active and role='OWNER' limit 1;
    if v_owner is null then continue; end if;
    insert into public.contract_templates(organization_id,name,created_by)
    values(v_plan.organization_id,left('Contrato de '||v_plan.name,120),v_owner) returning id into v_template_id;
    insert into public.contract_template_versions(organization_id,template_id,version,acceptance_mode,settings,items,created_by)
    values(v_plan.organization_id,v_template_id,1,'CLICK',
      '{"clause_format":"NUMBER","paragraph_format":"SECTION","header":true,"show_logo":true,"show_name":true,"footer":""}'::jsonb,
      jsonb_build_array(jsonb_build_object('id',gen_random_uuid()::text,'kind','TEXT','text',v_plan.contract_body_override)),v_owner)
    returning id into v_version_id;
    update public.contract_templates set current_version_id=v_version_id where id=v_template_id;
    update public.subscription_plans set contract_template_id=v_template_id where id=v_plan.id;
  end loop;
end $$;

revoke all on function public.save_contract_template(uuid,uuid,text,text,jsonb,jsonb),
  public.set_contract_template_active(uuid,uuid,boolean),public.set_subscription_plan_contract_template(uuid,uuid,uuid),
  public.complete_subscription_contract_fields(uuid,uuid,jsonb),public.register_subscription_contract_evidence(uuid,uuid,text)
  from public,anon;
grant execute on function public.save_contract_template(uuid,uuid,text,text,jsonb,jsonb),
  public.set_contract_template_active(uuid,uuid,boolean),public.set_subscription_plan_contract_template(uuid,uuid,uuid),
  public.complete_subscription_contract_fields(uuid,uuid,jsonb),public.register_subscription_contract_evidence(uuid,uuid,text)
  to authenticated;
revoke all on function public.contract_subscription_values(uuid),public.contract_missing_variables(jsonb,jsonb),
  public.contract_render_items(jsonb,jsonb,jsonb),public.issue_subscription_contract_document(uuid),
  public.issue_subscription_contract_after_insert(),public.issue_bundle_contract_after_insert(),public.guard_subscription_contract_acceptance(),
  public.guard_accepted_contract_document()
  from public,anon,authenticated;
