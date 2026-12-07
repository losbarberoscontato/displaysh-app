"use client";

import { useEffect, useState, type FormEvent, useRef } from "react";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { X } from "lucide-react";
import { PageHeader } from "@/components/ui";
import { normalizePhoneE164 } from "@/lib/phone";
import type { ProductKey } from "@/lib/product-routes";
import { getProductVocabulary } from "@/lib/product-vocabulary";
import type { loadTeamData } from "./server";
import type { AwaitedReturn } from "./utility-types";
import type { BarberRecord } from "./types";
import { centsFromInput, formatRange, initials, localDateTimeToIso, timeIntervalsOverlap, weekDays } from "./format";
import { ActionMessage, EmptyState, Field, Panel, StatusChip } from "./shared";
import { assertResult, connectedClient, runMutation } from "./mutation-utils";
import styles from "./connected-manager.module.css";
import { showManagerError } from "@/components/manager-error-dialog";

type TeamData = AwaitedReturn<typeof loadTeamData>;
type Props = Omit<TeamData, "financialAccounts" | "barberAccountPermissions" | "managerUserId" | "environments" | "projectsModuleEnabled"> & Partial<Pick<TeamData, "financialAccounts" | "barberAccountPermissions" | "projectsModuleEnabled">> & { managerUserId?: string; environments?: TeamData["environments"]; productKey?: ProductKey };

function scheduleMinutes(time: string): number {
  const [hours, minutes] = time.split(":").map(Number);
  return hours * 60 + minutes;
}

function formatScheduleMinutes(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}
type ProfessionalFilter = "ACTIVE" | "INACTIVE";
type OperationForm = "SCHEDULE" | "EXCEPTION" | null;
type CommissionPaymentFrequency = "PER_SERVICE" | "WEEKLY" | "BIWEEKLY" | "MONTHLY";
type CommissionMode = "PERCENT" | "FIXED";
type ServiceDraft = { enabled: boolean; mode: CommissionMode; value: string };
type CommissionTab = "SERVICES" | "PACKAGES" | "SUBSCRIPTION_PLANS";

function centsInput(cents: number) {
  // Inputs do tipo number aceitam ponto como separador decimal, mesmo na
  // interface pt-BR. A conversão para centavos continua tratando vírgula.
  return (cents / 100).toFixed(2);
}

async function profileImage320(file: File) {
  if (!/^image\/(png|jpeg|webp)$/u.test(file.type) || file.size > 2 * 1024 * 1024) {
    throw new Error("Foto deve ser PNG, JPEG ou WebP de até 2 MB.");
  }
  const sourceUrl = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new window.Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error("Não foi possível ler esta foto."));
      element.src = sourceUrl;
    });
    const cropSize = Math.min(image.naturalWidth, image.naturalHeight);
    if (!cropSize) throw new Error("Não foi possível ler esta foto.");
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 320;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Não foi possível preparar esta foto.");
    context.drawImage(image, (image.naturalWidth - cropSize) / 2, (image.naturalHeight - cropSize) / 2, cropSize, cropSize, 0, 0, 320, 320);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", 0.9));
    if (!blob) throw new Error("Não foi possível preparar esta foto.");
    return new File([blob], "perfil.webp", { type: "image/webp" });
  } finally {
    URL.revokeObjectURL(sourceUrl);
  }
}

export function TeamManager(props: Props) {
  const router = useRouter();
  const vocabulary = getProductVocabulary(props.productKey);
  const isAteliePro = props.productKey === "ateliepro";
  const professionalNoun = isAteliePro ? "costureira" : "profissional";
  const professionalPlural = isAteliePro ? "costureiras" : "profissionais";
  const professionalArticle = isAteliePro ? "da" : "do";
  const newProfessionalLabel = isAteliePro ? "Nova costureira" : "Novo profissional";
  const [message, setMessage] = useState("");
  const [barberForm, setBarberForm] = useState<BarberRecord | "new" | null>(props.barbers.length ? null : "new");
  const [professionalFilter, setProfessionalFilter] = useState<ProfessionalFilter>("ACTIVE");
  const [query, setQuery] = useState("");
  const [scheduleBarber, setScheduleBarber] = useState(props.barbers.find((item) => item.active)?.id ?? "");
  const [scheduleServiceIds, setScheduleServiceIds] = useState<string[]>([]);
  const [activeOperationForm, setActiveOperationForm] = useState<OperationForm>(null);
  const [operationOpen, setOperationOpen] = useState(false);
  const [scheduleOccupancyOpen, setScheduleOccupancyOpen] = useState(false);
  const [scheduleOccupancyWeekday, setScheduleOccupancyWeekday] = useState(() =>
    props.workIntervals.find((interval) => interval.active
      && props.barbers.some((barber) => barber.id === interval.barber_id && barber.active))?.weekday ?? 0,
  );
  const [parallelScheduleSaving, setParallelScheduleSaving] = useState(false);
  const [servicesOpen, setServicesOpen] = useState(false);
  const [commissionTab, setCommissionTab] = useState<CommissionTab>("SERVICES");
  const [serviceDrafts, setServiceDrafts] = useState<Record<string, ServiceDraft>>({});
  const [packageDrafts, setPackageDrafts] = useState<Record<string, ServiceDraft>>({});
  const [subscriptionPlanDrafts, setSubscriptionPlanDrafts] = useState<Record<string, ServiceDraft>>({});
  const [defaultCommissionDraft, setDefaultCommissionDraft] = useState<ServiceDraft>({ enabled: true, mode: "PERCENT", value: "" });
  const [commissionPaymentFrequency, setCommissionPaymentFrequency] = useState<CommissionPaymentFrequency>("PER_SERVICE");
  const [commissionPaymentWeekday, setCommissionPaymentWeekday] = useState("1");
  const [commissionPaymentFirstDay, setCommissionPaymentFirstDay] = useState("");
  const [commissionPaymentSecondDay, setCommissionPaymentSecondDay] = useState("");
  const [scheduleWeekday, setScheduleWeekday] = useState("0");
  const [scheduleStartsAt, setScheduleStartsAt] = useState("09:00");
  const [scheduleEndsAt, setScheduleEndsAt] = useState("18:00");
  const [exceptionKind, setExceptionKind] = useState("UNAVAILABLE");
  const photoInputRef = useRef<HTMLInputElement>(null);
  const [selectedPhotoPreview, setSelectedPhotoPreview] = useState<string | null>(null);
  useEffect(() => {
    if (!selectedPhotoPreview) return;
    return () => URL.revokeObjectURL(selectedPhotoPreview);
  }, [selectedPhotoPreview]);
  const activeLocation = props.locations.find((location) => location.active);
  const selectedBarber = props.barbers.find((barber) => barber.id === scheduleBarber);
  const filteredBarbers = props.barbers.filter((barber) => barber.active === (professionalFilter === "ACTIVE") && `${barber.display_name} ${barber.whatsapp_e164 ?? ""} ${barber.bio ?? ""}`.toLowerCase().includes(query.toLowerCase()));

  function openBarberForm(form: BarberRecord | "new") {
    setMessage("");
    setSelectedPhotoPreview(null);
    setBarberForm(form);
  }

  function closeBarberForm() {
    setSelectedPhotoPreview(null);
    setBarberForm(null);
  }

  async function saveBarber(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const editing = barberForm === "new" || barberForm === null ? null : barberForm;
    const editingManager = Boolean(editing?.is_manager || editing?.auth_user_id === props.managerUserId);
    const rawWhatsapp = String(data.get("whatsapp_e164") ?? "").trim();
    const whatsappE164 = normalizePhoneE164(rawWhatsapp);
    const submittedPhoto = data.get("avatar");
    const photo = submittedPhoto instanceof File && submittedPhoto.size > 0 ? submittedPhoto : null;
    let preparedPhoto: File | null = null;
    try {
      preparedPhoto = photo ? await profileImage320(photo) : null;
    } catch (error) {
      showManagerError(error instanceof Error ? error.message : "Não foi possível preparar esta foto.");
      return;
    }
    const payload = {
      organization_id: props.organizationId,
      location_id: String(data.get("location_id") || activeLocation?.id || ""),
      display_name: String(data.get("display_name") ?? "").trim(),
      professional_function_id: String(data.get("professional_function_id") ?? "") || null,
      bio: String(data.get("bio") ?? "").trim() || null,
      whatsapp_e164: whatsappE164,
      login_email: editingManager
        ? editing?.login_email ?? null
        : String(data.get("login_email") ?? "").trim().toLowerCase() || null,
      app_access_enabled: data.get("app_access_enabled") === "on",
      agenda_access_scope: String(data.get("agenda_access_scope") ?? "OWN"),
      cash_access_enabled: data.get("cash_access_enabled") === "on",
      projects_access_enabled: props.projectsModuleEnabled && data.get("projects_access_enabled") === "on",
    };
    const saved = await runMutation(setMessage, async () => {
      if (!payload.location_id) throw new Error("Cadastre uma unidade ativa antes da equipe.");
      if (rawWhatsapp && !whatsappE164) throw new Error("Informe um WhatsApp válido para o profissional.");
      const client = connectedClient();
      let barberId = editing?.id;
      if (editing) {
        const result = await client.from("barbers").update(payload).eq("id", editing.id).eq("organization_id", props.organizationId).select("id,agenda_access_scope").maybeSingle();
        await assertResult(result);
        if (!result.data) throw new Error("Não foi possível confirmar a atualização do profissional.");
        if (result.data.agenda_access_scope !== payload.agenda_access_scope) throw new Error("O nível de acesso à agenda não foi salvo. Tente novamente.");
      } else {
        const result = await client.from("barbers").insert(payload).select("id").single();
        await assertResult(result);
        barberId = result.data?.id;
      }
      if (!barberId) throw new Error("Não foi possível identificar o profissional salvo.");
      const financialAccountIds = data.getAll("financial_account_ids").map(String).filter(Boolean);
      await assertResult(await client.rpc("set_barber_financial_accounts", {
        p_barber_id: barberId,
        p_financial_account_ids: financialAccountIds,
      }));
      if (preparedPhoto) {
        const path = `${props.organizationId}/${barberId}/${crypto.randomUUID()}.webp`;
        await assertResult(await client.storage.from("barber-avatars").upload(path, preparedPhoto, { contentType: "image/webp", cacheControl: "31536000" }));
        const avatarUrl = client.storage.from("barber-avatars").getPublicUrl(path).data.publicUrl;
        await assertResult(await client.from("barbers").update({ avatar_url: avatarUrl }).eq("id", barberId).eq("organization_id", props.organizationId));
      }
    }, editing ? "Profissional atualizado." : "Profissional cadastrado.");
    if (saved) { closeBarberForm(); router.refresh(); }
  }

  async function toggleBarber(barber: BarberRecord) {
    const saved = await runMutation(setMessage, async () => {
      await assertResult(await connectedClient().from("barbers").update({ active: !barber.active }).eq("id", barber.id).eq("organization_id", props.organizationId));
    }, barber.active ? "Profissional inativado." : "Profissional reativado.");
    if (saved) router.refresh();
  }

  function selectBarber(barberId: string) {
    const barber = props.barbers.find((item) => item.id === barberId);
    setScheduleBarber(barberId);
    setCommissionPaymentFrequency(barber?.commission_payment_frequency ?? "PER_SERVICE");
    setCommissionPaymentWeekday(String(barber?.commission_payment_weekday ?? 1));
    setCommissionPaymentFirstDay(barber?.commission_payment_first_day == null ? "" : String(barber.commission_payment_first_day));
    setCommissionPaymentSecondDay(barber?.commission_payment_second_day == null ? "" : String(barber.commission_payment_second_day));
  }

  function openScale(barberId: string) {
    selectBarber(barberId);
    setActiveOperationForm(null);
    setScheduleServiceIds([]);
    setScheduleOccupancyOpen(false);
    setOperationOpen(true);
    setServicesOpen(false);
  }

  function closeScale() {
    setScheduleOccupancyOpen(false);
    setOperationOpen(false);
  }

  function openServices(barberId: string) {
    selectBarber(barberId);
    setMessage("");
    const nextDrafts: Record<string, ServiceDraft> = {};
    for (const service of props.services) {
      const link = props.barberServices.find((item) => item.barber_id === barberId && item.service_id === service.id);
      const rule = props.commissionRules.find((item) => item.active && item.barber_id === barberId && item.service_id === service.id);
      nextDrafts[service.id] = {
        enabled: Boolean(link?.active),
        mode: rule?.mode ?? "PERCENT",
        value: rule?.mode === "FIXED" ? centsInput(rule.fixed_cents ?? 0) : rule?.mode === "PERCENT" ? ((rule.percentage_bps ?? 0) / 100).toString() : "",
      };
    }
    const defaultRule = props.commissionRules.find((item) => item.active && item.barber_id === barberId && item.service_id === null && item.package_id == null && item.subscription_plan_id == null);
    setDefaultCommissionDraft({
      enabled: Boolean(defaultRule),
      mode: defaultRule?.mode ?? "PERCENT",
      value: defaultRule?.mode === "FIXED" ? centsInput(defaultRule.fixed_cents ?? 0) : defaultRule?.mode === "PERCENT" ? ((defaultRule.percentage_bps ?? 0) / 100).toString() : "",
    });
    setServiceDrafts(nextDrafts);
    const nextPackageDrafts: Record<string, ServiceDraft> = {};
    for (const item of props.packages) {
      const assignment = props.barberPackages.find((row) => row.barber_id === barberId && row.package_id === item.id);
      const rule = props.commissionRules.find((row) => row.active && row.barber_id === barberId && row.package_id === item.id);
      nextPackageDrafts[item.id] = {
        enabled: Boolean(assignment?.active),
        mode: rule?.mode ?? "PERCENT",
        value: rule?.mode === "FIXED" ? centsInput(rule.fixed_cents ?? 0) : rule?.mode === "PERCENT" ? ((rule.percentage_bps ?? 0) / 100).toString() : "",
      };
    }
    setPackageDrafts(nextPackageDrafts);
    const nextPlanDrafts: Record<string, ServiceDraft> = {};
    for (const item of props.subscriptionPlans) {
      const assignment = props.barberSubscriptionPlans.find((row) => row.barber_id === barberId && row.plan_id === item.id);
      const rule = props.commissionRules.find((row) => row.active && row.barber_id === barberId && row.subscription_plan_id === item.id);
      nextPlanDrafts[item.id] = {
        enabled: Boolean(assignment?.active),
        mode: rule?.mode ?? "PERCENT",
        value: rule?.mode === "FIXED" ? centsInput(rule.fixed_cents ?? 0) : rule?.mode === "PERCENT" ? ((rule.percentage_bps ?? 0) / 100).toString() : "",
      };
    }
    setSubscriptionPlanDrafts(nextPlanDrafts);
    setCommissionTab("SERVICES");
    setServicesOpen(true);
    setScheduleOccupancyOpen(false);
    setOperationOpen(false);
    setActiveOperationForm(null);
  }

  function updateServiceDraft(serviceId: string, patch: Partial<ServiceDraft>) {
    setServiceDrafts((current) => ({ ...current, [serviceId]: { ...(current[serviceId] ?? { enabled: false, mode: "PERCENT", value: "" }), ...patch } }));
  }

  function updatePackageDraft(id: string, patch: Partial<ServiceDraft>) {
    setPackageDrafts((current) => ({ ...current, [id]: { ...(current[id] ?? { enabled: false, mode: "PERCENT", value: "" }), ...patch } }));
  }

  function updatePlanDraft(id: string, patch: Partial<ServiceDraft>) {
    setSubscriptionPlanDrafts((current) => ({ ...current, [id]: { ...(current[id] ?? { enabled: false, mode: "PERCENT", value: "" }), ...patch } }));
  }

  function renderCatalogCommissionRows(
    items: Array<{ id: string; name: string }>,
    drafts: Record<string, ServiceDraft>,
    update: (id: string, patch: Partial<ServiceDraft>) => void,
    enabledLabel: string,
    emptyLabel: string,
  ) {
    return <section className={styles.serviceCommissionPanel}>
      <h3>{enabledLabel}</h3>
      <p className={styles.muted}>Defina quais itens este profissional atende e sua comissão.</p>
      {items.length === 0 ? <p className={styles.serviceCommissionEmpty}>{emptyLabel}</p> : <>
        <div className={styles.serviceCommissionHeader}><span>{enabledLabel}</span><span>Modelo</span><span>Valor</span></div>
        <div className={styles.serviceCommissionGroups}>{items.map((item) => {
          const draft = drafts[item.id] ?? { enabled: false, mode: "PERCENT" as const, value: "" };
          return <div className={styles.serviceCommissionRow} key={item.id}>
            <label className={styles.check}><input type="checkbox" checked={draft.enabled} onChange={(event) => update(item.id, { enabled: event.target.checked })} />{item.name}</label>
            <select aria-label={`Modelo de comissão de ${item.name}`} value={draft.mode} onChange={(event) => update(item.id, { mode: event.target.value as CommissionMode })} disabled={!draft.enabled}>
              <option value="PERCENT">Percentual (%)</option><option value="FIXED">Fixo (R$)</option>
            </select>
            <input aria-label={`Valor da comissão de ${item.name}`} type="number" min="0" step="0.01" value={draft.value} onChange={(event) => update(item.id, { value: event.target.value })} disabled={!draft.enabled} />
          </div>;
        })}</div>
      </>}
    </section>;
  }

  async function saveServiceSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const saved = await runMutation(setMessage, async () => {
      if (!scheduleBarber) throw new Error("Selecione um profissional.");
      const weekday = Number(commissionPaymentWeekday);
      const firstPaymentDay = Number(commissionPaymentFirstDay);
      const secondPaymentDay = Number(commissionPaymentSecondDay);
      if (commissionPaymentFrequency === "WEEKLY" && (!Number.isInteger(weekday) || weekday < 1 || weekday > 7)) throw new Error("Selecione o dia semanal de pagamento da comissão.");
      if ((commissionPaymentFrequency === "BIWEEKLY" || commissionPaymentFrequency === "MONTHLY") && (!Number.isInteger(firstPaymentDay) || firstPaymentDay < 1 || firstPaymentDay > 31)) throw new Error("Informe um dia válido para o pagamento da comissão.");
      if (commissionPaymentFrequency === "BIWEEKLY" && (!Number.isInteger(secondPaymentDay) || secondPaymentDay < 1 || secondPaymentDay > 31 || secondPaymentDay === firstPaymentDay)) throw new Error("Informe dois dias diferentes para o pagamento quinzenal.");
      const client = connectedClient();
      const packageConfigs = props.packages.map((item) => {
        const draft = packageDrafts[item.id] ?? { enabled: false, mode: "PERCENT" as const, value: "" };
        const value = draft.value.trim() ? (draft.mode === "FIXED" ? centsFromInput(draft.value) : Number(draft.value.replace(",", "."))) : null;
        if (value !== null && (!Number.isFinite(value) || value < 0 || (draft.mode === "PERCENT" && value > 100))) throw new Error(`Informe uma comissão válida para o pacote ${item.name}.`);
        return { id: item.id, enabled: draft.enabled, mode: draft.mode, value_present: value !== null, percentage_bps: draft.mode === "PERCENT" && value !== null ? Math.round(value * 100) : null, percentage_value: draft.mode === "PERCENT" && value !== null ? value : null, fixed_cents: draft.mode === "FIXED" && value !== null ? value : null };
      });
      const planConfigs = props.subscriptionPlans.map((item) => {
        const draft = subscriptionPlanDrafts[item.id] ?? { enabled: false, mode: "PERCENT" as const, value: "" };
        const value = draft.value.trim() ? (draft.mode === "FIXED" ? centsFromInput(draft.value) : Number(draft.value.replace(",", "."))) : null;
        if (value !== null && (!Number.isFinite(value) || value < 0 || (draft.mode === "PERCENT" && value > 100))) throw new Error(`Informe uma comissão válida para o plano ${item.name}.`);
        return { id: item.id, enabled: draft.enabled, mode: draft.mode, value_present: value !== null, percentage_bps: draft.mode === "PERCENT" && value !== null ? Math.round(value * 100) : null, percentage_value: draft.mode === "PERCENT" && value !== null ? value : null, fixed_cents: draft.mode === "FIXED" && value !== null ? value : null };
      });
      for (const service of props.services) {
        const draft = serviceDrafts[service.id] ?? { enabled: false, mode: "PERCENT" as const, value: "" };
        await assertResult(await client.from("barber_services").upsert({ organization_id: props.organizationId, barber_id: scheduleBarber, service_id: service.id, active: draft.enabled }, { onConflict: "barber_id,service_id" }));
        if (!draft.enabled) continue;
        const currentRule = props.commissionRules.find((rule) => rule.active && rule.barber_id === scheduleBarber && rule.service_id === service.id);
        // O vínculo do serviço pode ser salvo sem comissão; nesse caso, a regra
        // vigente permanece inalterada até que um valor seja informado.
        if (!draft.value.trim()) continue;
        const numericValue = draft.mode === "FIXED" ? centsFromInput(draft.value) : Number(draft.value.replace(",", "."));
        if (!Number.isFinite(numericValue) || numericValue < 0) throw new Error(`Informe um valor válido para a comissão de ${service.name}.`);
        await assertResult(await client.rpc("replace_commission_rule", {
          p_organization_id: props.organizationId,
          p_barber_id: scheduleBarber,
          p_service_id: service.id,
          p_mode: draft.mode,
          p_percentage_bps: draft.mode === "PERCENT" ? Math.round(numericValue * 100) : null,
          p_fixed_cents: draft.mode === "FIXED" ? numericValue : null,
          p_effective_at: new Date().toISOString(),
          p_current_rule_id: currentRule?.id ?? null,
        }));
      }
      await assertResult(await client.rpc("save_barber_catalog_commissions", {
        p_organization_id: props.organizationId,
        p_barber_id: scheduleBarber,
        p_packages: packageConfigs,
        p_subscription_plans: planConfigs,
      }));
      if (defaultCommissionDraft.enabled && defaultCommissionDraft.value.trim()) {
        const numericValue = defaultCommissionDraft.mode === "FIXED" ? centsFromInput(defaultCommissionDraft.value) : Number(defaultCommissionDraft.value.replace(",", "."));
        if (!Number.isFinite(numericValue) || numericValue < 0) throw new Error("Informe um valor válido para a comissão padrão.");
        const currentDefaultRule = props.commissionRules.find((rule) => rule.active && rule.barber_id === scheduleBarber && rule.service_id === null && rule.package_id == null && rule.subscription_plan_id == null);
        await assertResult(await client.rpc("replace_commission_rule", {
          p_organization_id: props.organizationId,
          p_barber_id: scheduleBarber,
          p_service_id: null,
          p_mode: defaultCommissionDraft.mode,
          p_percentage_bps: defaultCommissionDraft.mode === "PERCENT" ? Math.round(numericValue * 100) : null,
          p_fixed_cents: defaultCommissionDraft.mode === "FIXED" ? numericValue : null,
          p_effective_at: new Date().toISOString(),
          p_current_rule_id: currentDefaultRule?.id ?? null,
        }));
      }
      await assertResult(await client.from("barbers").update({
        commission_payment_frequency: commissionPaymentFrequency,
        commission_payment_weekday: commissionPaymentFrequency === "WEEKLY" ? weekday : null,
        commission_payment_first_day: commissionPaymentFrequency === "BIWEEKLY" || commissionPaymentFrequency === "MONTHLY" ? firstPaymentDay : null,
        commission_payment_second_day: commissionPaymentFrequency === "BIWEEKLY" ? secondPaymentDay : null,
      }).eq("id", scheduleBarber).eq("organization_id", props.organizationId));
    }, "Serviços e pagamento atualizados.");
    if (saved) { setServicesOpen(false); router.refresh(); }
  }

  async function addInterval(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    let changeMessage = "";
    const saved = await runMutation(setMessage, async () => {
      if (!scheduleBarber) throw new Error("Selecione um profissional.");
      const environmentId = String(data.get("environment_id") ?? "");
      if (!environmentId) throw new Error("Escolha um ambiente para o horário.");
      const serviceIds = data.getAll("service_ids").map(String);
      if (!serviceIds.length) throw new Error("Selecione ao menos um serviço habilitado para este profissional.");
      const enabledServiceIds = new Set(availableScheduleServices.map((service) => service.id));
      if (serviceIds.some((serviceId) => !enabledServiceIds.has(serviceId))) throw new Error("Selecione apenas serviços habilitados no modal Serviços.");
      const result = await connectedClient().rpc("mutate_barber_schedule", {
        p_organization_id: props.organizationId,
        p_barber_id: scheduleBarber,
        p_action: "ADD_INTERVAL",
        p_weekday: Number(data.get("weekday")),
        p_starts_at: String(data.get("starts_at")),
        p_ends_at: String(data.get("ends_at")),
        p_environment_id: environmentId,
        p_service_ids: serviceIds,
      });
      await assertResult(result);
      if (result.data && typeof result.data === "object" && "message" in result.data && typeof result.data.message === "string") changeMessage = result.data.message;
    }, "Intervalo adicionado.");
    if (saved) { setMessage(changeMessage || "Intervalo adicionado."); setActiveOperationForm(null); router.refresh(); }
  }

  async function removeInterval(id: string) {
    let changeMessage = "";
    const saved = await runMutation(setMessage, async () => {
      if (!scheduleBarber) throw new Error("Selecione um profissional.");
      const result = await connectedClient().rpc("mutate_barber_schedule", { p_organization_id: props.organizationId, p_barber_id: scheduleBarber, p_action: "DELETE_INTERVAL", p_interval_id: id });
      await assertResult(result);
      if (result.data && typeof result.data === "object" && "message" in result.data && typeof result.data.message === "string") changeMessage = result.data.message;
    }, "Intervalo removido.");
    if (saved) { setMessage(changeMessage || "Intervalo removido."); router.refresh(); }
  }

  async function setParallelEnvironmentAppointments(allowed: boolean) {
    if (!selectedBarber || parallelScheduleSaving) return;
    setParallelScheduleSaving(true);
    try {
      const saved = await runMutation(setMessage, async () => {
        await assertResult(await connectedClient().from("barbers")
          .update({ allow_parallel_environment_appointments: allowed })
          .eq("id", selectedBarber.id)
          .eq("organization_id", props.organizationId));
      }, allowed ? "Atendimento simultâneo em ambientes diferentes liberado." : "Atendimento simultâneo desativado.");
      if (saved) router.refresh();
    } finally {
      setParallelScheduleSaving(false);
    }
  }

  async function addException(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    let changeMessage = "";
    const saved = await runMutation(setMessage, async () => {
      if (!scheduleBarber) throw new Error("Selecione um profissional.");
      const kind = String(data.get("kind"));
      if (kind !== "UNAVAILABLE" && kind !== "AVAILABLE_OVERRIDE") throw new Error("Tipo de exceção inválido.");
      const result = await connectedClient().rpc("mutate_barber_schedule", {
        p_organization_id: props.organizationId,
        p_barber_id: scheduleBarber,
        p_action: "ADD_EXCEPTION",
        p_exception_start: localDateTimeToIso(String(data.get("start")), props.timezone),
        p_exception_end: localDateTimeToIso(String(data.get("end")), props.timezone),
        p_reason: String(data.get("reason") ?? "").trim() || null,
        p_exception_kind: kind,
        p_environment_id: kind === "AVAILABLE_OVERRIDE" ? String(data.get("environment_id") ?? "") || null : null,
      });
      await assertResult(result);
      if (result.data && typeof result.data === "object" && "message" in result.data && typeof result.data.message === "string") changeMessage = result.data.message;
    }, "Exceção adicionada.");
    if (saved) { setMessage(changeMessage || "Exceção adicionada."); setActiveOperationForm(null); router.refresh(); }
  }

  async function removeException(id: string) {
    let changeMessage = "";
    const saved = await runMutation(setMessage, async () => {
      if (!scheduleBarber) throw new Error("Selecione um profissional.");
      const result = await connectedClient().rpc("mutate_barber_schedule", { p_organization_id: props.organizationId, p_barber_id: scheduleBarber, p_action: "DELETE_EXCEPTION", p_exception_id: id });
      await assertResult(result);
      if (result.data && typeof result.data === "object" && "message" in result.data && typeof result.data.message === "string") changeMessage = result.data.message;
    }, "Exceção removida.");
    if (saved) { setMessage(changeMessage || "Exceção removida."); router.refresh(); }
  }

  const intervals = props.workIntervals.filter((item) => item.barber_id === scheduleBarber && item.active);
  const exceptions = props.exceptions.filter((item) => item.barber_id === scheduleBarber);
  const editingManager = barberForm !== "new" && barberForm !== null && Boolean(barberForm.is_manager || barberForm.auth_user_id === props.managerUserId);
  const scheduleLocationId = selectedBarber?.location_id ?? activeLocation?.id ?? "";
  const scheduleEnvironments = (props.environments ?? []).filter((item) => item.location_id === scheduleLocationId && item.active).sort((left, right) => left.sort_order - right.sort_order);
  const availableScheduleServices = props.services.filter((service) => service.active
    && props.barberServices.some((assignment) => assignment.active
      && assignment.barber_id === scheduleBarber
      && assignment.service_id === service.id));
  const selectedBarberOverlappingIntervals = props.workIntervals.filter((item) => item.active
    && item.barber_id === scheduleBarber
    && item.weekday === Number(scheduleWeekday)
    && timeIntervalsOverlap(item.starts_at, item.ends_at, scheduleStartsAt, scheduleEndsAt));
  const overlappingRoomIntervals = props.workIntervals.filter((item) => item.active
    && item.weekday === Number(scheduleWeekday)
    && timeIntervalsOverlap(item.starts_at, item.ends_at, scheduleStartsAt, scheduleEndsAt));
  const allowedScheduleEnvironments = scheduleEnvironments.filter((environment) => {
    if (overlappingRoomIntervals.some((interval) => interval.environment_id === environment.id)) return false;
    if (!selectedBarberOverlappingIntervals.length) return true;
    if (!selectedBarber?.allow_parallel_environment_appointments) return false;
    return !selectedBarberOverlappingIntervals.some((interval) => !interval.environment_id || interval.environment_id === environment.id);
  });
  const existingRoomScheduleConflicts = intervals.filter((interval) => interval.environment_id !== null).flatMap((interval) => props.workIntervals
    .filter((other) => other.active
      && other.barber_id !== interval.barber_id
      && other.environment_id === interval.environment_id
      && other.weekday === interval.weekday
      && timeIntervalsOverlap(interval.starts_at, interval.ends_at, other.starts_at, other.ends_at))
    .map((other) => ({ interval, other })));
  const activeOccupancyBarbers = new Map(props.barbers
    .filter((barber) => barber.active)
    .map((barber) => [barber.id, barber.display_name] as const));
  const occupancyEnvironments = [...(props.environments ?? [])]
    .filter((environment) => environment.active)
    .sort((left, right) => {
      const leftLocation = props.locations.find((location) => location.id === left.location_id)?.name ?? "";
      const rightLocation = props.locations.find((location) => location.id === right.location_id)?.name ?? "";
      return leftLocation.localeCompare(rightLocation, "pt-BR")
        || left.sort_order - right.sort_order
        || left.name.localeCompare(right.name, "pt-BR");
    });
  const occupancyEnvironmentIds = new Set(occupancyEnvironments.map((environment) => environment.id));
  const occupancyIntervals = props.workIntervals
    .filter((interval) => interval.active
      && typeof interval.environment_id === "string"
      && occupancyEnvironmentIds.has(interval.environment_id)
      && activeOccupancyBarbers.has(interval.barber_id))
    .map((interval) => ({
      ...interval,
      professionalName: activeOccupancyBarbers.get(interval.barber_id) ?? "Profissional",
    }));
  const occupancyDayIntervals = occupancyIntervals.filter((interval) => interval.weekday === scheduleOccupancyWeekday);
  const occupancyBoundaries = [...new Set(occupancyDayIntervals.flatMap((interval) => [
    scheduleMinutes(interval.starts_at), scheduleMinutes(interval.ends_at),
  ]))].sort((left, right) => left - right);
  const occupancyRows = occupancyBoundaries.slice(0, -1).map((start, index) => ({
    start,
    end: occupancyBoundaries[index + 1],
  })).filter((row) => row.end > row.start);
  const occupancyRunsByEnvironment = new Map<string, Map<number, {
    rowSpan: number;
    intervals: typeof occupancyDayIntervals;
  }>>();
  for (const environment of occupancyEnvironments) {
    const runs = new Map<number, { rowSpan: number; intervals: typeof occupancyDayIntervals }>();
    let rowIndex = 0;
    while (rowIndex < occupancyRows.length) {
      const row = occupancyRows[rowIndex];
      const findOccupants = (segment: typeof row) => occupancyDayIntervals
        .filter((interval) => interval.environment_id === environment.id
          && scheduleMinutes(interval.starts_at) <= segment.start
          && scheduleMinutes(interval.ends_at) >= segment.end)
        .sort((left, right) => left.professionalName.localeCompare(right.professionalName, "pt-BR"));
      const occupants = findOccupants(row);
      const occupantKey = occupants.map((interval) => interval.id).join("|");
      let nextRowIndex = rowIndex + 1;
      while (nextRowIndex < occupancyRows.length) {
        const nextOccupants = findOccupants(occupancyRows[nextRowIndex]);
        if (nextOccupants.map((interval) => interval.id).join("|") !== occupantKey) break;
        nextRowIndex += 1;
      }
      runs.set(rowIndex, { rowSpan: nextRowIndex - rowIndex, intervals: occupants });
      rowIndex = nextRowIndex;
    }
    occupancyRunsByEnvironment.set(environment.id, runs);
  }
  const serviceGroups = ([
    ["CLIENT", "Cliente"],
    ["HIDDEN", "Gestão"],
    ["INTERNAL", "Interno"],
  ] as const).map(([key, label]) => ({ key, label, services: props.services.filter((service) => (service.availability ?? "CLIENT") === key) }));

  return <div className={styles.stack}>
    <PageHeader title="Equipe" description={isAteliePro ? "Costureiras, serviços, escalas, folgas e regras versionadas." : "Profissionais, serviços, escalas, folgas e regras versionadas."} />
    <ActionMessage message={message} />
    <Panel title={professionalPlural[0].toLocaleUpperCase("pt-BR") + professionalPlural.slice(1)} titleAdornment={<select aria-label={`Filtro de ${professionalPlural}`} className={styles.professionalFilter} value={professionalFilter} onChange={(event) => setProfessionalFilter(event.target.value as ProfessionalFilter)}><option value="ACTIVE">Ativos</option><option value="INACTIVE">Inativos</option></select>} description={`${props.barbers.filter((item) => item.active).length} ativos`} action={<button className={styles.button} type="button" onClick={() => openBarberForm("new")}>{isAteliePro ? "Nova costureira" : "Novo profissional"}</button>}>
      {barberForm && <div className="modal-layer" role="presentation">
        <button className="modal-layer__backdrop" type="button" aria-label="Fechar" onClick={closeBarberForm} />
        <form className="form-modal" role="dialog" aria-modal="true" aria-label={barberForm === "new" ? newProfessionalLabel : `Editar ${professionalNoun}`} onSubmit={saveBarber} key={barberForm === "new" ? "new" : barberForm.id}>
          <div className="form-modal__head"><span><small>{barberForm === "new" ? newProfessionalLabel : `Editar ${professionalNoun}`}</small><strong>{barberForm === "new" ? `Cadastre ${isAteliePro ? "uma costureira" : "um profissional"}` : "Atualize os dados"}</strong></span><button type="button" className="icon-button" onClick={closeBarberForm} aria-label="Fechar"><X size={19} /></button></div>
          <div className="form-modal__body">
            {message && <ActionMessage message={message} tone={message.includes("atualizado") || message.includes("Salvando") ? "info" : "error"} />}
            <div className="form-grid"><Field label="Nome completo"><input name="display_name" required minLength={2} defaultValue={barberForm === "new" ? "" : barberForm.display_name} /></Field><Field label="Função"><select name="professional_function_id" defaultValue={barberForm === "new" ? "" : barberForm.professional_function_id ?? ""}><option value="">Sem função</option>{props.professionalFunctions.map((professionalFunction) => <option key={professionalFunction.id} value={professionalFunction.id}>{professionalFunction.name}</option>)}</select></Field></div>
            <Field label="Unidade"><select name="location_id" required defaultValue={barberForm === "new" ? activeLocation?.id : barberForm.location_id}>{props.locations.filter((item) => item.active).map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}</select></Field>
            <Field label={`WhatsApp ${professionalArticle} ${professionalNoun}`}><><input name="whatsapp_e164" inputMode="tel" required placeholder="47999999999 ou +5547999999999" pattern="[+0-9][0-9\s().-]{7,20}" defaultValue={barberForm === "new" ? "" : barberForm.whatsapp_e164 ?? ""} onBlur={(event) => { const normalized = normalizePhoneE164(event.currentTarget.value); if (normalized) event.currentTarget.value = normalized; }} /><small>Usado somente para avisos transacionais dos próprios agendamentos.</small></></Field>
            <Field label="E-mail de acesso ao app"><><input name="login_email" type="email" readOnly={editingManager} aria-readonly={editingManager || undefined} defaultValue={barberForm === "new" ? "" : barberForm.login_email ?? ""} /><small>{editingManager ? "Vínculo original do login de administrador; não pode ser alterado." : `Deve ser igual ao e-mail usado no login. Sem este cadastro, o ${vocabulary.teamApp} não libera acesso.`}</small></></Field>
            <Field label="Acesso à agenda"><select name="agenda_access_scope" defaultValue={barberForm === "new" ? "OWN" : barberForm.agenda_access_scope ?? "OWN"}><option value="OWN">Somente a própria agenda</option><option value="FULL">Agenda completa {vocabulary.organizationPossessive}</option></select></Field>
            <Field label="Acesso ao App"><label className={styles.check}><input name="app_access_enabled" type="checkbox" defaultChecked={barberForm !== "new" && Boolean(barberForm.app_access_enabled)} />Liberar login no app</label></Field>
            <Field label="Acesso ao Caixa"><label className={styles.check}><input name="cash_access_enabled" type="checkbox" defaultChecked={barberForm !== "new" && Boolean(barberForm.cash_access_enabled)} />Permitir recebimentos no Caixa individual</label></Field>
            <Field label="Acesso a Projetos"><label className={styles.check}><input name="projects_access_enabled" type="checkbox" disabled={!props.projectsModuleEnabled} defaultChecked={barberForm !== "new" && Boolean(barberForm.projects_access_enabled)} />Permitir acesso ao módulo Projetos</label>{!props.projectsModuleEnabled && <small>Ative o módulo Projetos em Configurações → Módulos.</small>}</Field>
            <Field label="Contas que pode receber"><select name="financial_account_ids" multiple defaultValue={barberForm === "new" ? [] : (props.barberAccountPermissions ?? []).filter((item) => item.barber_id === barberForm.id).map((item) => item.financial_account_id)}>{(props.financialAccounts ?? []).map((account) => <option key={account.id} value={account.id}>{account.name} · {account.kind === "CASH" ? "Caixa" : "Banco"}</option>)}</select></Field>
            <Field label="Apresentação"><textarea name="bio" defaultValue={barberForm === "new" ? "" : barberForm.bio ?? ""} /></Field>
            <div className={styles.field}><span>Foto de perfil</span><div className={styles.profilePhotoField}><span className={styles.profilePhotoPreview}>{selectedPhotoPreview ? <Image src={selectedPhotoPreview} alt="Prévia da foto de perfil" width={64} height={64} sizes="64px" unoptimized /> : barberForm !== "new" && barberForm.avatar_url ? <Image src={barberForm.avatar_url} alt="Foto de perfil" width={64} height={64} sizes="64px" /> : initials(barberForm === "new" ? "Profissional" : barberForm.display_name)}</span><span><button className={`${styles.button} ${styles.buttonSoft}`} type="button" onClick={() => photoInputRef.current?.click()}>Adicionar foto</button><input ref={photoInputRef} className={styles.fileInput} type="file" name="avatar" accept="image/png,image/jpeg,image/webp" onChange={(event) => { const file = event.currentTarget.files?.[0]; setSelectedPhotoPreview(file ? URL.createObjectURL(file) : null); }} /><small>Será centralizada e salva em 320 × 320 pixels.</small></span></div></div>
          </div>
          <div className="form-modal__footer"><button className="button button--ghost" type="button" onClick={closeBarberForm}>Cancelar</button><button className="button button--dark" type="submit">{barberForm === "new" ? "Cadastrar" : "Salvar"}</button></div>
        </form>
      </div>}
      <div className={styles.toolbar}><label className={styles.field}><span>Buscar</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Nome ou WhatsApp" /></label></div>
      {filteredBarbers.length === 0 ? <EmptyState title={props.barbers.length ? "Nenhum resultado" : "Cadastre a equipe"}>{props.barbers.length ? "Ajuste a busca ou altere o filtro." : `A unidade precisa de pelo menos ${isAteliePro ? "uma costureira" : "um profissional"} para abrir a agenda.`}</EmptyState> : <div className={styles.list}>{filteredBarbers.map((barber) => {
        const isManager = Boolean(barber.is_manager || barber.auth_user_id === props.managerUserId);
        return <article className={`${styles.row} ${styles.professionalRow}`} key={barber.id}><span className={styles.professionalTitle}><i className={styles.avatar}>{barber.avatar_url ? <Image src={barber.avatar_url} alt="" width={42} height={42} sizes="42px" /> : initials(barber.display_name)}</i><span className={styles.rowTitle}><span className={styles.professionalName}><strong>{barber.display_name}</strong>{isManager && <StatusChip active label="Administrador" tone="info" />}</span><small>{barber.bio ?? "Sem apresentação"}</small></span></span>
          <span className={styles.professionalWhatsapp}>{barber.whatsapp_e164 ?? "WhatsApp não cadastrado"}</span>
          <StatusChip active={barber.active} />
          <div className={styles.rowActions}><button className={`${styles.button} ${styles.buttonSoft} ${styles.buttonSmall}`} type="button" onClick={() => openScale(barber.id)}>Escala</button><button className={`${styles.button} ${styles.buttonSoft} ${styles.buttonSmall}`} type="button" onClick={() => openServices(barber.id)}>Serviços</button><button className={`${styles.button} ${styles.buttonSoft} ${styles.buttonSmall}`} type="button" onClick={() => openBarberForm(barber)}>Editar</button>{!isManager && <button className={`${styles.button} ${barber.active ? styles.buttonDanger : styles.buttonSoft} ${styles.buttonSmall}`} type="button" onClick={() => toggleBarber(barber)}>{barber.active ? "Inativar" : "Reativar"}</button>}</div>
        </article>;
      })}</div>}
    </Panel>

    {operationOpen && selectedBarber && !scheduleOccupancyOpen && <div className="modal-layer" role="presentation">
      <button className="modal-layer__backdrop" type="button" aria-label="Fechar configurações" onClick={closeScale} />
      <section className={`form-modal ${styles.teamOperationModal}`} role="dialog" aria-modal="true" aria-label={`Escala de ${selectedBarber.display_name}`}>
        <div className="form-modal__head"><span><small>Configuração do profissional</small><strong>Escala e exceções</strong></span><button type="button" className="icon-button" onClick={closeScale} aria-label="Fechar"><X size={19} /></button></div>
        <div className="form-modal__body">
          <p className={styles.operationDescription}>{selectedBarber.display_name}</p>
          {message && <ActionMessage message={message} tone="info" />}
          <Field label="Escala"><label className={styles.check}><input type="checkbox" checked={Boolean(selectedBarber.allow_parallel_environment_appointments)} disabled={parallelScheduleSaving} onChange={(event) => void setParallelEnvironmentAppointments(event.currentTarget.checked)} />Permitir profissional atender mais de um cliente no mesmo horário?</label><small>Em ambientes diferentes, cada atendimento precisa de um ambiente livre. No mesmo ambiente, o limite configurado em Configurações também precisa permitir a capacidade.</small></Field>
          <div className={styles.toolbarGroup}><button className={`${styles.button} ${activeOperationForm === "SCHEDULE" ? "" : styles.buttonSoft}`} type="button" onClick={() => { setScheduleServiceIds([]); setActiveOperationForm((value) => value === "SCHEDULE" ? null : "SCHEDULE"); }}>Adicionar horário</button><button className={`${styles.button} ${activeOperationForm === "EXCEPTION" ? "" : styles.buttonSoft}`} type="button" onClick={() => setActiveOperationForm((value) => value === "EXCEPTION" ? null : "EXCEPTION")}>Adicionar folga/exceção</button><button className={`${styles.button} ${styles.buttonSoft}`} type="button" onClick={() => setScheduleOccupancyOpen(true)}>Ocupação da Agenda</button></div>
          {activeOperationForm === "SCHEDULE" && <form className={styles.form} onSubmit={addInterval}><Field label="Ambiente"><select name="environment_id" required defaultValue=""><option value="">Selecione um ambiente</option>{allowedScheduleEnvironments.map((environment) => <option value={environment.id} key={environment.id}>{environment.sort_order}º · {environment.name}</option>)}</select>{allowedScheduleEnvironments.length === 0 && <small className={styles.muted}>Nenhum ambiente livre neste dia e horário.</small>}</Field><Field label="Dia"><select name="weekday" value={scheduleWeekday} onChange={(event) => setScheduleWeekday(event.target.value)}>{weekDays.map((day, index) => <option value={index} key={day}>{day}</option>)}</select></Field><Field label="Início"><input type="time" name="starts_at" required value={scheduleStartsAt} onChange={(event) => setScheduleStartsAt(event.target.value)} /></Field><Field label="Fim"><input type="time" name="ends_at" required value={scheduleEndsAt} onChange={(event) => setScheduleEndsAt(event.target.value)} /></Field><fieldset className={styles.scheduleServicePicker}><legend>Serviços Disponíveis</legend><p className={styles.muted}>Escolha entre os serviços habilitados no modal Serviços.</p>{availableScheduleServices.length ? <div className={styles.scheduleServiceOptions} role="group" aria-label="Serviços disponíveis neste intervalo">{availableScheduleServices.map((service) => <label className={`${styles.check} ${styles.scheduleServiceOption}`} key={service.id}><input type="checkbox" name="service_ids" value={service.id} checked={scheduleServiceIds.includes(service.id)} onChange={(event) => { const checked = event.currentTarget.checked; setScheduleServiceIds((current) => checked ? [...current, service.id] : current.filter((id) => id !== service.id)); }} />{service.name}</label>)}</div> : <p className={styles.muted}>Nenhum serviço está habilitado para este profissional. Configure serviços primeiro.</p>}</fieldset><div className={styles.toolbarGroup}><button className={styles.button} disabled={allowedScheduleEnvironments.length === 0 || availableScheduleServices.length === 0 || scheduleServiceIds.length === 0}>Adicionar</button></div></form>}
          {activeOperationForm === "EXCEPTION" && <form className={styles.form} onSubmit={addException}><Field label="Tipo"><select name="kind" value={exceptionKind} onChange={(event) => setExceptionKind(event.target.value)}><option value="UNAVAILABLE">Indisponível / folga</option><option value="AVAILABLE_OVERRIDE">Disponível em exceção</option></select></Field>{exceptionKind === "AVAILABLE_OVERRIDE" && <Field label="Ambiente"><select name="environment_id" required defaultValue=""><option value="">Selecione um ambiente</option>{scheduleEnvironments.map((environment) => <option value={environment.id} key={environment.id}>{environment.sort_order}º · {environment.name}</option>)}</select></Field>}<Field label="Motivo"><input name="reason" required /></Field><Field label="Início"><input type="datetime-local" name="start" required /></Field><Field label="Fim"><input type="datetime-local" name="end" required /></Field><button className={styles.button}>Adicionar exceção</button></form>}
          <div className={styles.grid}>
            <section className={styles.span12}><h3>Escala semanal</h3>{existingRoomScheduleConflicts.map(({ interval, other }) => <ActionMessage key={`${interval.id}:${other.id}`} tone="error" message={`Conflito com ${props.barbers.find((barber) => barber.id === other.barber_id)?.display_name ?? "outro profissional"}: ${weekDays[interval.weekday]}, ${interval.starts_at.slice(0, 5)}–${interval.ends_at.slice(0, 5)} e ${other.starts_at.slice(0, 5)}–${other.ends_at.slice(0, 5)} na mesma sala. Remova ou ajuste uma das faixas.`} />)}<div className={styles.schedule}>{weekDays.map((day, index) => <div className={styles.day} key={day}><strong>{day}</strong>{intervals.filter((item) => item.weekday === index).map((item) => { const serviceNames = item.service_ids == null ? "Todos os serviços habilitados" : item.service_ids.map((id) => props.services.find((service) => service.id === id)?.name).filter(Boolean).join(", ") || "Nenhum serviço habilitado"; return <span key={item.id}>{item.starts_at.slice(0, 5)}–{item.ends_at.slice(0, 5)} · {scheduleEnvironments.find((environment) => environment.id === item.environment_id)?.name ?? "Ambiente pendente"}<small className={styles.scheduleServiceSummary}>Serviços: {serviceNames}</small> <button aria-label="Remover intervalo" type="button" onClick={() => removeInterval(item.id)}>×</button></span>; })}</div>)}</div></section>
            <section className={styles.span12}><h3>Exceções</h3>{exceptions.length ? <div className={styles.list}>{exceptions.map((item) => <article className={styles.row} key={item.id}><span className={styles.rowTitle}><strong>{item.kind === "UNAVAILABLE" ? "Indisponível" : "Disponível"}</strong><small>{item.reason ?? "Sem motivo"}</small></span><span>{formatRange(item.service_period)}</span><span /><span /><span className={styles.rowActions}><button className={`${styles.button} ${styles.buttonDanger} ${styles.buttonSmall}`} type="button" onClick={() => removeException(item.id)}>Remover</button></span></article>)}</div> : <span className={styles.muted}>Nenhuma folga ou exceção cadastrada.</span>}</section>
          </div>
        </div>
        <div className="form-modal__footer"><button className="button button--ghost" type="button" onClick={closeScale}>Fechar</button></div>
      </section>
    </div>}

    {scheduleOccupancyOpen && selectedBarber && <div className="modal-layer" role="presentation">
      <button className="modal-layer__backdrop" type="button" aria-label="Fechar ocupação da agenda" onClick={() => setScheduleOccupancyOpen(false)} />
      <section className={`form-modal ${styles.teamOperationModal} ${styles.scheduleOccupancyModal}`} role="dialog" aria-modal="true" aria-label="Ocupação da Agenda">
        <div className="form-modal__head"><span><small>Quadro geral</small><strong>Ocupação da Agenda</strong></span><button type="button" className="icon-button" onClick={() => setScheduleOccupancyOpen(false)} aria-label="Fechar"><X size={19} /></button></div>
        <div className="form-modal__body">
          <p className={styles.occupancyDescription}>Veja os profissionais escalados por ambiente e dia da semana.</p>
          <div className={`${styles.tabs} ${styles.occupancyDayTabs}`} role="group" aria-label="Dia da semana">
            {weekDays.map((day, index) => <button key={day} type="button" aria-pressed={scheduleOccupancyWeekday === index} className={scheduleOccupancyWeekday === index ? styles.tabActive : styles.tab} onClick={() => setScheduleOccupancyWeekday(index)}>{day}</button>)}
          </div>
          {!occupancyEnvironments.length ? <EmptyState title="Nenhum ambiente cadastrado">Cadastre um ambiente ativo para montar o quadro de ocupação.</EmptyState> : <div className={styles.occupancyTableWrap}>
            <table className={styles.occupancyTable} aria-label={`Ocupação da agenda de ${weekDays[scheduleOccupancyWeekday]}`}>
              <thead><tr><th scope="col">Horário</th>{occupancyEnvironments.map((environment) => <th scope="col" key={environment.id}><span>{environment.name}</span><small>{props.locations.find((location) => location.id === environment.location_id)?.name ?? "Unidade"}</small></th>)}</tr></thead>
              {occupancyRows.length ? <tbody>{occupancyRows.map((row, rowIndex) => <tr key={`${row.start}-${row.end}`}><th scope="row">{formatScheduleMinutes(row.start)}–{formatScheduleMinutes(row.end)}</th>{occupancyEnvironments.map((environment) => {
                const run = occupancyRunsByEnvironment.get(environment.id)?.get(rowIndex);
                if (!run) return null;
                return <td className={run.intervals.length ? styles.occupancyOccupied : styles.occupancyFree} key={environment.id} rowSpan={run.rowSpan}>{run.intervals.length ? <div className={styles.occupancyProfessionals}>{run.intervals.map((interval) => <span className={styles.occupancyProfessional} key={interval.id}><strong>{interval.professionalName}</strong><small>{interval.starts_at.slice(0, 5)}–{interval.ends_at.slice(0, 5)}</small></span>)}</div> : <span className={styles.occupancyDash}>—</span>}</td>;
              })}</tr>)}</tbody> : <tbody><tr><td className={styles.occupancyEmpty} colSpan={occupancyEnvironments.length + 1}>Nenhuma escala cadastrada neste dia.</td></tr></tbody>}
            </table>
          </div>}
        </div>
        <div className="form-modal__footer"><button className="button button--ghost" type="button" onClick={() => setScheduleOccupancyOpen(false)}>Voltar à escala</button></div>
      </section>
    </div>}

    {servicesOpen && selectedBarber && <div className="modal-layer" role="presentation">
      <button className="modal-layer__backdrop" type="button" aria-label="Fechar serviços" onClick={() => setServicesOpen(false)} />
      <form className={`form-modal ${styles.teamOperationModal}`} role="dialog" aria-modal="true" aria-label={`Serviços e comissões de ${selectedBarber.display_name}`} onSubmit={saveServiceSettings}>
        <div className="form-modal__head"><span><small>Configuração do profissional</small><strong>Serviços</strong></span><button type="button" className="icon-button" onClick={() => setServicesOpen(false)} aria-label="Fechar"><X size={19} /></button></div>
        <div className="form-modal__body">
          {message && <ActionMessage message={message} tone={message === "Salvando…" || message.includes("atualizados") ? "info" : "error"} />}
          <p className={styles.operationDescription}>{selectedBarber.display_name}</p>
          <div className={`${styles.tabs} ${styles.commissionTabs}`} role="tablist" aria-label="Configurações de comissão">
            <button className={`${styles.tab} ${commissionTab === "SERVICES" ? styles.tabActive : ""}`} role="tab" aria-selected={commissionTab === "SERVICES"} type="button" onClick={() => setCommissionTab("SERVICES")}>Serviços</button>
            <button className={`${styles.tab} ${commissionTab === "PACKAGES" ? styles.tabActive : ""}`} role="tab" aria-selected={commissionTab === "PACKAGES"} type="button" onClick={() => setCommissionTab("PACKAGES")}>Pacotes</button>
            <button className={`${styles.tab} ${commissionTab === "SUBSCRIPTION_PLANS" ? styles.tabActive : ""}`} role="tab" aria-selected={commissionTab === "SUBSCRIPTION_PLANS"} type="button" onClick={() => setCommissionTab("SUBSCRIPTION_PLANS")}>Planos de assinatura</button>
          </div>
          {commissionTab === "SERVICES" && <>
          <section className={styles.serviceCommissionPanel}><h3>Serviços habilitados e comissão</h3><p className={styles.muted}>Selecione os serviços, defina o modelo e informe o valor da comissão.</p>
            <div className={styles.serviceCommissionGroups}>{serviceGroups.map((group) => <section className={styles.serviceCommissionGroup} key={group.key}><h4>{group.label}</h4>{group.services.length === 0 ? <p className={styles.serviceCommissionEmpty}>Nenhum serviço cadastrado neste setor.</p> : <><div className={styles.serviceCommissionHeader}><span>Serviço habilitado</span><span>Modelo</span><span>Valor</span></div>{group.services.map((service) => { const draft = serviceDrafts[service.id] ?? { enabled: false, mode: "PERCENT" as const, value: "" }; return <div className={styles.serviceCommissionRow} key={service.id}><label className={styles.check}><input type="checkbox" checked={draft.enabled} onChange={(event) => updateServiceDraft(service.id, { enabled: event.target.checked })} />{service.name}</label><select aria-label={`Modelo de comissão de ${service.name}`} value={draft.mode} onChange={(event) => updateServiceDraft(service.id, { mode: event.target.value as CommissionMode })} disabled={!draft.enabled}><option value="PERCENT">Percentual (%)</option><option value="FIXED">Fixo (R$)</option></select><input aria-label={`Valor da comissão de ${service.name}`} type="number" min="0" step="0.01" value={draft.value} onChange={(event) => updateServiceDraft(service.id, { value: event.target.value })} disabled={!draft.enabled} /></div>; })}</>}</section>)}</div>
          </section>
          <section className={styles.serviceDefaultCommission}><h3>Comissão padrão do profissional</h3><label className={styles.check}><input type="checkbox" checked={defaultCommissionDraft.enabled} onChange={(event) => setDefaultCommissionDraft((current) => ({ ...current, enabled: event.target.checked }))} />Usar comissão padrão</label><div className={styles.form}><Field label="Modelo"><select value={defaultCommissionDraft.mode} onChange={(event) => setDefaultCommissionDraft((current) => ({ ...current, mode: event.target.value as CommissionMode }))} disabled={!defaultCommissionDraft.enabled}><option value="PERCENT">Percentual (%)</option><option value="FIXED">Fixo (R$)</option></select></Field><Field label="Valor"><input type="number" min="0" step="0.01" value={defaultCommissionDraft.value} onChange={(event) => setDefaultCommissionDraft((current) => ({ ...current, value: event.target.value }))} disabled={!defaultCommissionDraft.enabled} /></Field></div></section>
          <section className={styles.servicePaymentPanel}><h3>Forma de pagamento da comissão</h3><div className={styles.form}><Field label="Forma de pagamento"><select value={commissionPaymentFrequency} onChange={(event) => setCommissionPaymentFrequency(event.target.value as CommissionPaymentFrequency)}><option value="PER_SERVICE">Por serviço</option><option value="WEEKLY">Por semana</option><option value="BIWEEKLY">Quinzenal</option><option value="MONTHLY">Mensal</option></select></Field>{commissionPaymentFrequency === "WEEKLY" && <Field label="Dia do pagamento"><select value={commissionPaymentWeekday} onChange={(event) => setCommissionPaymentWeekday(event.target.value)}><option value="1">Segunda-feira</option><option value="2">Terça-feira</option><option value="3">Quarta-feira</option><option value="4">Quinta-feira</option><option value="5">Sexta-feira</option><option value="6">Sábado</option><option value="7">Domingo</option></select></Field>}{commissionPaymentFrequency === "BIWEEKLY" && <><Field label="1º pagamento"><input type="number" min="1" max="31" required value={commissionPaymentFirstDay} onChange={(event) => setCommissionPaymentFirstDay(event.target.value)} /></Field><Field label="2º pagamento"><input type="number" min="1" max="31" required value={commissionPaymentSecondDay} onChange={(event) => setCommissionPaymentSecondDay(event.target.value)} /></Field></>}{commissionPaymentFrequency === "MONTHLY" && <Field label="Dia do pagamento"><input type="number" min="1" max="31" required value={commissionPaymentFirstDay} onChange={(event) => setCommissionPaymentFirstDay(event.target.value)} /></Field>}</div></section>
          </>}
          {commissionTab === "PACKAGES" && <>
            {renderCatalogCommissionRows(props.packages, packageDrafts, updatePackageDraft, "Pacote atendido", "Nenhum pacote cadastrado.")}
            <p className={styles.muted}>A comissão do pacote só fica disponível após o recebimento integral do pacote pelo cliente.</p>
          </>}
          {commissionTab === "SUBSCRIPTION_PLANS" && <>
            {renderCatalogCommissionRows(props.subscriptionPlans, subscriptionPlanDrafts, updatePlanDraft, "Plano atendido", "Nenhum plano de assinatura cadastrado.")}
            <p className={styles.muted}>Ao habilitar um plano, os serviços incluídos também serão habilitados para este profissional.</p>
            <p className={styles.muted}>A comissão é calculada por sessão atendida sobre o valor pago no ciclo e liberada após o recebimento da fatura.</p>
          </>}
          <div className="form-modal__footer"><button className="button button--ghost" type="button" onClick={() => setServicesOpen(false)}>Cancelar</button><button className="button button--dark" type="submit">Salvar configurações</button></div>
        </div>
      </form>
    </div>}
  </div>;
}
