begin;

alter table public.services
  add column external_link text,
  add constraint services_external_link_valid check (
    external_link is null or (
      external_link = btrim(external_link)
      and char_length(external_link) <= 2048
      and external_link ~* '^https?://[^@/?#[:space:]]+[^[:space:]]*$'
    )
  );

alter table public.subscription_plans
  add column external_link text,
  add constraint subscription_plans_external_link_valid check (
    external_link is null or (
      external_link = btrim(external_link)
      and char_length(external_link) <= 2048
      and external_link ~* '^https?://[^@/?#[:space:]]+[^[:space:]]*$'
    )
  );

comment on column public.services.external_link is 'Optional external information link shown with this service in the customer app.';
comment on column public.subscription_plans.external_link is 'Optional external information link associated with this subscription plan.';

create or replace function public.get_public_booking_context(p_organization_slug text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with requested_slug as (select lower(btrim(p_organization_slug)) as slug)
  select jsonb_build_object(
    'organization', jsonb_build_object(
      'id', o.id, 'name', o.name, 'slug', o.slug, 'timezone', o.timezone,
      'currency', o.currency, 'deposit_bps', o.deposit_bps,
      'cancellation_lead_minutes', o.cancellation_lead_minutes,
      'accepting_bookings', public.organization_accepts_new_bookings(o.id),
      'booking_public_id', o.booking_public_id, 'logo_path', o.logo_path,
      'public_contact_phone_e164', o.public_contact_phone_e164
    ),
    'location', (select jsonb_build_object('id', l.id, 'name', l.name, 'address', l.address) from public.locations l where l.organization_id = o.id and l.active limit 1),
    'audiences', coalesce((select jsonb_agg(jsonb_build_object('audience_key', a.audience_key, 'name', a.name, 'active', a.active, 'sort_order', a.sort_order, 'is_default', a.is_default) order by a.sort_order, a.name) from public.organization_audiences a where a.organization_id = o.id and a.active), '[]'::jsonb),
    'services', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'description', s.description, 'price_cents', s.price_cents, 'duration_minutes', s.duration_minutes, 'offers', s.offers, 'external_link', s.external_link,
      'audiences', array(select selected.audience_key from unnest(s.audiences) as selected(audience_key) join public.organization_audiences a on a.organization_id = s.organization_id and a.audience_key = selected.audience_key and a.active order by a.sort_order, a.name)) order by s.sort_order, s.name)
      from public.services s where s.organization_id = o.id and s.active and s.availability = 'CLIENT' and exists (select 1 from unnest(s.audiences) selected(audience_key) join public.organization_audiences a on a.organization_id = s.organization_id and a.audience_key = selected.audience_key and a.active)), '[]'::jsonb),
    'packages', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'description', p.description, 'price_cents', p.price_cents, 'duration_minutes', p.duration_minutes,
      'audiences', array(select selected.audience_key from unnest(p.audiences) as selected(audience_key) join public.organization_audiences a on a.organization_id = p.organization_id and a.audience_key = selected.audience_key and a.active order by a.sort_order, a.name),
      'items', coalesce((select jsonb_agg(jsonb_build_object('service_id', s.id, 'name', s.name, 'quantity', pi.quantity, 'duration_minutes', s.duration_minutes) order by pi.position, s.name)
        from public.package_items pi join public.services s on s.id = pi.service_id and s.organization_id = pi.organization_id
        where pi.package_id = p.id and pi.organization_id = p.organization_id and pi.active and s.active and s.availability = 'CLIENT'
          and exists (select 1 from unnest(s.audiences) selected(audience_key) join public.organization_audiences a on a.organization_id = s.organization_id and a.audience_key = selected.audience_key and a.active)), '[]'::jsonb)) order by p.sort_order, p.name)
      from public.packages p where p.organization_id = o.id and p.active
        and exists (select 1 from unnest(p.audiences) selected(audience_key) join public.organization_audiences a on a.organization_id = p.organization_id and a.audience_key = selected.audience_key and a.active)
        and exists (select 1 from public.package_items pi join public.services s on s.id = pi.service_id and s.organization_id = pi.organization_id
          where pi.package_id = p.id and pi.organization_id = p.organization_id and pi.active and s.active and s.availability = 'CLIENT'
            and exists (select 1 from unnest(s.audiences) selected(audience_key) join public.organization_audiences a on a.organization_id = s.organization_id and a.audience_key = selected.audience_key and a.active))), '[]'::jsonb),
    'barbers', coalesce((select jsonb_agg(jsonb_build_object(
      'id', b.id, 'name', b.display_name, 'bio', b.bio, 'avatar_url', b.avatar_url,
      'service_ids', coalesce((select jsonb_agg(bs.service_id order by bs.service_id) from public.barber_services bs join public.services s on s.id = bs.service_id and s.organization_id = bs.organization_id
        where bs.organization_id = b.organization_id and bs.barber_id = b.id and bs.active and s.active and s.availability = 'CLIENT'), '[]'::jsonb),
      'package_ids', coalesce((select jsonb_agg(bp.package_id order by bp.package_id) from public.barber_packages bp where bp.organization_id = b.organization_id and bp.barber_id = b.id and bp.active), '[]'::jsonb),
      'subscription_plan_ids', coalesce((select jsonb_agg(bsp.plan_id order by bsp.plan_id) from public.barber_subscription_plans bsp where bsp.organization_id = b.organization_id and bsp.barber_id = b.id and bsp.active), '[]'::jsonb)
    ) order by b.display_name) from public.barbers b where b.organization_id = o.id and b.active), '[]'::jsonb)
  ) from public.organizations o cross join requested_slug r
  left join public.organization_slug_aliases a on a.organization_id = o.id and a.slug = r.slug
  where o.slug = r.slug or a.slug is not null;
$$;

revoke all on function public.get_public_booking_context(text) from public;
grant execute on function public.get_public_booking_context(text) to anon, authenticated;

create or replace function public.set_subscription_plan_external_link(
  p_organization_id uuid,
  p_plan_id uuid,
  p_external_link text
)
returns public.subscription_plans
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_plan public.subscription_plans;
  v_external_link text := nullif(btrim(p_external_link), '');
begin
  if auth.uid() is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  if not public.is_organization_owner(p_organization_id) then
    raise exception 'Organization owner required' using errcode = '42501';
  end if;
  if not public.organization_module_enabled(p_organization_id, 'subscription_plans') then
    raise exception 'Subscription module disabled' using errcode = '42501';
  end if;
  if v_external_link is not null and (
    char_length(v_external_link) > 2048
    or v_external_link !~* '^https?://[^@/?#[:space:]]+[^[:space:]]*$'
  ) then
    raise exception 'External link must be a valid HTTP or HTTPS URL' using errcode = '22023';
  end if;

  update public.subscription_plans
  set external_link = v_external_link,
      updated_at = now()
  where id = p_plan_id
    and organization_id = p_organization_id
  returning * into v_plan;

  if not found then
    raise exception 'Subscription plan not found' using errcode = 'P0002';
  end if;
  return v_plan;
end;
$$;

revoke all on function public.set_subscription_plan_external_link(uuid, uuid, text) from public, anon, service_role;
grant execute on function public.set_subscription_plan_external_link(uuid, uuid, text) to authenticated;

commit;
