-- Use the subscription contract number instead of the installment UUID for entry receivables.
create or replace function public.create_subscription_bundle_installment_receivable()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_sub public.customer_subscriptions%rowtype;
  v_chart_account_id uuid;
  v_entry_id uuid;
  v_item_count integer;
  v_description text;
begin
  if new.status not in ('OPEN', 'OVERDUE') or new.financial_entry_id is not null then
    return new;
  end if;

  select * into v_sub
    from public.customer_subscriptions
   where id = new.subscription_id and organization_id = new.organization_id;
  if not found or v_sub.status not in ('ACTIVE', 'PENDING_PAYMENT')
     or (v_sub.contract_accepted_at is null and v_sub.manager_activated_provisionally_at is null) then
    return new;
  end if;

  select account.id into v_chart_account_id
    from public.chart_of_accounts account
   where account.organization_id = new.organization_id
     and account.kind = 'REVENUE' and account.active
   order by account.created_at, account.id limit 1;
  if v_chart_account_id is null then
    raise exception using errcode = '22023',
      message = 'active revenue chart account is required to create a subscription receivable';
  end if;

  if new.kind = 'ENTRY' then
    v_description := format('Assinatura contratada - Entrada - Contrato n° %s', v_sub.contract_number);
  else
    select coalesce(contract.installment_count,
      (select count(*)::integer from public.subscription_bundle_installments installment
        where installment.organization_id = new.organization_id
          and installment.subscription_id = new.subscription_id and installment.kind <> 'ENTRY'))
      into v_item_count
      from public.subscription_bundle_contracts contract
     where contract.organization_id = new.organization_id
       and contract.subscription_id = new.subscription_id;
    v_description := format('Assinatura contratada - Parcelas %s/%s - Contrato n° %s',
      new.installment_number, v_item_count, v_sub.contract_number);
  end if;

  insert into public.financial_entries(
    organization_id, kind, source, description, issue_date, competence_date,
    due_date, total_cents, currency, chart_account_id, counterparty_kind,
    customer_id, subscription_bundle_installment_id
  ) values (
    new.organization_id, 'REVENUE', 'SUBSCRIPTION', v_description,
    least(current_date, new.due_on), least(current_date, new.due_on), new.due_on,
    new.amount_cents, 'BRL', v_chart_account_id, 'CUSTOMER', v_sub.customer_id, new.id
  ) on conflict (organization_id, subscription_bundle_installment_id)
      where source = 'SUBSCRIPTION' and subscription_bundle_installment_id is not null and canceled_at is null
    do nothing
    returning id into v_entry_id;

  if v_entry_id is null then
    select entry.id into v_entry_id
      from public.financial_entries entry
     where entry.organization_id = new.organization_id
       and entry.subscription_bundle_installment_id = new.id
       and entry.source = 'SUBSCRIPTION' and entry.canceled_at is null
     order by entry.created_at desc limit 1;
  end if;
  if v_entry_id is not null then
    update public.financial_entries
       set description = v_description
     where id = v_entry_id and organization_id = new.organization_id
       and description is distinct from v_description;
    update public.subscription_bundle_installments
       set financial_entry_id = v_entry_id
     where id = new.id and organization_id = new.organization_id
       and financial_entry_id is distinct from v_entry_id;
  end if;
  return new;
end;
$$;

revoke all on function public.create_subscription_bundle_installment_receivable()
  from public, anon, authenticated, service_role;

-- Correct active receivables that were already created with the installment UUID.
update public.financial_entries entry
   set description = format('Assinatura contratada - Entrada - Contrato n° %s', subscription.contract_number)
  from public.subscription_bundle_installments installment
  join public.customer_subscriptions subscription
    on subscription.id = installment.subscription_id
   and subscription.organization_id = installment.organization_id
 where entry.organization_id = installment.organization_id
   and entry.subscription_bundle_installment_id = installment.id
   and entry.source = 'SUBSCRIPTION'
   and entry.canceled_at is null
   and installment.kind = 'ENTRY'
   and entry.description like 'Entrada do plano de assinatura · %';
