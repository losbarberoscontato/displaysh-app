alter table public.organizations
  add column if not exists business_email text,
  add column if not exists cnpj text;

alter table public.organizations
  add constraint organizations_business_email_format
  check (business_email is null or (char_length(business_email) <= 254 and business_email ~* '^[^@ ]+@[^@ ]+\.[^@ ]+$')),
  add constraint organizations_cnpj_format
  check (cnpj is null or cnpj ~ '^[A-Z0-9]{12}[0-9]{2}$');

create table public.customer_contract_addresses (
  organization_id uuid not null,
  customer_id uuid not null,
  street text not null default '',
  number text not null default '',
  complement text not null default '',
  district text not null default '',
  city text not null default '',
  state text not null default '',
  postal_code text not null default '',
  updated_at timestamptz not null default now(),
  primary key (organization_id, customer_id),
  foreign key (customer_id, organization_id) references public.customers(id, organization_id) on delete cascade,
  check (char_length(street) <= 160),
  check (char_length(number) <= 40),
  check (char_length(complement) <= 120),
  check (char_length(district) <= 120),
  check (char_length(city) <= 120),
  check (state = '' or char_length(state) = 2),
  check (char_length(postal_code) <= 20)
);

alter table public.customer_contract_addresses enable row level security;
alter table public.customer_contract_addresses force row level security;
create policy customer_contract_addresses_module_read on public.customer_contract_addresses
  for select to authenticated using (
    public.organization_module_enabled(organization_id, 'contracts')
    and (
      public.is_organization_owner(organization_id)
      or exists (
        select 1 from public.customers c
        where c.id = customer_contract_addresses.customer_id
          and c.organization_id = customer_contract_addresses.organization_id
          and c.auth_user_id = auth.uid() and c.active and c.merged_into_customer_id is null
      )
    )
  );
revoke all on public.customer_contract_addresses from public, anon, authenticated;
grant select on public.customer_contract_addresses to authenticated;

create function public.get_my_customer_contract_address(p_organization_id uuid)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_customer_id uuid; v_address public.customer_contract_addresses;
begin
  select id into v_customer_id from public.customers
    where organization_id=p_organization_id and auth_user_id=auth.uid() and active and merged_into_customer_id is null;
  if v_customer_id is null then raise exception using errcode='42501',message='customer access denied'; end if;
  if not public.organization_module_enabled(p_organization_id,'contracts') then
    return jsonb_build_object('enabled',false,'address',null);
  end if;
  select * into v_address from public.customer_contract_addresses
    where organization_id=p_organization_id and customer_id=v_customer_id;
  return jsonb_build_object('enabled',true,'address',jsonb_build_object(
    'street',coalesce(v_address.street,''),'number',coalesce(v_address.number,''),
    'complement',coalesce(v_address.complement,''),'district',coalesce(v_address.district,''),
    'city',coalesce(v_address.city,''),'state',coalesce(v_address.state,''),
    'postal_code',coalesce(v_address.postal_code,'')));
end $$;

create function public.save_customer_contract_address(
  p_organization_id uuid,p_customer_id uuid,p_address jsonb
)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_address jsonb; v_row public.customer_contract_addresses;
begin
  if not public.organization_module_enabled(p_organization_id,'contracts') then
    raise exception using errcode='42501',message='Módulo Contratos inativo';
  end if;
  if not public.is_organization_owner(p_organization_id) and not exists (
    select 1 from public.customers c where c.id=p_customer_id and c.organization_id=p_organization_id
      and c.auth_user_id=auth.uid() and c.active and c.merged_into_customer_id is null
  ) then raise exception using errcode='42501',message='customer address access denied'; end if;
  if jsonb_typeof(p_address) is distinct from 'object' or (p_address - array['street','number','complement','district','city','state','postal_code']) is distinct from '{}'::jsonb then
    raise exception using errcode='22023',message='Endereço inválido';
  end if;
  v_address:=jsonb_build_object(
    'street',btrim(coalesce(p_address->>'street','')),'number',btrim(coalesce(p_address->>'number','')),
    'complement',btrim(coalesce(p_address->>'complement','')),'district',btrim(coalesce(p_address->>'district','')),
    'city',btrim(coalesce(p_address->>'city','')),'state',upper(btrim(coalesce(p_address->>'state',''))),
    'postal_code',btrim(coalesce(p_address->>'postal_code','')));
  if char_length(v_address->>'street')>160 or char_length(v_address->>'number')>40
    or char_length(v_address->>'complement')>120 or char_length(v_address->>'district')>120
    or char_length(v_address->>'city')>120 or char_length(v_address->>'state') not in (0,2)
    or char_length(v_address->>'postal_code')>20 then
    raise exception using errcode='22023',message='Confira os campos do endereço';
  end if;
  insert into public.customer_contract_addresses(organization_id,customer_id,street,number,complement,district,city,state,postal_code)
  values(p_organization_id,p_customer_id,v_address->>'street',v_address->>'number',v_address->>'complement',
    v_address->>'district',v_address->>'city',v_address->>'state',v_address->>'postal_code')
  on conflict(organization_id,customer_id) do update set street=excluded.street,number=excluded.number,
    complement=excluded.complement,district=excluded.district,city=excluded.city,state=excluded.state,
    postal_code=excluded.postal_code,updated_at=now()
  returning * into v_row;
  return jsonb_build_object('street',v_row.street,'number',v_row.number,'complement',v_row.complement,
    'district',v_row.district,'city',v_row.city,'state',v_row.state,'postal_code',v_row.postal_code);
end $$;

revoke all on function public.get_my_customer_contract_address(uuid),public.save_customer_contract_address(uuid,uuid,jsonb) from public,anon;
grant execute on function public.get_my_customer_contract_address(uuid),public.save_customer_contract_address(uuid,uuid,jsonb) to authenticated;

create function public.guard_customer_sensitive_fields()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
begin
  if new.full_name is not distinct from old.full_name
    and new.phone_e164 is not distinct from old.phone_e164
    and new.email is not distinct from old.email
    and new.birth_date is not distinct from old.birth_date
    and new.cpf_cnpj is not distinct from old.cpf_cnpj then return new; end if;
  if coalesce(auth.role(),'')='service_role' or auth.uid() is null or public.is_platform_admin() then return new; end if;
  if exists(select 1 from app_private.client_identity_write_context ctx
      where ctx.backend_pid=pg_backend_pid() and ctx.transaction_id=txid_current()
        and ctx.auth_user_id in (old.auth_user_id,new.auth_user_id) and ctx.purpose in ('SYNC','CLAIM')) then return new; end if;
  raise exception using errcode='42501',message='Dados pessoais sensíveis só podem ser alterados pelo cliente';
end $$;
create trigger customers_guard_sensitive_fields
  before update of full_name,phone_e164,email,birth_date,cpf_cnpj on public.customers
  for each row execute function public.guard_customer_sensitive_fields();
revoke all on function public.guard_customer_sensitive_fields() from public,anon,authenticated;

create or replace function public.upsert_my_customer(
  p_organization_id uuid,p_full_name text,p_phone_e164 text,p_email text default null,p_birth_date date default null
)
returns uuid language plpgsql security definer set search_path=public,pg_temp as $$
declare v_user_id uuid:=auth.uid(); v_customer_id uuid;
begin
  if v_user_id is null then raise exception using errcode='28000',message='authentication required'; end if;
  if not exists(select 1 from public.organizations where id=p_organization_id) then
    raise exception using errcode='P0002',message='organization not found'; end if;
  if not public.organization_accepts_new_bookings(p_organization_id) then
    raise exception using errcode='42501',message='organization is not accepting customer onboarding'; end if;
  insert into public.profiles(id) values(v_user_id) on conflict(id) do nothing;
  insert into app_private.client_identity_write_context(backend_pid,transaction_id,auth_user_id,purpose)
    values(pg_backend_pid(),txid_current(),v_user_id,'SYNC')
    on conflict(backend_pid,transaction_id,auth_user_id) do update set purpose='SYNC',created_at=clock_timestamp();
  insert into public.customers(organization_id,auth_user_id,full_name,phone_e164,email,birth_date)
  values(p_organization_id,v_user_id,btrim(p_full_name),p_phone_e164,nullif(btrim(p_email),''),p_birth_date)
  on conflict(organization_id,auth_user_id) where auth_user_id is not null do update set
    full_name=excluded.full_name,phone_e164=excluded.phone_e164,email=excluded.email,birth_date=excluded.birth_date,
    active=true,merged_into_customer_id=null returning id into v_customer_id;
  delete from app_private.client_identity_write_context where backend_pid=pg_backend_pid()
    and transaction_id=txid_current() and auth_user_id=v_user_id;
  return v_customer_id;
end $$;

create or replace function public.update_organization_settings(
  p_organization_id uuid,p_name text,p_slug text,p_public_contact_phone_e164 text,
  p_logo_path text,p_cancellation_lead_minutes integer,p_business_email text,p_cnpj text
)
returns public.organizations language plpgsql security definer set search_path=public,pg_temp as $$
declare v_organization public.organizations; v_name text:=nullif(btrim(p_name),'');
  v_slug text:=lower(nullif(btrim(p_slug),'')); v_phone text:=nullif(btrim(p_public_contact_phone_e164),'');
  v_email text:=nullif(lower(btrim(p_business_email)),'');
  v_cnpj text:=nullif(regexp_replace(upper(coalesce(p_cnpj,'')),'[^0-9A-Z]','','g'),'');
begin
  if not public.is_organization_owner(p_organization_id) then raise exception using errcode='42501',message='organization owner required'; end if;
  if v_name is null or char_length(v_name)<2 or v_slug is null or v_slug !~ '^[a-z0-9]+(-[a-z0-9]+)*$' then
    raise exception using errcode='22023',message='organization name or slug is invalid'; end if;
  if v_phone is not null and v_phone !~ '^\+[1-9][0-9]{7,14}$' then raise exception using errcode='22023',message='public contact phone must be E.164'; end if;
  if v_email is not null and (char_length(v_email)>254 or v_email !~* '^[^@ ]+@[^@ ]+\.[^@ ]+$') then
    raise exception using errcode='22023',message='business email is invalid'; end if;
  if v_cnpj is not null and v_cnpj !~ '^[A-Z0-9]{12}[0-9]{2}$' then raise exception using errcode='22023',message='CNPJ inválido'; end if;
  if p_cancellation_lead_minutes is not null and p_cancellation_lead_minutes<0 then
    raise exception using errcode='22023',message='cancellation lead minutes must be non-negative'; end if;
  update public.organizations set name=v_name,slug=v_slug,public_contact_phone_e164=v_phone,
    logo_path=nullif(btrim(p_logo_path),''),
    cancellation_lead_minutes=coalesce(p_cancellation_lead_minutes,cancellation_lead_minutes),
    business_email=v_email,cnpj=v_cnpj
  where id=p_organization_id returning * into v_organization;
  if not found then raise exception using errcode='P0002',message='organization not found'; end if;
  return v_organization;
end $$;
revoke all on function public.update_organization_settings(uuid,text,text,text,text,integer,text,text) from public,anon;
grant execute on function public.update_organization_settings(uuid,text,text,text,text,integer,text,text) to authenticated;

create or replace function public.contract_variable_allowed(p_key text)
returns boolean language sql immutable set search_path=public,pg_temp as $$
  select p_key=any(array[
    'customer_name','customer_cpf','customer_birth_date','customer_phone','customer_email',
    'customer_address_street','customer_address_number','customer_address_complement','customer_address_district','customer_address_city','customer_address_state','customer_address_postal_code',
    'organization_name','organization_email','organization_whatsapp','organization_cnpj',
    'organization_address_street','organization_address_number','organization_address_complement','organization_address_district','organization_address_city','organization_address_state','organization_address_postal_code',
    'plan_name','service_name','contract_number','total_price','entry_price','installment_count','installment_price',
    'total_sessions','duration_months','session_duration','scheduling_mode','first_session_date','first_due_date','contract_date'
  ]::text[])
$$;

create or replace function public.save_contract_template(p_organization_id uuid,p_template_id uuid,p_name text,p_acceptance_mode text,p_settings jsonb,p_items jsonb)
returns uuid language plpgsql security definer set search_path=public,pg_temp as $$
declare v_template public.contract_templates; v_id uuid; v_item jsonb; v_token text; v_version integer;
begin
  if not public.is_organization_owner(p_organization_id) or not public.organization_module_enabled(p_organization_id,'contracts') then
    raise exception using errcode='42501',message='Módulo Contratos inativo ou acesso negado'; end if;
  if char_length(btrim(coalesce(p_name,''))) not between 2 and 120 or p_acceptance_mode not in ('CLICK','SELFIE','PHOTO_ID')
    or jsonb_typeof(p_settings) is distinct from 'object' or jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) not between 1 and 100 then
    raise exception using errcode='22023',message='Modelo de contrato inválido'; end if;
  for v_item in select value from jsonb_array_elements(p_items) loop
    if jsonb_typeof(v_item)<>'object' or v_item->>'kind' not in ('TITLE','NUMBER','PARTY','CLAUSE','PARAGRAPH','TEXT','DATE','SIGNATURE','IMAGE')
      or char_length(coalesce(v_item->>'text',''))>10000 or char_length(coalesce(v_item->>'label',''))>80
      or (v_item->>'kind'<>'IMAGE' and char_length(btrim(coalesce(v_item->>'text','')))=0) then
      raise exception using errcode='22023',message='Item de contrato inválido'; end if;
    if v_item->>'kind'='IMAGE' and ((v_item->>'asset_path') !~ ('^'||p_organization_id::text||'/[0-9a-f-]{36}\.(jpg|jpeg|png)$')
      or not exists(select 1 from storage.objects where bucket_id='contract-assets' and name=v_item->>'asset_path')) then
      raise exception using errcode='22023',message='Imagem de contrato inválida'; end if;
    for v_token in select captures[1] from regexp_matches(coalesce(v_item->>'text',''),'\{\{([a-z_]+)\}\}','g') as matched(captures) loop
      if not public.contract_variable_allowed(v_token) then raise exception using errcode='22023',message='Variável de contrato não permitida: '||v_token; end if;
    end loop;
  end loop;
  if char_length(public.contract_render_items(p_items,'{}'::jsonb,p_settings))<20 then
    raise exception using errcode='22023',message='Contrato deve conter pelo menos 20 caracteres'; end if;
  if p_template_id is null then
    insert into public.contract_templates(organization_id,name,created_by) values(p_organization_id,btrim(p_name),auth.uid()) returning * into v_template;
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

create or replace function public.contract_subscription_values(p_subscription_id uuid)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_sub public.customer_subscriptions; v_customer public.customers; v_plan public.subscription_plans;
  v_version public.subscription_plan_versions; v_bundle public.subscription_bundle_contracts; v_org public.organizations;
  v_service text; v_customer_address public.customer_contract_addresses; v_org_address jsonb:='{}'::jsonb;
begin
  select * into strict v_sub from public.customer_subscriptions where id=p_subscription_id;
  select * into v_customer from public.customers where id=v_sub.customer_id and organization_id=v_sub.organization_id;
  select * into v_customer_address from public.customer_contract_addresses where customer_id=v_sub.customer_id and organization_id=v_sub.organization_id;
  select * into v_plan from public.subscription_plans where id=v_sub.plan_id and organization_id=v_sub.organization_id;
  select * into v_version from public.subscription_plan_versions where id=v_sub.plan_version_id and organization_id=v_sub.organization_id;
  select * into v_bundle from public.subscription_bundle_contracts where subscription_id=v_sub.id and organization_id=v_sub.organization_id;
  select * into v_org from public.organizations where id=v_sub.organization_id;
  select address into v_org_address from public.locations where organization_id=v_sub.organization_id and active order by created_at limit 1;
  select name into v_service from public.services where id=v_version.bundle_service_id and organization_id=v_sub.organization_id;
  if v_service is null then select service_name_snapshot into v_service from public.subscription_plan_services where plan_version_id=v_version.id and organization_id=v_sub.organization_id order by position limit 1; end if;
  return jsonb_build_object(
    'customer_name',v_customer.full_name,'customer_cpf',v_customer.cpf_cnpj,'customer_birth_date',to_char(v_customer.birth_date,'DD/MM/YYYY'),
    'customer_phone',v_customer.phone_e164,'customer_email',v_customer.email,
    'customer_address_street',case when public.organization_module_enabled(v_sub.organization_id,'contracts') then nullif(v_customer_address.street,'') end,
    'customer_address_number',case when public.organization_module_enabled(v_sub.organization_id,'contracts') then nullif(v_customer_address.number,'') end,
    'customer_address_complement',case when public.organization_module_enabled(v_sub.organization_id,'contracts') then nullif(v_customer_address.complement,'') end,
    'customer_address_district',case when public.organization_module_enabled(v_sub.organization_id,'contracts') then nullif(v_customer_address.district,'') end,
    'customer_address_city',case when public.organization_module_enabled(v_sub.organization_id,'contracts') then nullif(v_customer_address.city,'') end,
    'customer_address_state',case when public.organization_module_enabled(v_sub.organization_id,'contracts') then nullif(v_customer_address.state,'') end,
    'customer_address_postal_code',case when public.organization_module_enabled(v_sub.organization_id,'contracts') then nullif(v_customer_address.postal_code,'') end,
    'organization_name',v_org.name,'organization_email',v_org.business_email,'organization_whatsapp',v_org.public_contact_phone_e164,
    'organization_cnpj',v_org.cnpj,'organization_address_street',v_org_address->>'street','organization_address_number',v_org_address->>'number',
    'organization_address_complement',v_org_address->>'complement','organization_address_district',v_org_address->>'district',
    'organization_address_city',v_org_address->>'city','organization_address_state',v_org_address->>'state','organization_address_postal_code',v_org_address->>'postal_code',
    'plan_name',v_plan.name,'service_name',v_service,'contract_number',v_sub.contract_number::text,
    'total_price','R$ '||replace(to_char(coalesce(v_bundle.total_price_cents,v_version.price_cents)/100.0,'FM999999990D00'),'.',','),
    'entry_price','R$ '||replace(to_char(coalesce(v_bundle.entry_cents,v_version.bundle_entry_cents,0)/100.0,'FM999999990D00'),'.',','),
    'installment_count',coalesce(v_bundle.installment_count,v_version.bundle_installment_count,1)::text,
    'installment_price','R$ '||replace(to_char(((coalesce(v_bundle.total_price_cents,v_version.price_cents)-coalesce(v_bundle.entry_cents,v_version.bundle_entry_cents,0))/greatest(coalesce(v_bundle.installment_count,v_version.bundle_installment_count,1),1))::numeric/100.0,'FM999999990D00'),'.',','),
    'total_sessions',coalesce(v_bundle.total_sessions,v_version.bundle_total_sessions,v_version.sessions_per_cycle)::text,
    'duration_months',v_version.duration_months::text,'session_duration',coalesce(v_bundle.session_duration_minutes,v_version.bundle_session_duration_minutes)::text,
    'scheduling_mode',case coalesce(v_bundle.scheduling_mode,v_version.bundle_scheduling_mode) when 'FIXED' then 'Fixo' when 'FREE' then 'Livre' else null end,
    'first_session_date',to_char(coalesce(v_bundle.first_session_date,v_sub.start_date),'DD/MM/YYYY'),
    'first_due_date',to_char(coalesce(v_bundle.first_installment_due_on,v_sub.first_due_date),'DD/MM/YYYY'),
    'contract_date',to_char((v_sub.created_at at time zone v_org.timezone)::date,'DD/MM/YYYY'));
end $$;

create or replace function public.complete_subscription_contract_fields(p_organization_id uuid,p_subscription_id uuid,p_values jsonb)
returns text[] language plpgsql security definer set search_path=public,pg_temp as $$
declare v_doc public.subscription_contract_documents; v_sub public.customer_subscriptions; v_key text; v_value text;
  v_values jsonb; v_address jsonb; v_rendered text;
begin
  select * into strict v_sub from public.customer_subscriptions where id=p_subscription_id and organization_id=p_organization_id for update;
  if not public.is_organization_customer(p_organization_id,v_sub.customer_id) or v_sub.contract_accepted_at is not null then
    raise exception using errcode='42501',message='Contrato não pode ser alterado'; end if;
  select * into strict v_doc from public.subscription_contract_documents where subscription_id=p_subscription_id and organization_id=p_organization_id for update;
  if jsonb_typeof(p_values) is distinct from 'object' then raise exception using errcode='22023',message='Dados inválidos'; end if;
  v_values:=v_doc.values_snapshot; v_address:='{}'::jsonb;
  for v_key,v_value in select key,value from jsonb_each_text(p_values) loop
    if v_key not in ('customer_cpf','customer_birth_date','customer_phone','customer_email',
      'customer_address_street','customer_address_number','customer_address_complement','customer_address_district',
      'customer_address_city','customer_address_state','customer_address_postal_code')
      or not v_key=any(v_doc.missing_variables) or char_length(btrim(v_value)) not between 1 and 160 then
      raise exception using errcode='22023',message='Campo contratual inválido'; end if;
    if v_key='customer_cpf' and v_value !~ '^([0-9]{11}|[0-9]{14})$' then raise exception using errcode='22023',message='CPF/CNPJ inválido'; end if;
    if v_key='customer_birth_date' and v_value !~ '^[0-3][0-9]/[0-1][0-9]/[12][0-9]{3}$' then raise exception using errcode='22023',message='Data de nascimento inválida'; end if;
    if v_key='customer_email' and v_value !~ '^[^@ ]+@[^@ ]+\.[^@ ]+$' then raise exception using errcode='22023',message='E-mail inválido'; end if;
    if v_key='customer_phone' and v_value !~ '^\+[1-9][0-9]{7,14}$' then raise exception using errcode='22023',message='Telefone inválido'; end if;
    if v_key like 'customer_address_%' then
      if not public.organization_module_enabled(p_organization_id,'contracts') then raise exception using errcode='42501',message='Módulo Contratos inativo'; end if;
      if v_key='customer_address_state' and char_length(btrim(v_value))<>2 then raise exception using errcode='22023',message='Informe a UF com duas letras'; end if;
      v_address:=jsonb_set(v_address,array[replace(v_key,'customer_address_','')],to_jsonb(btrim(v_value)),true);
    else v_values:=jsonb_set(v_values,array[v_key],to_jsonb(btrim(v_value))); end if;
  end loop;
  if v_address<>'{}'::jsonb then
    insert into public.customer_contract_addresses(organization_id,customer_id)
      values(p_organization_id,v_sub.customer_id) on conflict(organization_id,customer_id) do nothing;
    update public.customer_contract_addresses set
      street=coalesce(v_address->>'street',street),number=coalesce(v_address->>'number',number),
      complement=coalesce(v_address->>'complement',complement),district=coalesce(v_address->>'district',district),
      city=coalesce(v_address->>'city',city),state=coalesce(upper(v_address->>'state'),state),
      postal_code=coalesce(v_address->>'postal_code',postal_code),updated_at=now()
    where organization_id=p_organization_id and customer_id=v_sub.customer_id;
    v_values:=v_values||jsonb_build_object(
      'customer_address_street',coalesce(v_address->>'street',v_values->>'customer_address_street'),
      'customer_address_number',coalesce(v_address->>'number',v_values->>'customer_address_number'),
      'customer_address_complement',coalesce(v_address->>'complement',v_values->>'customer_address_complement'),
      'customer_address_district',coalesce(v_address->>'district',v_values->>'customer_address_district'),
      'customer_address_city',coalesce(v_address->>'city',v_values->>'customer_address_city'),
      'customer_address_state',coalesce(upper(v_address->>'state'),v_values->>'customer_address_state'),
      'customer_address_postal_code',coalesce(v_address->>'postal_code',v_values->>'customer_address_postal_code'));
  end if;
  v_rendered:=public.contract_render_items(v_doc.items,v_values,v_doc.settings);
  update public.subscription_contract_documents set values_snapshot=v_values,rendered_text=v_rendered,
    body_sha256=encode(extensions.digest(v_rendered,'sha256'),'hex'),
    missing_variables=public.contract_missing_variables(v_doc.items,v_values) where id=v_doc.id returning missing_variables into v_doc.missing_variables;
  update public.customer_subscriptions set contract_body_snapshot=v_rendered where id=v_sub.id;
  return v_doc.missing_variables;
end $$;

create function public.get_subscription_contract_pdf_data(p_subscription_id uuid)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare v_sub public.customer_subscriptions; v_doc public.subscription_contract_documents;
  v_plan public.subscription_plans; v_template public.contract_templates; v_version public.contract_template_versions;
  v_values jsonb; v_body text; v_org public.organizations;
begin
  select * into strict v_sub from public.customer_subscriptions where id=p_subscription_id;
  if not public.is_organization_owner(v_sub.organization_id) and not public.is_organization_customer(v_sub.organization_id,v_sub.customer_id) then
    raise exception using errcode='42501',message='contract access denied'; end if;
  select * into v_org from public.organizations where id=v_sub.organization_id;
  select * into v_doc from public.subscription_contract_documents where subscription_id=v_sub.id and organization_id=v_sub.organization_id;
  if v_doc.id is not null then
    return jsonb_build_object('organization_id',v_sub.organization_id,'organization_name',v_org.name,'logo_path',v_org.logo_path,
      'timezone',v_org.timezone,'template_name',v_doc.template_name,'body',v_doc.rendered_text,'items',v_doc.items,
      'settings',v_doc.settings,'values',v_doc.values_snapshot,'accepted_at',v_sub.contract_accepted_at);
  end if;
  select * into v_plan from public.subscription_plans where id=v_sub.plan_id and organization_id=v_sub.organization_id;
  if v_sub.contract_accepted_at is null and public.organization_module_enabled(v_sub.organization_id,'contracts') and v_plan.contract_template_id is not null then
    select * into v_template from public.contract_templates where id=v_plan.contract_template_id and organization_id=v_sub.organization_id and active;
    select * into v_version from public.contract_template_versions where id=v_template.current_version_id and organization_id=v_sub.organization_id;
    if v_version.id is not null then
      v_values:=public.contract_subscription_values(v_sub.id);
      v_body:=public.contract_render_items(v_version.items,v_values,v_version.settings);
      return jsonb_build_object('organization_id',v_sub.organization_id,'organization_name',v_org.name,'logo_path',v_org.logo_path,
        'timezone',v_org.timezone,'template_name',v_template.name,'body',v_body,'items',v_version.items,
        'settings',v_version.settings,'values',v_values,'accepted_at',v_sub.contract_accepted_at);
    end if;
  end if;
  return jsonb_build_object('organization_id',v_sub.organization_id,'organization_name',v_org.name,'logo_path',v_org.logo_path,
    'timezone',v_org.timezone,'template_name','Contrato padrão ou legado','body',coalesce(v_sub.contract_body_snapshot,''),
    'items','[]'::jsonb,'settings','{}'::jsonb,'values','{}'::jsonb,'accepted_at',v_sub.contract_accepted_at);
end $$;

revoke all on function public.get_subscription_contract_pdf_data(uuid),public.contract_variable_allowed(text) from public,anon;
grant execute on function public.get_subscription_contract_pdf_data(uuid) to authenticated;

with pending as (
  select d.id,
    public.contract_subscription_values(d.subscription_id) || coalesce(d.values_snapshot,'{}'::jsonb) as values_snapshot,
    d.items,d.settings
  from public.subscription_contract_documents d
  join public.customer_subscriptions s on s.id=d.subscription_id and s.organization_id=d.organization_id
  where s.contract_accepted_at is null
), rendered as (
  select id,values_snapshot,public.contract_render_items(items,values_snapshot,settings) as rendered_text,
    public.contract_missing_variables(items,values_snapshot) as missing_variables
  from pending
)
update public.subscription_contract_documents d set
  values_snapshot=r.values_snapshot,rendered_text=r.rendered_text,
  body_sha256=encode(extensions.digest(r.rendered_text,'sha256'),'hex'),missing_variables=r.missing_variables
from rendered r where r.id=d.id;

update public.customer_subscriptions s set contract_body_snapshot=d.rendered_text
from public.subscription_contract_documents d
where d.subscription_id=s.id and d.organization_id=s.organization_id and s.contract_accepted_at is null;

revoke all on function public.contract_subscription_values(uuid),public.complete_subscription_contract_fields(uuid,uuid,jsonb),
  public.save_contract_template(uuid,uuid,text,text,jsonb,jsonb) from public,anon;
grant execute on function public.complete_subscription_contract_fields(uuid,uuid,jsonb),
  public.save_contract_template(uuid,uuid,text,text,jsonb,jsonb) to authenticated;
