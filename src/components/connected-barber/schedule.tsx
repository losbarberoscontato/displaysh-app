"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { CalendarClock, CalendarDays, ChevronLeft, ChevronRight, Clock3, Plus, Trash2 } from "lucide-react";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { localDateTimeToIso } from "@/components/connected-manager/format";
import type { BarberAppContext } from "./types";
import styles from "./barber.module.css";

type Interval = { id: string; weekday: number; starts_at: string; ends_at: string; environment_id: string | null; service_ids: string[] | null };
type AvailableSlot = { starts_at: string; ends_at: string };
type Environment = { id: string; name: string; location_id: string };
type AvailableService = { id: string; name: string };
type Exception = { id: string; kind: "UNAVAILABLE" | "AVAILABLE_OVERRIDE"; service_period: string; reason: string | null };
type ChangeMessage = { id: string; message: string; created_at: string; details: { actor_role?: string } };
type ScheduleData = { barber_id: string; timezone: string; intervals: Interval[]; services: AvailableService[]; environments: Environment[]; exceptions: Exception[]; messages: ChangeMessage[] };
export type ScheduleSection = "overview" | "historico" | "nova-folga";

function scheduleMutationError(message: string) {
  if (/exception period has future appointments and cannot be blocked/i.test(message)) return "Há um atendimento no intervalo escolhido. A folga não foi adicionada.";
  if (/exception period has future appointments and cannot be changed/i.test(message)) return "Há um atendimento no período selecionado. A folga não pode ser excluída.";
  if (/future appointments|cannot be changed|cannot be blocked/i.test(message)) return "Há um atendimento agendado nesse horário. Reagende ou cancele antes de alterar a escala.";
  if (/no active agenda environment|select an active agenda environment/i.test(message)) return "Escolha um ambiente ativo para esta escala.";
  if (/select at least one service|schedule services must be active/i.test(message)) return "Selecione apenas serviços habilitados para seu perfil.";
  if (/environment already has a work interval/i.test(message)) return "Este horário acabou de ser ocupado por outro profissional nesta sala. Escolha outro horário disponível.";
  if (/barber already has a work interval/i.test(message)) return "Você já possui um horário cadastrado neste período.";
  return message;
}

const weekdays = [
  { day: 1, label: "Segunda-feira" }, { day: 2, label: "Terça-feira" },
  { day: 3, label: "Quarta-feira" }, { day: 4, label: "Quinta-feira" },
  { day: 5, label: "Sexta-feira" }, { day: 6, label: "Sábado" }, { day: 0, label: "Domingo" },
];

function dateTimeDefault(date: Date, timezone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}T${values.hour}:${values.minute}`;
}

function roundUpToQuarterHour(date: Date) {
  const rounded = new Date(date);
  rounded.setSeconds(0, 0);
  const remainder = rounded.getMinutes() % 15;
  if (remainder) rounded.setMinutes(rounded.getMinutes() + 15 - remainder);
  return rounded;
}

function shiftMonth(monthKey: string, amount: number) {
  const [year, month] = monthKey.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1 + amount, 1, 12));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

function datePickerCells(monthKey: string) {
  const [year, month] = monthKey.split("-").map(Number);
  const firstOfMonth = new Date(Date.UTC(year, month - 1, 1, 12));
  const offset = (firstOfMonth.getUTCDay() + 6) % 7;
  const start = new Date(Date.UTC(year, month - 1, 1 - offset, 12));
  return Array.from({ length: 42 }, (_, index) => {
    const date = new Date(start);
    date.setUTCDate(start.getUTCDate() + index);
    return {
      day: date.getUTCDate(),
      dateKey: `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`,
      outside: date.getUTCMonth() !== month - 1,
    };
  });
}

function formatPickerDateTime(value: string, timezone: string) {
  try {
    return new Intl.DateTimeFormat("pt-BR", {
      weekday: "short",
      day: "2-digit",
      month: "long",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: timezone,
      hourCycle: "h23",
    }).format(new Date(localDateTimeToIso(value, timezone)));
  } catch {
    return value.replace("T", " · ");
  }
}

const calendarWeekdays = ["Seg", "Ter", "Qua", "Qui", "Sex", "Sáb", "Dom"];
const scheduleTimeOptions = Array.from({ length: 96 }, (_, index) => {
  const minutes = index * 15;
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
});

function formatExceptionPeriod(period: string, timezone: string) {
  const [start, end] = period.slice(1, -1).split(",").map((value) => new Date(value.trim().replace(/^"|"$/g, "")));
  if (!start || !end || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return { day: "Período indisponível", time: "—" };
  const weekday = new Intl.DateTimeFormat("pt-BR", { timeZone: timezone, weekday: "short" }).format(start).replace(/\.$/, "");
  const day = `${weekday.charAt(0).toLocaleUpperCase("pt-BR")}${weekday.slice(1)} ${new Intl.DateTimeFormat("pt-BR", { timeZone: timezone, day: "2-digit", month: "2-digit", year: "2-digit" }).format(start)}`;
  const time = new Intl.DateTimeFormat("pt-BR", { timeZone: timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return { day, time: `${time.format(start)}–${time.format(end)}` };
}

export function BarberSchedule({ context, section = "overview" }: { context: BarberAppContext; section?: ScheduleSection }) {
  const router = useRouter();
  const [schedule, setSchedule] = useState<ScheduleData | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [scheduleWarning, setScheduleWarning] = useState("");
  const [exceptionWarning, setExceptionWarning] = useState<{ title: string; message: string } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Interval | null>(null);
  const [pendingExceptionDelete, setPendingExceptionDelete] = useState<Exception | null>(null);
  const [expandedDay, setExpandedDay] = useState<number | null>(null);
  const [editorDay, setEditorDay] = useState<number | null>(null);
  const [availableSlots, setAvailableSlots] = useState<AvailableSlot[]>([]);
  const [loadingSlots, setLoadingSlots] = useState(false);
  const [selectedSlots, setSelectedSlots] = useState<string[]>([]);
  const [selectedServiceIds, setSelectedServiceIds] = useState<string[]>([]);
  const slotRequestId = useRef(0);
  const batchRequestId = useRef<string | null>(null);
  const [environmentId, setEnvironmentId] = useState("");
  const [exceptionStart, setExceptionStart] = useState("");
  const [exceptionEnd, setExceptionEnd] = useState("");
  const [dateTimePicker, setDateTimePicker] = useState<"start" | "end" | null>(null);
  const [pickerDraft, setPickerDraft] = useState("");
  const [pickerMonth, setPickerMonth] = useState("");
  const timePickerRef = useRef<HTMLDivElement>(null);

  const query = useMemo(() => `?barbearia=${encodeURIComponent(context.organization_slug)}`, [context.organization_slug]);
  const baseHref = `/barbeiro/escala${query}`;
  const sectionHref = (target: "historico" | "nova-folga") => `/barbeiro/escala/${target}${query}`;
  const load = useCallback(async (initializeDefaults = false) => {
    const supabase = getSupabaseBrowserClient();
    if (!supabase) { setMessage("Supabase indisponível."); setLoading(false); return; }
    const { data, error } = await supabase.rpc("get_my_barber_schedule", { p_organization_id: context.organization_id });
    if (error) setMessage(error.message);
    else if (data && typeof data === "object") {
      const result = data as ScheduleData;
      setSchedule(result);
      if (initializeDefaults) {
        const start = roundUpToQuarterHour(new Date(Date.now() + 60 * 60 * 1000));
        const end = roundUpToQuarterHour(new Date(Date.now() + 2 * 60 * 60 * 1000));
        setExceptionStart(dateTimeDefault(start, result.timezone));
        setExceptionEnd(dateTimeDefault(end, result.timezone));
        setEnvironmentId(result.environments[0]?.id ?? "");
      }
    }
    setLoading(false);
  }, [context.organization_id]);
  useEffect(() => { void Promise.resolve().then(() => load(true)); }, [load]);

  useEffect(() => {
    if (!dateTimePicker) return;
    const list = timePickerRef.current;
    const selected = list?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
    if (list && selected) {
      const listBounds = list.getBoundingClientRect();
      const selectedBounds = selected.getBoundingClientRect();
      list.scrollTop += selectedBounds.top - listBounds.top - (list.clientHeight - selected.clientHeight) / 2;
    }
  }, [dateTimePicker, pickerDraft]);

  useEffect(() => {
    if (!dateTimePicker) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDateTimePicker(null);
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [dateTimePicker]);

  function openDateTimePicker(target: "start" | "end") {
    const value = target === "start" ? exceptionStart : exceptionEnd;
    const draft = value || dateTimeDefault(roundUpToQuarterHour(new Date(Date.now() + 60 * 60 * 1000)), context.timezone);
    setPickerDraft(draft);
    setPickerMonth(draft.slice(0, 7));
    setDateTimePicker(target);
  }

  function setPickerDate(dateKey: string) {
    const time = pickerDraft.slice(11, 16) || "09:00";
    setPickerDraft(`${dateKey}T${time}`);
    setPickerMonth(dateKey.slice(0, 7));
  }

  function confirmDateTimePicker() {
    if (!dateTimePicker) return;
    if (dateTimePicker === "start") setExceptionStart(pickerDraft);
    else setExceptionEnd(pickerDraft);
    setDateTimePicker(null);
  }

  async function refreshSlots(day: number, selectedEnvironmentId: string) {
    const requestId = ++slotRequestId.current;
    if (!selectedEnvironmentId) {
      setAvailableSlots([]);
      setSelectedSlots([]);
      setLoadingSlots(false);
      return;
    }
    setLoadingSlots(true);
    setMessage("");
    const supabase = getSupabaseBrowserClient();
    if (!supabase) {
      setAvailableSlots([]);
      setLoadingSlots(false);
      setMessage("Supabase indisponível.");
      return;
    }
    const { data, error } = await supabase.rpc("get_my_barber_available_schedule_slots", {
      p_organization_id: context.organization_id,
      p_weekday: day,
      p_environment_id: selectedEnvironmentId,
    });
    if (requestId !== slotRequestId.current) return;
    if (error) {
      setAvailableSlots([]);
      setMessage(error.message);
    } else {
      const result = Array.isArray(data) ? data as AvailableSlot[] : [];
      setAvailableSlots(result);
      setSelectedSlots((current) => current.filter((start) => result.some((slot) => slot.starts_at.slice(0, 5) === start)));
    }
    setLoadingSlots(false);
  }

  async function mutate(action: string, input: Record<string, unknown> = {}) {
    const supabase = getSupabaseBrowserClient();
    if (!supabase) throw new Error("Supabase indisponível.");
    const { data, error } = await supabase.rpc("mutate_barber_schedule", { p_organization_id: context.organization_id, p_barber_id: context.barber_id, p_action: action, ...input });
    if (error) throw new Error(scheduleMutationError(error.message));
    const responseMessage = data && typeof data === "object" && "message" in data && typeof data.message === "string" ? data.message : "Alteração salva e registrada.";
    setMessage(responseMessage);
    await load();
    router.refresh();
  }

  function openAdd(day: number) {
    batchRequestId.current = null;
    setEditorDay(day);
    setEnvironmentId("");
    setSelectedSlots([]);
    setSelectedServiceIds([]);
    void refreshSlots(day, "");
  }

  function closeIntervalEditor() {
    batchRequestId.current = null;
    slotRequestId.current += 1;
    setEditorDay(null);
    setSelectedSlots([]);
    setSelectedServiceIds([]);
    setAvailableSlots([]);
    setLoadingSlots(false);
  }

  async function saveIntervals(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (editorDay === null) return;
    const slots = availableSlots.filter((slot) => selectedSlots.includes(slot.starts_at.slice(0, 5)));
    if (!slots.length || slots.length !== selectedSlots.length) {
      setMessage("Selecione um ou mais horários ainda disponíveis para esta sala.");
      return;
    }
    const serviceIds = selectedServiceIds.filter((serviceId) => schedule?.services.some((service) => service.id === serviceId));
    if (!serviceIds.length || serviceIds.length !== selectedServiceIds.length) {
      setMessage("Selecione ao menos um serviço habilitado para seu perfil.");
      return;
    }
    setSaving(true);
    setMessage("");
    try {
      const supabase = getSupabaseBrowserClient();
      if (!supabase) throw new Error("Supabase indisponível.");
      const requestId = batchRequestId.current ?? crypto.randomUUID();
      batchRequestId.current = requestId;
      const { data, error } = await supabase.rpc("add_my_barber_schedule_intervals", {
        p_organization_id: context.organization_id,
        p_barber_id: context.barber_id,
        p_weekday: editorDay,
        p_environment_id: environmentId,
        p_start_times: slots.map((slot) => slot.starts_at.slice(0, 5)),
        p_request_id: requestId,
        p_service_ids: serviceIds,
      });
      if (error) throw new Error(scheduleMutationError(error.message));
      const result = data && typeof data === "object" ? data as { message?: unknown } : null;
      setMessage(typeof result?.message === "string" ? result.message : `${slots.length} horários adicionados à escala.`);
      batchRequestId.current = null;
      closeIntervalEditor();
      await load();
      router.refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Não foi possível salvar o horário.");
    } finally {
      setSaving(false);
    }
  }

  async function saveException(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!exceptionStart || !exceptionEnd || exceptionStart >= exceptionEnd) {
      setExceptionWarning({ title: "Período inválido", message: "O horário de fim precisa ser posterior ao horário de início." });
      return;
    }
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    setSaving(true);
    setMessage("");
    try {
      await mutate("ADD_EXCEPTION", {
        p_exception_start: localDateTimeToIso(exceptionStart, context.timezone),
        p_exception_end: localDateTimeToIso(exceptionEnd, context.timezone),
        p_reason: String(form.get("reason") ?? "").trim() || null,
        p_exception_kind: "UNAVAILABLE",
      });
      formElement.reset();
      const nextStart = roundUpToQuarterHour(new Date(Date.now() + 60 * 60 * 1000));
      setExceptionStart(dateTimeDefault(nextStart, context.timezone));
      setExceptionEnd(dateTimeDefault(new Date(nextStart.getTime() + 60 * 60 * 1000), context.timezone));
    } catch (error) {
      const details = error instanceof Error ? error.message : "Não foi possível registrar a folga.";
      if (/no work schedule covers selected exception period/i.test(details)) {
        setExceptionWarning({ title: "Folga não adicionada", message: "Sua escala não possui horário cadastrado para todo o dia e horário selecionado. Escolha um período que esteja dentro da sua escala antes de adicionar a folga." });
      } else if (/valid exception period required/i.test(details)) {
        setExceptionWarning({ title: "Período inválido", message: "O horário de fim precisa ser posterior ao horário de início." });
      } else if (/há um atendimento no intervalo escolhido/i.test(details)) {
        setExceptionWarning({ title: "Não foi possível adicionar a folga", message: details });
      } else setMessage(details);
    } finally {
      setSaving(false);
    }
  }

  async function remove(action: "DELETE_INTERVAL" | "DELETE_EXCEPTION", id: string) {
    if (saving) return;
    setSaving(true);
    setMessage("");
    try {
      await mutate(action, action === "DELETE_INTERVAL" ? { p_interval_id: id } : { p_exception_id: id });
    } catch (error) {
      const details = error instanceof Error ? error.message : "Não foi possível excluir o item.";
      if (action === "DELETE_INTERVAL" && /não é possível remover/i.test(details)) setScheduleWarning(details);
      else if (action === "DELETE_EXCEPTION" && /folga não pode ser excluída/i.test(details)) setExceptionWarning({ title: "Folga não pode ser excluída", message: details });
      else setMessage(details);
    } finally {
      setSaving(false);
    }
  }

  const intervals = schedule?.intervals ?? [];
  const environments = schedule?.environments ?? [];
  const exceptions = schedule?.exceptions ?? [];
  const unavailableExceptions = exceptions.filter((item) => item.kind === "UNAVAILABLE");
  const changes = schedule?.messages ?? [];
  const pageTitle = section === "historico" ? "Histórico da escala" : section === "nova-folga" ? "Adicionar folga" : "Escala";
  const backHref = baseHref;

  return <>
    <section className={styles.hero}>
      <div>
        <h1 className={styles.title}>{pageTitle}</h1>
        {section === "historico" && <Link className={styles.switcher} href={backHref}>← Voltar para Escala</Link>}
      </div>
    </section>
    {message && <p className={styles.notice} role="status">{message}</p>}
    {loading ? <section className={styles.card}>Carregando sua escala…</section> : <>
      {section === "overview" && <>
        <section className={styles.card}>
          <h2>Horários semanais</h2>
          <p className={styles.muted}>Horários com atendimentos agendados não podem ser removidos.</p>
          <div className={styles.scheduleAccordion}>
            {weekdays.map(({ day, label }) => {
              const items = intervals.filter((item) => item.weekday === day).sort((a, b) => a.starts_at.localeCompare(b.starts_at));
              const expanded = expandedDay === day;
              return <article className={styles.scheduleAccordionItem} key={day}>
                <button type="button" className={styles.scheduleAccordionTrigger} aria-expanded={expanded} onClick={() => { setExpandedDay(expanded ? null : day); closeIntervalEditor(); }}>
                  <span><strong>{label}</strong><small>{items.length ? `${items.length} ${items.length === 1 ? "horário" : "horários"}` : "Sem horário cadastrado"}</small></span>
                  <ChevronRight size={20} aria-hidden="true" />
                </button>
                {expanded && <div className={styles.scheduleAccordionBody}>
                  {editorDay === day ? <form className={`${styles.scheduleIntervalForm} ${styles.form}`} onSubmit={(event) => void saveIntervals(event)}>
                    <h3>{`Adicionar horários · ${label}`}</h3>
                    <div className={`${styles.scheduleFormGrid} ${styles.scheduleSlotFields}`}>
                      <label>Ambiente<select required value={environmentId} onChange={(event) => { const nextEnvironmentId = event.target.value; setEnvironmentId(nextEnvironmentId); setSelectedSlots([]); batchRequestId.current = null; if (editorDay !== null) void refreshSlots(editorDay, nextEnvironmentId); }}><option value="">Selecione primeiro o ambiente</option>{environments.map((environment) => <option value={environment.id} key={environment.id}>{environment.name}</option>)}</select></label>
                      <div className={styles.scheduleSlotPicker}>
                        <p id={`schedule-slot-label-${day}`} className={styles.scheduleSlotPickerTitle}>Horários disponíveis <small>(marque um ou mais)</small></p>
                        {!environmentId ? <p className={styles.muted}>Selecione primeiro um ambiente.</p> : loadingSlots ? <p className={styles.muted}>Buscando horários…</p> : availableSlots.length ? <div className={styles.scheduleSlotOptions} role="group" aria-labelledby={`schedule-slot-label-${day}`}>
                          {availableSlots.map((slot) => {
                            const start = slot.starts_at.slice(0, 5);
                            const intervalLabel = `${start}–${slot.ends_at.slice(0, 5)}`;
                            return <label className={`${styles.scheduleSlotOption} ${selectedSlots.includes(start) ? styles.scheduleSlotOptionSelected : ""}`} key={start}>
                              <input type="checkbox" checked={selectedSlots.includes(start)} disabled={saving} onChange={(event) => { const checked = event.currentTarget.checked; batchRequestId.current = null; setSelectedSlots((current) => checked ? [...current, start] : current.filter((value) => value !== start)); }} />
                              <span>{intervalLabel}</span>
                            </label>;
                          })}
                        </div> : <p className={styles.muted}>Não há blocos de uma hora livres nesta sala para este dia.</p>}
                      </div>
                      {environmentId && selectedSlots.length > 0 && <div className={`${styles.scheduleSlotPicker} ${styles.scheduleServicePicker}`}>
                        <p id={`schedule-service-label-${day}`} className={styles.scheduleSlotPickerTitle}>Serviços Disponíveis <small>(marque um ou mais)</small></p>
                        {schedule?.services.length ? <div className={styles.scheduleSlotOptions} role="group" aria-labelledby={`schedule-service-label-${day}`}>
                          {schedule.services.map((service) => <label className={`${styles.scheduleSlotOption} ${selectedServiceIds.includes(service.id) ? styles.scheduleSlotOptionSelected : ""}`} key={service.id}>
                            <input type="checkbox" checked={selectedServiceIds.includes(service.id)} disabled={saving} onChange={(event) => { const checked = event.currentTarget.checked; batchRequestId.current = null; setSelectedServiceIds((current) => checked ? [...current, service.id] : current.filter((id) => id !== service.id)); }} />
                            <span>{service.name}</span>
                          </label>)}
                        </div> : <p className={styles.muted}>Nenhum serviço habilitado para seu perfil. Peça ao gestor para habilitar serviços primeiro.</p>}
                      </div>}
                    </div>
                    {!environments.length && <p className={styles.muted}>Não há ambientes ativos disponíveis para esta unidade.</p>}
                    <div className={styles.formActions}>
                      <button className={`${styles.button} ${styles.secondary}`} type="button" disabled={saving} onClick={closeIntervalEditor}>Cancelar</button>
                      <button className={styles.button} disabled={saving || loadingSlots || !environments.length || !environmentId || selectedSlots.length === 0 || selectedServiceIds.length === 0}>{saving ? "Salvando…" : "Adicionar horários"}</button>
                    </div>
                  </form> : <button className={`${styles.button} ${styles.secondary} ${styles.scheduleAddButton}`} type="button" aria-label={`Adicionar horário para ${label}`} title="Adicionar horário" onClick={() => openAdd(day)}><Plus size={20} /></button>}
                  {items.length ? <div className={styles.scheduleTableWrap}>
                    <table className={styles.scheduleTable} aria-label={`Horários de ${label}`}>
                      <thead><tr><th scope="col">Horário</th><th scope="col">Ambiente</th><th scope="col">Serviços disponíveis</th><th scope="col" aria-label="Ações" /></tr></thead>
                      <tbody>{items.map((item) => {
                        const environment = environments.find((entry) => entry.id === item.environment_id);
                        const intervalLabel = `${item.starts_at.slice(0, 5)}–${item.ends_at.slice(0, 5)}`;
                        return <tr key={item.id}>
                          <td>{intervalLabel}</td>
                          <td>{environment?.name ?? "Não identificado"}</td>
                          <td>{item.service_ids == null ? "Todos os serviços habilitados" : item.service_ids.map((id) => schedule?.services.find((service) => service.id === id)?.name).filter(Boolean).join(", ") || "Nenhum serviço habilitado"}</td>
                          <td><div className={styles.scheduleTableActions}>
                            <button className={`${styles.button} ${styles.scheduleIconButton} ${styles.scheduleDeleteButton}`} type="button" aria-label={`Excluir horário ${intervalLabel}`} title="Excluir horário" disabled={saving} onClick={() => setPendingDelete(item)}><Trash2 size={17} /></button>
                          </div></td>
                        </tr>;
                      })}</tbody>
                    </table>
                  </div> : <p className={styles.muted}>Nenhum horário cadastrado para este dia.</p>}
                </div>}
              </article>;
            })}
          </div>
        </section>
        <div className={styles.scheduleShortcuts}>
          <Link className={`${styles.card} ${styles.scheduleShortcut}`} href={sectionHref("nova-folga")}><span><CalendarClock size={19} /><strong>Adicionar folga</strong><small>Cadastrar uma data e horário indisponível</small></span><ChevronRight size={19} /></Link>
          <Link className={`${styles.card} ${styles.scheduleShortcut}`} href={sectionHref("historico")}><span><CalendarClock size={19} /><strong>Histórico de alterações</strong><small>Ver quem alterou a escala e quando</small></span><ChevronRight size={19} /></Link>
        </div>
      </>}

      {section === "nova-folga" && <>
        <form className={`${styles.card} ${styles.form}`} onSubmit={(event) => void saveException(event)}>
          <div className={`${styles.scheduleFormGrid} ${styles.scheduleExceptionFields}`}>
            <label>Início<button className={styles.scheduleDateTimeButton} type="button" aria-haspopup="dialog" onClick={() => openDateTimePicker("start")}><CalendarClock size={18} aria-hidden="true" /><span>{exceptionStart ? formatPickerDateTime(exceptionStart, context.timezone) : "Selecionar data e horário"}</span><ChevronRight size={17} aria-hidden="true" /></button></label>
            <label>Fim<button className={styles.scheduleDateTimeButton} type="button" aria-haspopup="dialog" onClick={() => openDateTimePicker("end")}><CalendarClock size={18} aria-hidden="true" /><span>{exceptionEnd ? formatPickerDateTime(exceptionEnd, context.timezone) : "Selecionar data e horário"}</span><ChevronRight size={17} aria-hidden="true" /></button></label>
            <label className={styles.scheduleReason}>Motivo (opcional)<input name="reason" maxLength={240} /></label>
          </div>
          <div className={styles.formActions}><button className={`${styles.button} ${styles.scheduleExceptionSubmit}`} disabled={saving}><CalendarClock size={17} aria-hidden="true" /> <span>{saving ? "Adicionando…" : "Adicionar"}</span></button></div>
        </form>

        <section className={`${styles.card} ${styles.scheduleExceptionList}`}>
          <h2>Folgas adicionadas</h2>
          {unavailableExceptions.length ? <div className={styles.scheduleTableWrap}>
            <table className={styles.scheduleTable} aria-label="Folgas adicionadas">
              <thead><tr><th scope="col">Dia</th><th scope="col">Horário</th><th scope="col" aria-label="Ações" /></tr></thead>
              <tbody>{unavailableExceptions.map((item) => {
                const period = formatExceptionPeriod(item.service_period, schedule?.timezone ?? context.timezone);
                return <tr key={item.id}>
                  <td>{period.day}</td>
                  <td>{period.time}</td>
                  <td><div className={styles.scheduleTableActions}>
                    <button className={`${styles.button} ${styles.scheduleIconButton} ${styles.scheduleDeleteButton}`} type="button" aria-label={`Excluir folga ${period.day}, ${period.time}`} title="Excluir folga" disabled={saving} onClick={() => setPendingExceptionDelete(item)}><Trash2 size={17} /></button>
                  </div></td>
                </tr>;
              })}</tbody>
            </table>
          </div> : <p className={styles.muted}>Nenhuma folga cadastrada.</p>}
        </section>
      </>}

      {section === "historico" && <section className={styles.card}>
        <h2>Alterações recentes</h2>
        {changes.length ? <div className={styles.list}>{changes.map((item) => <article className={styles.scheduleChange} key={item.id}><strong>{item.message}</strong><small>{new Intl.DateTimeFormat("pt-BR", { dateStyle: "medium", timeStyle: "short", timeZone: schedule?.timezone ?? context.timezone }).format(new Date(item.created_at))}</small></article>)}</div> : <p className={styles.muted}>As alterações salvas aparecerão aqui com o responsável.</p>}
      </section>}
    </>}
    {scheduleWarning && <div className={styles.modal} role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setScheduleWarning(""); }}>
      <section className={styles.dialog} role="alertdialog" aria-modal="true" aria-labelledby="schedule-warning-title">
        <h2 id="schedule-warning-title">Horário não pode ser removido</h2>
        <p>{scheduleWarning}</p>
        <div className={styles.formActions}><button className={styles.button} type="button" onClick={() => setScheduleWarning("")}>Entendi</button></div>
      </section>
    </div>}
    {pendingDelete && <div className={styles.modal} role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setPendingDelete(null); }}>
      <section className={styles.dialog} role="alertdialog" aria-modal="true" aria-labelledby="schedule-delete-title" aria-describedby="schedule-delete-description">
        <h2 id="schedule-delete-title">Excluir horário?</h2>
        <p id="schedule-delete-description">Confirma excluir {weekdays.find((item) => item.day === pendingDelete.weekday)?.label.toLowerCase()} das {pendingDelete.starts_at.slice(0, 5)} às {pendingDelete.ends_at.slice(0, 5)}? Horários com atendimentos não podem ser removidos.</p>
        <div className={styles.formActions}>
          <button className={`${styles.button} ${styles.secondary}`} type="button" onClick={() => setPendingDelete(null)}>Cancelar</button>
          <button className={`${styles.button} ${styles.dangerButton}`} type="button" disabled={saving} onClick={() => { const item = pendingDelete; setPendingDelete(null); if (item) void remove("DELETE_INTERVAL", item.id); }}><Trash2 size={16} /> Excluir horário</button>
        </div>
      </section>
    </div>}
    {pendingExceptionDelete && <div className={styles.modal} role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setPendingExceptionDelete(null); }}>
      <section className={styles.dialog} role="alertdialog" aria-modal="true" aria-labelledby="exception-delete-title" aria-describedby="exception-delete-description">
        <h2 id="exception-delete-title">Excluir folga?</h2>
        <p id="exception-delete-description">Confirma excluir a folga de {formatExceptionPeriod(pendingExceptionDelete.service_period, schedule?.timezone ?? context.timezone).day}, das {formatExceptionPeriod(pendingExceptionDelete.service_period, schedule?.timezone ?? context.timezone).time}?</p>
        <div className={styles.formActions}>
          <button className={`${styles.button} ${styles.secondary}`} type="button" onClick={() => setPendingExceptionDelete(null)}>Cancelar</button>
          <button className={`${styles.button} ${styles.dangerButton}`} type="button" disabled={saving} onClick={() => { const item = pendingExceptionDelete; setPendingExceptionDelete(null); if (item) void remove("DELETE_EXCEPTION", item.id); }}><Trash2 size={16} /> Excluir folga</button>
        </div>
      </section>
    </div>}
    {exceptionWarning && <div className={styles.modal} role="presentation">
      <section className={styles.dialog} role="alertdialog" aria-modal="true" aria-labelledby="exception-warning-title">
        <h2 id="exception-warning-title">{exceptionWarning.title}</h2>
        <p>{exceptionWarning.message}</p>
        <div className={styles.formActions}><button className={styles.button} type="button" onClick={() => setExceptionWarning(null)}>Confirmar</button></div>
      </section>
    </div>}
    {dateTimePicker && <div className={`${styles.modal} ${styles.scheduleDateTimeModal}`} role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setDateTimePicker(null); }}>
      <section className={`${styles.dialog} ${styles.scheduleDateTimeDialog}`} role="dialog" aria-modal="true" aria-labelledby="schedule-date-time-title">
        <header className={styles.scheduleDateTimeHeader}>
          <div><h2 id="schedule-date-time-title">Definir {dateTimePicker === "start" ? "início" : "fim"}</h2><p>Escolha uma data e um horário para a folga.</p></div>
          <CalendarDays size={21} aria-hidden="true" />
        </header>
        <div className={styles.scheduleDateTimeSummary}><span><CalendarClock size={18} aria-hidden="true" /> {formatPickerDateTime(pickerDraft, context.timezone)}</span></div>
        <div className={styles.scheduleDateTimePickerLayout}>
          <section className={styles.scheduleCalendar} aria-label="Calendário">
            <header className={styles.scheduleCalendarHeader}>
              <button className={styles.scheduleCalendarNav} type="button" aria-label="Mês anterior" onClick={() => setPickerMonth((current) => shiftMonth(current, -1))}><ChevronLeft size={18} /></button>
              <strong>{new Intl.DateTimeFormat("pt-BR", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${pickerMonth}-01T12:00:00Z`)).replace(/^\p{L}/u, (letter) => letter.toLocaleUpperCase("pt-BR"))}</strong>
              <button className={styles.scheduleCalendarNav} type="button" aria-label="Próximo mês" onClick={() => setPickerMonth((current) => shiftMonth(current, 1))}><ChevronRight size={18} /></button>
            </header>
            <div className={styles.scheduleCalendarWeekdays} aria-hidden="true">{calendarWeekdays.map((day) => <span key={day}>{day}</span>)}</div>
            <div className={styles.scheduleCalendarDays}>
              {datePickerCells(pickerMonth).map((cell) => <button key={cell.dateKey} type="button" className={`${styles.scheduleCalendarDay} ${cell.outside ? styles.scheduleCalendarDayOutside : ""} ${pickerDraft.slice(0, 10) === cell.dateKey ? styles.scheduleCalendarDaySelected : ""}`} aria-label={`${cell.day} de ${new Intl.DateTimeFormat("pt-BR", { month: "long", timeZone: "UTC" }).format(new Date(`${cell.dateKey}T12:00:00Z`))}`} aria-pressed={pickerDraft.slice(0, 10) === cell.dateKey} onClick={() => setPickerDate(cell.dateKey)}>{cell.day}</button>)}
            </div>
            <button className={styles.scheduleCalendarToday} type="button" onClick={() => setPickerDate(dateTimeDefault(new Date(), context.timezone).slice(0, 10))}>Ir para hoje</button>
          </section>
          <section className={styles.scheduleTimePicker} aria-label="Horários">
            <h3><Clock3 size={17} aria-hidden="true" /> Horário</h3>
            <p>Selecione um horário em intervalos de 15 minutos.</p>
            <div ref={timePickerRef} className={styles.scheduleTimeOptions} role="group" aria-label="Selecionar horário">
              {scheduleTimeOptions.map((time) => <button key={time} type="button" className={`${styles.scheduleTimeOption} ${pickerDraft.slice(11, 16) === time ? styles.scheduleTimeOptionSelected : ""}`} aria-pressed={pickerDraft.slice(11, 16) === time} onClick={() => setPickerDraft(`${pickerDraft.slice(0, 10)}T${time}`)}>{time}</button>)}
            </div>
          </section>
        </div>
        <div className={`${styles.formActions} ${styles.scheduleDateTimeActions}`}>
          <button className={`${styles.button} ${styles.secondary}`} type="button" onClick={() => setDateTimePicker(null)}>Cancelar</button>
          <button className={styles.button} type="button" onClick={confirmDateTimePicker}>Usar horário</button>
        </div>
      </section>
    </div>}
  </>;
}
