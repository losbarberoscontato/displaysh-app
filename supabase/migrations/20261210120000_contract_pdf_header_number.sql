create or replace function public.get_subscription_contract_pdf_data(p_subscription_id uuid)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
  v_sub public.customer_subscriptions;
  v_doc public.subscription_contract_documents;
  v_plan public.subscription_plans;
  v_template public.contract_templates;
  v_version public.contract_template_versions;
  v_values jsonb;
  v_body text;
  v_org public.organizations;
begin
  select * into strict v_sub
  from public.customer_subscriptions
  where id=p_subscription_id;

  if not public.is_organization_owner(v_sub.organization_id)
    and not public.is_organization_customer(v_sub.organization_id,v_sub.customer_id) then
    raise exception using errcode='42501',message='contract access denied';
  end if;

  select * into v_org from public.organizations where id=v_sub.organization_id;
  select * into v_doc
  from public.subscription_contract_documents
  where subscription_id=v_sub.id and organization_id=v_sub.organization_id;

  if v_doc.id is not null then
    return jsonb_build_object(
      'organization_id',v_sub.organization_id,
      'organization_name',v_org.name,
      'logo_path',v_org.logo_path,
      'timezone',v_org.timezone,
      'contract_number',v_sub.contract_number,
      'template_name',v_doc.template_name,
      'body',v_doc.rendered_text,
      'items',v_doc.items,
      'settings',v_doc.settings,
      'values',v_doc.values_snapshot,
      'accepted_at',v_sub.contract_accepted_at
    );
  end if;

  select * into v_plan
  from public.subscription_plans
  where id=v_sub.plan_id and organization_id=v_sub.organization_id;

  if v_sub.contract_accepted_at is null
    and public.organization_module_enabled(v_sub.organization_id,'contracts')
    and v_plan.contract_template_id is not null then
    select * into v_template
    from public.contract_templates
    where id=v_plan.contract_template_id and organization_id=v_sub.organization_id and active;
    select * into v_version
    from public.contract_template_versions
    where id=v_template.current_version_id and organization_id=v_sub.organization_id;

    if v_version.id is not null then
      v_values:=public.contract_subscription_values(v_sub.id);
      v_body:=public.contract_render_items(v_version.items,v_values,v_version.settings);
      return jsonb_build_object(
        'organization_id',v_sub.organization_id,
        'organization_name',v_org.name,
        'logo_path',v_org.logo_path,
        'timezone',v_org.timezone,
        'contract_number',v_sub.contract_number,
        'template_name',v_template.name,
        'body',v_body,
        'items',v_version.items,
        'settings',v_version.settings,
        'values',v_values,
        'accepted_at',v_sub.contract_accepted_at
      );
    end if;
  end if;

  return jsonb_build_object(
    'organization_id',v_sub.organization_id,
    'organization_name',v_org.name,
    'logo_path',v_org.logo_path,
    'timezone',v_org.timezone,
    'contract_number',v_sub.contract_number,
    'template_name','Contrato padrão ou legado',
    'body',coalesce(v_sub.contract_body_snapshot,''),
    'items','[]'::jsonb,
    'settings','{}'::jsonb,
    'values','{}'::jsonb,
    'accepted_at',v_sub.contract_accepted_at
  );
end $$;

revoke all on function public.get_subscription_contract_pdf_data(uuid) from public,anon;
grant execute on function public.get_subscription_contract_pdf_data(uuid) to authenticated;
