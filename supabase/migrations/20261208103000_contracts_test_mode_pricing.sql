-- Permit test-only publication while the platform uses Stripe test mode.
alter table public.platform_contracts_price_versions
  alter column stripe_live_price_id drop not null;

alter table public.platform_contracts_price_versions
  drop constraint if exists platform_contracts_price_versions_stripe_live_price_id_check;

alter table public.platform_contracts_price_versions
  add constraint platform_contracts_price_versions_stripe_live_price_id_check
  check (stripe_live_price_id is null or left(stripe_live_price_id, 6) = 'price_');

create or replace function public.publish_platform_contracts_price(
  p_product_key text,
  p_monthly_price_cents bigint,
  p_stripe_test_price_id text,
  p_stripe_live_price_id text,
  p_contract_version text,
  p_contract_body text
)
returns uuid language plpgsql security definer set search_path=public,pg_temp as $$
declare v_id uuid;
begin
  if not public.is_platform_admin() then
    raise exception using errcode='42501',message='platform admin required';
  end if;
  if p_product_key not in ('los-barberos','le-gras','pro-stetic','music-pro','ateliepro')
     or p_monthly_price_cents <> 870
     or left(coalesce(p_stripe_test_price_id,''),6) <> 'price_'
     or (nullif(btrim(coalesce(p_stripe_live_price_id,'')),'') is not null
         and left(btrim(p_stripe_live_price_id),6) <> 'price_')
     or char_length(btrim(coalesce(p_contract_version,''))) not between 1 and 80
     or char_length(btrim(coalesce(p_contract_body,''))) < 20 then
    raise exception using errcode='22023',message='complete Contratos test price and addendum; production price is optional';
  end if;

  update public.platform_contracts_price_versions
    set retired_at=now()
    where product_key=p_product_key and retired_at is null;
  insert into public.platform_contracts_price_versions(
    product_key,monthly_price_cents,stripe_test_price_id,stripe_live_price_id,
    contract_version,contract_body,created_by
  ) values (
    p_product_key,p_monthly_price_cents,btrim(p_stripe_test_price_id),
    nullif(btrim(coalesce(p_stripe_live_price_id,'')),''),btrim(p_contract_version),
    btrim(p_contract_body),auth.uid()
  ) returning id into v_id;
  return v_id;
end $$;

create or replace function public.begin_contracts_billing_change(
  p_organization_id uuid,
  p_action text,
  p_idempotency_key text,
  p_actor_user_id uuid,
  p_livemode boolean,
  p_contract_version text default null
)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
  v_sub public.saas_subscriptions;
  v_enabled boolean;
  v_op public.contracts_billing_operations;
  v_price public.platform_contracts_price_versions;
  v_price_id uuid;
  v_product text;
  v_item text;
begin
  perform public.require_service_role();
  if not public.is_organization_owner(p_organization_id,p_actor_user_id) then
    raise exception using errcode='42501',message='manager required';
  end if;
  if p_action not in ('ENABLE','DISABLE') or char_length(coalesce(p_idempotency_key,'')) not between 8 and 200 then
    raise exception using errcode='22023',message='invalid Contratos billing request';
  end if;
  select * into strict v_sub from public.saas_subscriptions where organization_id=p_organization_id for update;
  if v_sub.stripe_subscription_id is null or v_sub.status not in ('TRIALING','ACTIVE') then
    raise exception using errcode='22023',message='active Stripe subscription required';
  end if;
  if v_sub.current_period_ends_at is null then
    raise exception using errcode='22023',message='next Stripe billing date unavailable';
  end if;
  select enabled into v_enabled from public.organization_module_entitlements
    where organization_id=p_organization_id and module_key='contracts';
  if (p_action='ENABLE' and coalesce(v_enabled,false)) or (p_action='DISABLE' and not coalesce(v_enabled,false)) then
    return jsonb_build_object('already_done',true,'enabled',coalesce(v_enabled,false));
  end if;
  select * into v_op from public.contracts_billing_operations
    where organization_id=p_organization_id and status='PENDING' for update;
  if v_op.id is not null and v_op.action <> p_action then
    raise exception using errcode='40001',message='another Contratos billing change is pending';
  end if;
  if v_op.id is null then
    if p_action='ENABLE' then
      select a.product_key into strict v_product from public.organization_product_assignments a
        where a.organization_id=p_organization_id;
      select * into strict v_price from public.platform_contracts_price_versions
        where product_key=v_product and retired_at is null;
      if p_contract_version is distinct from v_price.contract_version then
        raise exception using errcode='22023',message='current Contratos addendum acceptance required';
      end if;
    else
      select b.price_version_id,b.stripe_subscription_item_id into v_price_id,v_item
        from public.organization_contracts_billing b where b.organization_id=p_organization_id;
      if v_price_id is null then
        raise exception using errcode='P0002',message='Contratos billing record missing';
      end if;
      select * into v_price from public.platform_contracts_price_versions where id=v_price_id;
    end if;
    insert into public.contracts_billing_operations(
      organization_id,action,idempotency_key,price_version_id,actor_user_id
    ) values (
      p_organization_id,p_action,p_idempotency_key,v_price.id,p_actor_user_id
    ) returning * into v_op;
  else
    select * into v_price from public.platform_contracts_price_versions where id=v_op.price_version_id;
    select stripe_subscription_item_id into v_item from public.organization_contracts_billing
      where organization_id=p_organization_id;
  end if;
  if p_livemode and v_price.stripe_live_price_id is null then
    raise exception using errcode='22023',message='Contratos production Stripe Price ID is not configured';
  end if;
  return jsonb_build_object(
    'operation_id',v_op.id,
    'action',v_op.action,
    'idempotency_key',v_op.idempotency_key,
    'subscription_id',v_sub.stripe_subscription_id,
    'base_price_id',v_sub.stripe_price_id,
    'price_id',case when p_livemode then v_price.stripe_live_price_id else v_price.stripe_test_price_id end,
    'existing_item_id',v_item,
    'charge_starts_at',v_sub.current_period_ends_at,
    'monthly_price_cents',v_price.monthly_price_cents,
    'contract_version',v_price.contract_version
  );
end $$;

do $$
declare v_admin_id uuid; v_contract_body text := 'O módulo Contratos custa R$ 8,70 por mês, cobrado na assinatura do sistema a partir do próximo ciclo, sem cobrança proporcional. A desativação interrompe a cobrança futura e preserva os contratos já aceitos.';
begin
  select user_id into v_admin_id from public.platform_admins order by created_at limit 1;
  if v_admin_id is null then
    raise exception 'Não há administrador da plataforma para registrar a configuração do módulo Contratos.';
  end if;

  insert into public.platform_contracts_price_versions(
    product_key,monthly_price_cents,stripe_test_price_id,stripe_live_price_id,
    contract_version,contract_body,created_by
  )
  select product_key,870,'price_1UkMhE0StL37D8g9HXI1lCnk',null,'v1',v_contract_body,v_admin_id
  from unnest(array['los-barberos','le-gras','pro-stetic','music-pro','ateliepro']::text[]) as products(product_key)
  where not exists (
    select 1 from public.platform_contracts_price_versions current_price
    where current_price.product_key=products.product_key and current_price.retired_at is null
  );
end $$;
