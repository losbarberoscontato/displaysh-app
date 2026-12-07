"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { ExternalLink, Pencil, Save, Trash2, X } from "lucide-react";
import { PageHeader } from "@/components/ui";
import type { loadCatalogData } from "./server";
import type { AwaitedReturn } from "./utility-types";
import type { PackageRecord, ServiceOfferRecord, ServiceRecord } from "./types";
import { centsFromInput, formatCents } from "./format";
import { ActionMessage, EmptyState, Field, Panel, StatusChip } from "./shared";
import { assertResult, connectedClient, runMutation } from "./mutation-utils";
import styles from "./connected-manager.module.css";
import { CATALOG_AUDIENCES, audienceLabel, type CatalogAudience, hasAudience } from "@/lib/catalog-audiences";
import type { ProductKey } from "@/lib/product-context";
import { showManagerError } from "@/components/manager-error-dialog";
import { normalizeExternalLink } from "@/lib/external-links";

type CatalogAudienceRecord = AwaitedReturn<typeof loadCatalogData>["organizationAudiences"][number];
type Props = Omit<AwaitedReturn<typeof loadCatalogData>, "organizationAudiences"> & {
  organizationAudiences?: CatalogAudienceRecord[];
  productKey?: ProductKey;
};
type CatalogTab = "SERVICES" | "PACKAGES";
type ServiceAvailabilityFilter = "ALL" | NonNullable<ServiceRecord["availability"]>;

function serviceCopy(text: string, isMusicPro: boolean) {
  if (!isMusicPro) return text;
  return text.replaceAll("Serviços", "Cursos").replaceAll("serviços", "cursos").replaceAll("Serviço", "Curso").replaceAll("serviço", "curso");
}

function centsInput(cents: number) {
  return (cents / 100).toFixed(2).replace(".", ",");
}

function CommercialToggle({ name, label, defaultChecked, checked, disabled = false, onChange, help }: { name: string; label: string; defaultChecked?: boolean; checked?: boolean; disabled?: boolean; onChange?: (checked: boolean) => void; help: string }) {
  const controlProps = checked === undefined ? { defaultChecked } : { checked };
  return <label className={`${styles.commercialToggle}${disabled ? ` ${styles.commercialToggleDisabled}` : ""}`}>
    <span><strong>{label}</strong><small>{help}</small></span>
    <input name={name} type="checkbox" {...controlProps} disabled={disabled} onChange={(event) => onChange?.(event.target.checked)} />
  </label>;
}

export function CatalogManager(props: Props) {
  const { organizationId, services, packages: allPackages, packageItems, productKey = "los-barberos" } = props;
  const isMusicPro = productKey === "music-pro";
  const router = useRouter();
  const [message, setMessage] = useState("");
  const [tab, setTab] = useState<CatalogTab>("SERVICES");
  const [serviceForm, setServiceForm] = useState<ServiceRecord | "new" | null>(null);
  const [serviceFormTab, setServiceFormTab] = useState<"SERVICE" | "INFO">("SERVICE");
  const [serviceExternalLink, setServiceExternalLink] = useState("");
  const [serviceExternalLinkEditing, setServiceExternalLinkEditing] = useState(false);
  const [serviceAvailability, setServiceAvailability] = useState<NonNullable<ServiceRecord["availability"]>>("CLIENT");
  const [serviceHasOffers, setServiceHasOffers] = useState(false);
  const [servicePrice, setServicePrice] = useState("");
  const [serviceDuration, setServiceDuration] = useState("30");
  const [serviceDescription, setServiceDescription] = useState("");
  const [serviceOffers, setServiceOffers] = useState<Array<{ id: string; name: string; price: string; duration: string; description: string }>>([]);
  const [packageForm, setPackageForm] = useState<PackageRecord | "new" | null>(null);
  const [selectedServices, setSelectedServices] = useState<string[]>([]);
  const [packageAcceptsSubscription, setPackageAcceptsSubscription] = useState(false);
  const [packageAcceptsOnlinePayment, setPackageAcceptsOnlinePayment] = useState(false);
  const [packagePrice, setPackagePrice] = useState("");
  const [packageDuration, setPackageDuration] = useState("");
  const [packagePriceOverridden, setPackagePriceOverridden] = useState(false);
  const [packageDurationOverridden, setPackageDurationOverridden] = useState(false);
  const [pendingPackageInactivation, setPendingPackageInactivation] = useState<PackageRecord | null>(null);
  const [pendingPackageReactivation, setPendingPackageReactivation] = useState<PackageRecord | null>(null);
  const [pendingServiceInactivation, setPendingServiceInactivation] = useState<ServiceRecord | null>(null);
  const [pendingServiceReactivation, setPendingServiceReactivation] = useState<ServiceRecord | null>(null);
  const [serviceFilter, setServiceFilter] = useState<"ACTIVE" | "INACTIVE">("ACTIVE");
  const [serviceAvailabilityFilter, setServiceAvailabilityFilter] = useState<ServiceAvailabilityFilter>("ALL");
  const [packageFilter, setPackageFilter] = useState<"ACTIVE" | "INACTIVE">("ACTIVE");
  const organizationAudiences = props.organizationAudiences ?? CATALOG_AUDIENCES.map((audience_key, index) => ({
    organization_id: organizationId,
    audience_key,
    name: audienceLabel(audience_key),
    active: true,
    sort_order: (index + 1) * 10,
    is_default: true,
    created_at: "",
  }));
  const activeAudiences = organizationAudiences.filter((audience) => audience.active);
  const activeAudienceKeys = new Set(activeAudiences.map((audience) => audience.audience_key));
  const serviceById = new Map(services.map((service) => [service.id, service]));
  const visibleServices = services.filter((item) => {
    const availability = item.availability ?? "CLIENT";
    return (serviceFilter === "ACTIVE" ? item.active : !item.active)
      && (serviceAvailabilityFilter === "ALL" || availability === serviceAvailabilityFilter);
  });
  const packages = allPackages.filter((item) => packageFilter === "ACTIVE" ? item.active : !item.active);
  const selectedPackageServices = selectedServices.map((id) => serviceById.get(id)).filter((item): item is ServiceRecord => Boolean(item));
  const subscriptionEligible = selectedPackageServices.length > 0 && selectedPackageServices.every((service) => service.accepts_subscription ?? false);
  const onlinePaymentEligible = selectedPackageServices.length > 0 && selectedPackageServices.every((service) => service.accepts_online_payment ?? false);
  const selectedServicesPriceCents = selectedPackageServices.reduce((total, service) => total + service.price_cents, 0);
  let packagePriceCents: number | null = null;
  try { packagePriceCents = packagePrice ? centsFromInput(packagePrice) : null; } catch { packagePriceCents = null; }
  const packagePriceDifferenceCents = packagePriceCents === null ? null : packagePriceCents - selectedServicesPriceCents;

  function audiencesFromForm(data: FormData): CatalogAudience[] {
    return data.getAll("audience").filter((value): value is CatalogAudience => typeof value === "string" && activeAudienceKeys.has(value));
  }

  function openPackageForm(item: PackageRecord | "new") {
    setPackageForm(item);
    const serviceIds = item === "new" ? [] : packageItems.filter((link) => link.package_id === item.id && link.active).map((link) => link.service_id);
    const packageServices = serviceIds.map((id) => serviceById.get(id)).filter((service): service is ServiceRecord => Boolean(service));
    const calculatedPriceCents = packageServices.reduce((total, service) => total + service.price_cents, 0);
    const calculatedDurationMinutes = packageServices.reduce((total, service) => total + service.duration_minutes, 0);
    setSelectedServices(serviceIds);
    setPackageAcceptsSubscription(item === "new" ? false : item.accepts_subscription ?? false);
    setPackageAcceptsOnlinePayment(item === "new" ? false : item.accepts_online_payment ?? false);
    setPackagePrice(item === "new" ? "" : centsInput(item.price_cents));
    setPackageDuration(item === "new" ? "" : String(item.duration_minutes ?? calculatedDurationMinutes));
    setPackagePriceOverridden(item !== "new" && item.price_cents !== calculatedPriceCents);
    setPackageDurationOverridden(item !== "new" && (item.duration_minutes ?? calculatedDurationMinutes) !== calculatedDurationMinutes);
  }

  function openServiceForm(item: ServiceRecord | "new") {
    setServiceForm(item);
    setServiceFormTab("SERVICE");
    setServiceExternalLink(item === "new" ? "" : item.external_link ?? "");
    setServiceExternalLinkEditing(item === "new");
    setServiceAvailability(item === "new" ? "CLIENT" : item.availability ?? "CLIENT");
    const price = item === "new" ? "" : centsInput(item.price_cents);
    const duration = item === "new" ? "30" : String(item.duration_minutes);
    const description = item === "new" ? "" : item.description ?? "";
    const offers = item === "new" ? [] : item.offers ?? [];
    setServiceHasOffers(offers.length > 1);
    setServicePrice(price);
    setServiceDuration(duration);
    setServiceDescription(description);
    setServiceOffers(offers.length > 1
      ? offers.map((offer, index) => ({ id: offer.id, name: offer.name?.trim() || `Oferta ${index + 1}`, price: centsInput(offer.price_cents), duration: String(offer.duration_minutes), description: offer.description ?? "" }))
      : [{ id: "offer-1", name: "Oferta 1", price, duration, description }]);
  }

  function removeServiceOffer(offerId: string) {
    if (serviceOffers.length <= 1) return;
    const remainingOffers = serviceOffers.filter((offer) => offer.id !== offerId);
    setServiceOffers(remainingOffers);
    if (remainingOffers.length === 1) {
      const [singleOffer] = remainingOffers;
      setServiceHasOffers(false);
      setServicePrice(singleOffer.price);
      setServiceDuration(singleOffer.duration);
      setServiceDescription(singleOffer.description);
    }
  }

  function togglePackageService(serviceId: string, checked: boolean) {
    const next = checked ? [...selectedServices, serviceId] : selectedServices.filter((id) => id !== serviceId);
    const nextServices = next.map((id) => serviceById.get(id)).filter((item): item is ServiceRecord => Boolean(item));
    if (!nextServices.every((service) => service.accepts_subscription ?? false)) setPackageAcceptsSubscription(false);
    if (!nextServices.every((service) => service.accepts_online_payment ?? false)) setPackageAcceptsOnlinePayment(false);
    if (!packagePriceOverridden) setPackagePrice(centsInput(nextServices.reduce((total, service) => total + service.price_cents, 0)));
    if (!packageDurationOverridden) setPackageDuration(String(nextServices.reduce((total, service) => total + service.duration_minutes, 0)));
    setSelectedServices(next);
  }

  async function saveService(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const editing = serviceForm === "new" || serviceForm === null ? null : serviceForm;
    const isInternal = serviceAvailability === "INTERNAL";
    const name = String(data.get("name") ?? "").trim();
    if (name.length < 2 || name.length > 120) { showManagerError("Informe um nome entre 2 e 120 caracteres."); setServiceFormTab("SERVICE"); return; }
    let externalLink: string | null;
    try { externalLink = normalizeExternalLink(serviceExternalLink); }
    catch (cause) { showManagerError(cause instanceof Error ? cause.message : "Confira o link externo."); setServiceFormTab("INFO"); return; }
    const normalizedOffers: ServiceOfferRecord[] = [];
    if (serviceHasOffers) {
      if (serviceOffers.length < 2) { showManagerError("Adicione pelo menos duas ofertas para ativar esta opção."); setServiceFormTab("SERVICE"); return; }
      try {
        for (const [index, offer] of serviceOffers.entries()) {
          const name = offer.name.trim();
          if (!name) throw new Error(`Informe o nome da Oferta ${index + 1}.`);
          const duration = Number(offer.duration);
          if (!Number.isInteger(duration) || duration < 5 || duration > 720) throw new Error("Informe uma duração entre 5 e 720 minutos para cada oferta.");
          normalizedOffers.push({ id: `offer-${index + 1}`, name, price_cents: centsFromInput(offer.price), duration_minutes: duration, description: offer.description.trim() || null });
        }
      } catch (cause) { showManagerError(cause instanceof Error ? cause.message : "Confira os dados das ofertas."); setServiceFormTab("SERVICE"); return; }
    }
    let priceCents: number;
    try { priceCents = serviceHasOffers ? normalizedOffers[0].price_cents : centsFromInput(servicePrice); }
    catch { showManagerError("Informe um preço válido."); setServiceFormTab("SERVICE"); return; }
    const durationMinutes = serviceHasOffers ? normalizedOffers[0].duration_minutes : Number(serviceDuration);
    if (!serviceHasOffers && (!Number.isInteger(durationMinutes) || durationMinutes < 5 || durationMinutes > 720)) { showManagerError("Informe uma duração entre 5 e 720 minutos."); setServiceFormTab("SERVICE"); return; }
    const description = serviceHasOffers ? normalizedOffers[0].description : serviceDescription.trim() || null;
    const payload = { organization_id: organizationId, name, description, external_link: externalLink, price_cents: priceCents, duration_minutes: durationMinutes, offers: serviceHasOffers ? normalizedOffers : [], audiences: isInternal ? [] : audiencesFromForm(data), accepts_subscription: isInternal ? false : data.get("accepts_subscription") === "on", accepts_online_payment: isInternal ? false : data.get("accepts_online_payment") === "on", availability: serviceAvailability };
    if (!hasAudience(payload.audiences) && !isInternal) { showManagerError("Selecione pelo menos um público."); setServiceFormTab("SERVICE"); return; }
    const saved = await runMutation(setMessage, async () => {
      const client = connectedClient();
      await assertResult(editing ? await client.from("services").update(payload).eq("id", editing.id).eq("organization_id", organizationId) : await client.from("services").insert(payload));
    }, serviceCopy(editing ? "Serviço atualizado." : "Serviço criado.", isMusicPro));
    if (saved) { setServiceForm(null); setServiceHasOffers(false); setServiceOffers([]); router.refresh(); }
  }

  async function saveServiceExternalLink() {
    if (!serviceForm || serviceForm === "new") return;
    let externalLink: string | null;
    try { externalLink = normalizeExternalLink(serviceExternalLink); }
    catch (cause) { showManagerError(cause instanceof Error ? cause.message : "Confira o link externo."); return; }
    const saved = await runMutation(setMessage, async () => {
      const result = await connectedClient().from("services")
        .update({ external_link: externalLink })
        .eq("id", serviceForm.id)
        .eq("organization_id", organizationId)
        .select("id")
        .maybeSingle();
      await assertResult(result);
      if (!result.data) throw new Error("O serviço não foi encontrado neste estabelecimento.");
    }, "Link externo salvo.");
    if (saved) {
      setServiceForm({ ...serviceForm, external_link: externalLink });
      setServiceExternalLinkEditing(false);
      router.refresh();
    }
  }

  async function savePackage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedServices.length) { showManagerError(serviceCopy("Selecione pelo menos um serviço para o pacote.", isMusicPro)); return; }
    if (packageAcceptsSubscription && !subscriptionEligible) { showManagerError(serviceCopy("Ative Aceita assinatura em todos os serviços do pacote antes de ativá-la no pacote.", isMusicPro)); return; }
    if (packageAcceptsOnlinePayment && !onlinePaymentEligible) { showManagerError(serviceCopy("Ative Aceita pagamento online em todos os serviços do pacote antes de ativá-la no pacote.", isMusicPro)); return; }
    const data = new FormData(event.currentTarget);
    const editing = packageForm === "new" ? null : packageForm;
    const audiences = audiencesFromForm(data);
    if (!hasAudience(audiences)) { showManagerError("Selecione pelo menos um público."); return; }
    const durationMinutes = Number(packageDuration);
    if (!Number.isInteger(durationMinutes) || durationMinutes < 5 || durationMinutes > 14400) { showManagerError("Informe uma duração entre 5 e 14.400 minutos."); return; }
    const saved = await runMutation(setMessage, async () => {
      await assertResult(await connectedClient().rpc("save_package_with_items_v3", { p_organization_id: organizationId, p_package_id: editing?.id ?? null, p_name: String(data.get("name") ?? "").trim(), p_description: String(data.get("description") ?? "").trim(), p_price_cents: centsFromInput(packagePrice), p_duration_minutes: durationMinutes, p_active: editing?.active ?? true, p_sort_order: editing?.sort_order ?? 0, p_audiences: audiences, p_items: selectedServices.map((serviceId) => ({ service_id: serviceId, quantity: 1 })), p_accepts_subscription: packageAcceptsSubscription, p_accepts_online_payment: packageAcceptsOnlinePayment }));
    }, editing ? "Pacote atualizado." : "Pacote criado.");
    if (saved) { setPackageForm(null); setSelectedServices([]); router.refresh(); }
  }

  async function toggle(table: "services" | "packages", item: ServiceRecord | PackageRecord) {
    if (table === "services" && item.active) { setPendingServiceInactivation(item as ServiceRecord); return; }
    if (table === "services") { setPendingServiceReactivation(item as ServiceRecord); return; }
    if (table === "packages" && item.active) { setPendingPackageInactivation(item); return; }
    if (table === "packages") setPendingPackageReactivation(item);
  }

  async function confirmPackageActive(item: PackageRecord, active: boolean) {
    const saved = await runMutation(setMessage, async () => { await assertResult(await connectedClient().rpc("set_package_active", { p_organization_id: organizationId, p_package_id: item.id, p_active: active })); }, active ? "Pacote reativado." : "Pacote inativado.");
    if (saved) router.refresh();
  }

  async function confirmServiceActive(item: ServiceRecord, active: boolean) {
    const saved = await runMutation(setMessage, async () => { await assertResult(await connectedClient().rpc("set_service_active", { p_organization_id: organizationId, p_service_id: item.id, p_active: active })); }, serviceCopy(active ? "Serviço reativado." : "Serviço inativado.", isMusicPro));
    if (saved) router.refresh();
  }

  return <div className={styles.stack}>
    <PageHeader title={isMusicPro ? "Cursos" : "Serviços"} description={serviceCopy("Cadastre serviços e combinações para sua agenda.", isMusicPro)} />
    <ActionMessage message={message} />
    <nav className={styles.catalogTabs} aria-label="Cadastro do catálogo"><button type="button" className={tab === "SERVICES" ? styles.tabActive : styles.tab} onClick={() => setTab("SERVICES")}>{isMusicPro ? "Cursos" : "Serviços"}</button><button type="button" className={tab === "PACKAGES" ? styles.tabActive : styles.tab} onClick={() => setTab("PACKAGES")}>Combos</button></nav>

    {tab === "SERVICES" && <Panel title={isMusicPro ? "Cursos" : "Serviços"} titleAdornment={<span className={styles.catalogFilters}><select className={styles.packageFilterSelect} aria-label={serviceCopy("Filtro de serviços", isMusicPro)} value={serviceFilter} onChange={(event) => setServiceFilter(event.target.value as "ACTIVE" | "INACTIVE")}><option value="ACTIVE">Ativos</option><option value="INACTIVE">Inativos</option></select><select className={styles.packageFilterSelect} aria-label="Filtro de disponibilidade" value={serviceAvailabilityFilter} onChange={(event) => setServiceAvailabilityFilter(event.target.value as ServiceAvailabilityFilter)}><option value="ALL">Todas disponibilidades</option><option value="CLIENT">Cliente</option><option value="HIDDEN">Gestão</option><option value="INTERNAL">Interno</option></select></span>} description={`${visibleServices.length} ${serviceFilter === "ACTIVE" ? "ativos" : "inativos"}`} action={<button className={styles.button} type="button" onClick={() => openServiceForm("new")}>{isMusicPro ? "Adicionar curso" : "Adicionar serviço"}</button>}>
      {visibleServices.length === 0 ? <EmptyState title={serviceCopy(serviceFilter === "ACTIVE" ? "Sem serviços ativos" : "Sem serviços inativos", isMusicPro)}>{serviceCopy(serviceFilter === "ACTIVE" ? "Cadastre ou reative um serviço." : "Nenhum serviço inativo no momento.", isMusicPro)}</EmptyState> : <div className={styles.list}>{visibleServices.map((service) => <article className={`${styles.row} ${styles.catalogServiceRow}`} key={service.id}><span className={styles.rowTitle}><strong>{service.name}</strong><small>{service.description ?? "Sem descrição"}</small><small>{service.audiences.map((audience) => audienceLabel(audience, organizationAudiences)).join(" · ") || "Sem público"}</small></span><strong>{formatCents(service.price_cents)}</strong><span>{service.duration_minutes} min</span><span className={styles.serviceStatus}><StatusChip active={service.active} /><small className={styles.serviceAvailabilityBadge}>{service.availability === "INTERNAL" ? "Interno" : service.availability === "HIDDEN" ? "Oculto" : "Cliente"}</small></span><span className={styles.rowActions}><button className={`${styles.button} ${styles.buttonSoft} ${styles.buttonSmall}`} type="button" onClick={() => openServiceForm(service)}>Editar</button><button className={`${styles.button} ${styles.buttonSmall} ${service.active ? styles.buttonDanger : styles.buttonSoft}`} type="button" onClick={() => toggle("services", service)}>{service.active ? "Inativar" : "Reativar"}</button></span></article>)}</div>}
    </Panel>}

    {serviceForm && <div className={styles.modalLayer} role="presentation">
      <button className={styles.modalBackdrop} type="button" aria-label={serviceCopy("Fechar cadastro de serviço", isMusicPro)} onClick={() => setServiceForm(null)} />
      <form className={`${styles.modal} ${styles.serviceModal}`} role="dialog" aria-modal="true" aria-label={serviceForm === "new" ? serviceCopy("Adicionar serviço", isMusicPro) : serviceCopy("Editar serviço", isMusicPro)} onSubmit={saveService} noValidate key={serviceForm === "new" ? "new" : serviceForm.id}>
        <header className={styles.modalHeader}><div><small>{isMusicPro ? "Cadastro de Cursos" : "Cadastro de serviços"}</small><h2>{serviceForm === "new" ? serviceCopy("Adicionar serviço", isMusicPro) : serviceCopy("Editar serviço", isMusicPro)}</h2></div><button className={styles.modalClose} type="button" aria-label="Fechar" onClick={() => setServiceForm(null)}><X size={19} /></button></header>
        <div className={styles.modalTabs} role="tablist" aria-label="Informações do serviço">
          <button type="button" role="tab" aria-selected={serviceFormTab === "SERVICE"} className={serviceFormTab === "SERVICE" ? styles.modalTabActive : undefined} onClick={() => setServiceFormTab("SERVICE")}>{serviceCopy("Serviço", isMusicPro)}</button>
          <button type="button" role="tab" aria-selected={serviceFormTab === "INFO"} className={serviceFormTab === "INFO" ? styles.modalTabActive : undefined} onClick={() => setServiceFormTab("INFO")}>+ Informações</button>
        </div>
        <div className={styles.form}>
          <section className={styles.modalFormPanel} hidden={serviceFormTab !== "SERVICE"}>
          <div className={`${styles.serviceNameOfferRow} ${styles.formWide}`}>
            <Field label="Nome"><input name="name" required minLength={2} defaultValue={serviceForm === "new" ? "" : serviceForm.name} /></Field>
            <div className={styles.serviceOfferToggleField}>
              <span>Ofertas</span>
              <label className={styles.offerToggle}><input type="checkbox" checked={serviceHasOffers} onChange={(event) => {
                const enabled = event.target.checked;
                if (enabled) setServiceOffers((current) => current.length ? [{ ...current[0], price: servicePrice, duration: serviceDuration, description: serviceDescription }, ...current.slice(1)] : [{ id: "offer-1", name: "Oferta 1", price: servicePrice, duration: serviceDuration, description: serviceDescription }]);
                else if (serviceOffers[0]) { setServicePrice(serviceOffers[0].price); setServiceDuration(serviceOffers[0].duration); setServiceDescription(serviceOffers[0].description); }
                setServiceHasOffers(enabled);
              }} /><span>Este produto possui mais de uma oferta</span></label>
            </div>
          </div>
          {serviceHasOffers ? <section className={`${styles.serviceOffers} ${styles.formWide}`} aria-label="Ofertas">
            <div className={styles.serviceOffersHeader}><h3>Ofertas</h3><span>O app do cliente exibirá as opções abaixo.</span></div>
            <div className={styles.serviceOfferTable}>
              <div className={styles.serviceOfferHead} aria-hidden="true"><span>Oferta</span><span>Preço (R$)</span><span>Duração (min)</span><span>Descrição</span></div>
              {serviceOffers.map((offer, index) => <div className={styles.serviceOfferRow} key={offer.id}>
                <input aria-label={`Nome da Oferta ${index + 1}`} required maxLength={80} value={offer.name} onChange={(event) => { const name = event.target.value; setServiceOffers((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, name } : item)); }} />
                <input aria-label={`Oferta ${index + 1} — Preço (R$)`} required inputMode="decimal" value={offer.price} onChange={(event) => { const price = event.target.value; setServiceOffers((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, price } : item)); if (index === 0) setServicePrice(price); }} />
                <input aria-label={`Oferta ${index + 1} — Duração (minutos)`} required type="number" min={5} max={720} step={5} value={offer.duration} onChange={(event) => { const duration = event.target.value; setServiceOffers((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, duration } : item)); if (index === 0) setServiceDuration(duration); }} />
                <input aria-label={`Oferta ${index + 1} — Descrição`} value={offer.description} onChange={(event) => { const description = event.target.value; setServiceOffers((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, description } : item)); if (index === 0) setServiceDescription(description); }} />
                {serviceOffers.length > 1 && <button type="button" className={styles.offerRemoveButton} aria-label={`Remover Oferta ${index + 1}`} title={`Remover Oferta ${index + 1}`} onClick={() => removeServiceOffer(offer.id)}><Trash2 size={16} aria-hidden="true" /></button>}
              </div>)}
            </div>
            <button type="button" className={`${styles.button} ${styles.buttonSoft}`} onClick={() => setServiceOffers((current) => [...current, { id: crypto.randomUUID(), name: `Oferta ${current.length + 1}`, price: "", duration: "30", description: "" }])}>Adicionar nova oferta</button>
          </section> : <>
            <Field label="Descrição" wide><input value={serviceDescription} onChange={(event) => setServiceDescription(event.target.value)} /></Field>
            <div className={`${styles.serviceDetailsRow} ${styles.formWide}`}>
              <Field label="Duração (minutos)"><input required type="number" min={5} max={720} step={5} value={serviceDuration} onChange={(event) => setServiceDuration(event.target.value)} /></Field>
              <div className={styles.servicePriceField}>
                <label htmlFor="service-price">Preço (R$)</label>
                <input id="service-price" inputMode="decimal" value={servicePrice} onChange={(event) => setServicePrice(event.target.value)} required />
                {isMusicPro && <small>O preço refere-se ao valor de uma aula avulsa.</small>}
              </div>
            </div>
          </>}
          <Field label={isMusicPro ? "Disponibilidade no app do estudante" : "Disponibilidade no app do Cliente"} wide><select aria-label={isMusicPro ? "Disponibilidade no app do estudante" : "Disponibilidade no app do Cliente"} value={serviceAvailability} onChange={(event) => setServiceAvailability(event.target.value as NonNullable<ServiceRecord["availability"]>)}><option value="CLIENT">Sim — {isMusicPro ? "estudante" : "cliente"} pode escolher</option><option value="HIDDEN">Não — somente gestão</option><option value="INTERNAL">Interno — apenas comissão</option></select></Field>
          <div className={styles.formWide}><span className={styles.muted}>Público</span><div className={styles.inlineMeta}>{activeAudiences.map((audience) => <label className={styles.check} key={audience.audience_key}><input type="checkbox" name="audience" value={audience.audience_key} disabled={serviceAvailability === "INTERNAL"} defaultChecked={serviceForm !== "new" && serviceForm.audiences.includes(audience.audience_key)} />{audienceLabel(audience.audience_key, activeAudiences)}</label>)}</div></div>
          <div className={`${styles.commercialToggles} ${styles.formWide}`}><CommercialToggle name="accepts_subscription" label="Aceita assinatura" defaultChecked={serviceForm !== "new" && (serviceForm.accepts_subscription ?? false)} disabled={serviceAvailability === "INTERNAL"} help={serviceCopy(serviceAvailability === "INTERNAL" ? "Serviço interno não permite assinatura." : "Permite assinatura futura deste serviço.", isMusicPro)} /><CommercialToggle name="accepts_online_payment" label="Aceita pagamento online" defaultChecked={serviceForm !== "new" && (serviceForm.accepts_online_payment ?? false)} disabled={serviceAvailability === "INTERNAL"} help={serviceAvailability === "INTERNAL" ? "Serviço interno não permite pagamento online." : "Permite configurar sinal ou pagamento integral futuro."} /></div>
          </section>
          <section className={`${styles.formWide} ${styles.externalLinkPanel}`} hidden={serviceFormTab !== "INFO"}>
            <div className={styles.externalLinkField}>
              <Field label="Link Externo"><input type="url" inputMode="url" value={serviceExternalLink} onChange={(event) => setServiceExternalLink(event.target.value)} readOnly={!serviceExternalLinkEditing} placeholder="https://..." /></Field>
              <div className={styles.externalLinkActions}>
                <button type="button" className={styles.iconButton} aria-label="Editar link externo" title="Editar link externo" onClick={() => setServiceExternalLinkEditing(true)}><Pencil size={17} aria-hidden="true" /></button>
                <button type={serviceForm === "new" ? "submit" : "button"} className={styles.iconButton} aria-label="Salvar link externo" title="Salvar link externo" disabled={serviceForm !== "new" && !serviceExternalLinkEditing} onClick={serviceForm === "new" ? undefined : () => void saveServiceExternalLink()}><Save size={17} aria-hidden="true" /></button>
              </div>
            </div>
            <small className={styles.externalLinkHelp}><ExternalLink size={14} aria-hidden="true" /> O link aparece para clientes junto ao serviço publicado no app.</small>
          </section>
        </div>
        <footer className={styles.toolbarGroup}><button className={`${styles.button} ${styles.buttonSoft}`} type="button" onClick={() => setServiceForm(null)}>Cancelar</button><button className={styles.button} type="submit">{serviceCopy(serviceForm === "new" ? "Cadastrar serviço" : "Salvar serviço", isMusicPro)}</button></footer>
      </form>
    </div>}

    {tab === "PACKAGES" && <Panel title="Pacotes" titleAdornment={<select className={styles.packageFilterSelect} aria-label="Filtro de pacotes" value={packageFilter} onChange={(event) => setPackageFilter(event.target.value as "ACTIVE" | "INACTIVE")}><option value="ACTIVE">Ativos</option><option value="INACTIVE">Inativos</option></select>} description="Uso em uma única visita" action={<button className={styles.button} type="button" disabled={!services.some((item) => item.active && item.availability !== "INTERNAL")} onClick={() => openPackageForm("new")}>Adicionar pacote</button>}>
      {packages.length === 0 ? <EmptyState title="Sem pacotes">{serviceCopy("Crie combinações depois de cadastrar serviços.", isMusicPro)}</EmptyState> : <div className={styles.list}>{packages.map((item) => <article className={styles.row} key={item.id}><span className={styles.rowTitle}><strong>{item.name}</strong><small>{packageItems.filter((link) => link.package_id === item.id && link.active).map((link) => serviceById.get(link.service_id)?.name).filter(Boolean).join(" + ") || "Sem itens"}</small><small>{item.audiences.map((audience) => audienceLabel(audience, organizationAudiences)).join(" · ") || "Sem público"}</small></span><strong>{formatCents(item.price_cents)}</strong><span>{packageItems.filter((link) => link.package_id === item.id && link.active).length} itens</span><StatusChip active={item.active} /><span className={styles.rowActions}><button className={`${styles.button} ${styles.buttonSoft} ${styles.buttonSmall}`} type="button" onClick={() => openPackageForm(item)}>Editar</button><button className={`${styles.button} ${styles.buttonSmall} ${item.active ? styles.buttonDanger : styles.buttonSoft}`} type="button" onClick={() => toggle("packages", item)}>{item.active ? "Inativar" : "Reativar"}</button></span></article>)}</div>}
    </Panel>}


    {packageForm && <div className={styles.modalLayer} role="presentation"><button className={styles.modalBackdrop} type="button" aria-label="Fechar cadastro de pacote" onClick={() => setPackageForm(null)} /><form className={`${styles.modal} ${styles.modalWide}`} role="dialog" aria-modal="true" aria-label={packageForm === "new" ? "Adicionar pacote" : "Editar pacote"} onSubmit={savePackage} key={packageForm === "new" ? "new" : packageForm.id}><header className={styles.modalHeader}><div><small>Cadastro de pacotes</small><h2>{packageForm === "new" ? "Adicionar pacote" : "Editar pacote"}</h2></div><button className={styles.modalClose} type="button" aria-label="Fechar" onClick={() => setPackageForm(null)}><X size={19} /></button></header><div className={styles.form}><Field label="Nome"><input name="name" required minLength={2} defaultValue={packageForm === "new" ? "" : packageForm.name} /></Field><Field label="Preço do pacote (R$)"><><input name="price" required inputMode="decimal" value={packagePrice} onChange={(event) => { setPackagePrice(event.target.value); setPackagePriceOverridden(true); }} />{packagePriceDifferenceCents !== null && selectedServicesPriceCents > 0 && packagePriceDifferenceCents !== 0 && <small className={styles.packageDifference}>Diferença para soma dos {serviceCopy("serviços", isMusicPro)}: {formatCents(Math.abs(packagePriceDifferenceCents))} ({((Math.abs(packagePriceDifferenceCents) / selectedServicesPriceCents) * 100).toFixed(2).replace(".", ",")}%) {packagePriceDifferenceCents < 0 ? "menor" : "maior"}.</small>}</></Field><Field label="Duração (minutos)"><input name="duration" required type="number" min={5} max={14400} step={5} value={packageDuration} onChange={(event) => { setPackageDuration(event.target.value); setPackageDurationOverridden(true); }} /></Field><Field label="Descrição" wide><input name="description" defaultValue={packageForm === "new" ? "" : packageForm.description ?? ""} /></Field><div className={styles.formWide}><span className={styles.muted}>Público</span><div className={styles.inlineMeta}>{activeAudiences.map((audience) => <label className={styles.check} key={audience.audience_key}><input type="checkbox" name="audience" value={audience.audience_key} defaultChecked={packageForm !== "new" && packageForm.audiences.includes(audience.audience_key)} />{audienceLabel(audience.audience_key, activeAudiences)}</label>)}</div></div><div className={styles.formWide}><span className={styles.muted}>{serviceCopy("Serviços incluídos", isMusicPro)}</span><div className={styles.inlineMeta}>{services.filter((item) => item.active).map((service) => <label className={styles.check} key={service.id}><input type="checkbox" checked={selectedServices.includes(service.id)} onChange={(event) => togglePackageService(service.id, event.target.checked)} />{service.name}</label>)}</div></div><div className={`${styles.commercialToggles} ${styles.formWide}`}><CommercialToggle name="package_accepts_subscription" label="Aceita assinatura" checked={packageAcceptsSubscription} disabled={!subscriptionEligible} onChange={setPackageAcceptsSubscription} help={serviceCopy(subscriptionEligible ? "Todos os serviços selecionados aceitam assinatura." : "Ative Aceita assinatura em todos os serviços incluídos primeiro.", isMusicPro)} /><CommercialToggle name="package_accepts_online_payment" label="Aceita pagamento online" checked={packageAcceptsOnlinePayment} disabled={!onlinePaymentEligible} onChange={setPackageAcceptsOnlinePayment} help={subscriptionEligible ? "Todos os serviços selecionados aceitam pagamento online." : "Todos os cursos selecionados aceitam pagamento online."} /></div></div><footer className={styles.toolbarGroup}><button className={`${styles.button} ${styles.buttonSoft}`} type="button" onClick={() => setPackageForm(null)}>Cancelar</button><button className={styles.button} type="submit">{packageForm === "new" ? "Cadastrar pacote" : "Salvar pacote"}</button></footer></form></div>}

    {pendingServiceInactivation && <div className={styles.modalLayer} role="presentation"><button type="button" className={styles.modalBackdrop} aria-label="Fechar confirmação" onClick={() => setPendingServiceInactivation(null)} /><section className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="inactivate-service-title"><h2 id="inactivate-service-title">{serviceCopy("Deseja inativar este serviço?", isMusicPro)}</h2><p>{pendingServiceInactivation.name} não aparecerá para novos agendamentos.</p><div className={styles.toolbarGroup}><button type="button" className={`${styles.button} ${styles.buttonSoft}`} onClick={() => setPendingServiceInactivation(null)}>Cancelar</button><button type="button" className={`${styles.button} ${styles.buttonDanger}`} onClick={() => { const item = pendingServiceInactivation; setPendingServiceInactivation(null); void confirmServiceActive(item, false); }}>{serviceCopy("Inativar serviço", isMusicPro)}</button></div></section></div>}
    {pendingServiceReactivation && <div className={styles.modalLayer} role="presentation"><button type="button" className={styles.modalBackdrop} aria-label="Fechar confirmação" onClick={() => setPendingServiceReactivation(null)} /><section className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="reactivate-service-title"><h2 id="reactivate-service-title">{serviceCopy("Deseja reativar o serviço?", isMusicPro)}</h2><p>{serviceCopy("Esta ação fará este serviço aparecer novamente para seus clientes.", isMusicPro)}</p><div className={styles.toolbarGroup}><button type="button" className={`${styles.button} ${styles.buttonSoft}`} onClick={() => setPendingServiceReactivation(null)}>Cancelar</button><button type="button" className={styles.button} onClick={() => { const item = pendingServiceReactivation; setPendingServiceReactivation(null); void confirmServiceActive(item, true); }}>{serviceCopy("Reativar serviço", isMusicPro)}</button></div></section></div>}
    {pendingPackageInactivation && <div className={styles.modalLayer} role="presentation"><button type="button" className={styles.modalBackdrop} aria-label="Fechar confirmação" onClick={() => setPendingPackageInactivation(null)} /><section className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="inactivate-package-title"><h2 id="inactivate-package-title">Deseja inativar este pacote?</h2><p>{pendingPackageInactivation.name} não aparecerá para novos agendamentos.</p><div className={styles.toolbarGroup}><button type="button" className={`${styles.button} ${styles.buttonSoft}`} onClick={() => setPendingPackageInactivation(null)}>Cancelar</button><button type="button" className={`${styles.button} ${styles.buttonDanger}`} onClick={() => { const item = pendingPackageInactivation; setPendingPackageInactivation(null); void confirmPackageActive(item, false); }}>Inativar pacote</button></div></section></div>}
    {pendingPackageReactivation && <div className={styles.modalLayer} role="presentation"><button type="button" className={styles.modalBackdrop} aria-label="Fechar confirmação" onClick={() => setPendingPackageReactivation(null)} /><section className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="reactivate-package-title"><h2 id="reactivate-package-title">Deseja reativar o pacote?</h2><p>Esta ação fará este pacote aparecer novamente para seus clientes.</p><div className={styles.toolbarGroup}><button type="button" className={`${styles.button} ${styles.buttonSoft}`} onClick={() => setPendingPackageReactivation(null)}>Cancelar</button><button type="button" className={styles.button} onClick={() => { const item = pendingPackageReactivation; setPendingPackageReactivation(null); void confirmPackageActive(item, true); }}>Reativar pacote</button></div></section></div>}
  </div>;
}
