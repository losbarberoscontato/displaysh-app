"use client";

import { CalendarDays, Camera, Check, Clock3, ExternalLink, LoaderCircle, Scissors, ShieldCheck, UserRound, X } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  acquireBookingHold,
  bookingErrorKind,
  confirmBookingHold,
  getCustomerPrivacy,
  getAvailableBookingDates,
  getAvailableSlotsForDate,
  getAvailableSlots,
  releaseBookingHold,
  toClientError,
  type BookingHold,
  listCustomerDependents,
} from "@/components/connected-client/api";
import { useConnectedClient } from "@/components/connected-client/context";
import { holdStorageKey } from "@/components/walkin-queue";
import {
  bookingSelection,
  catalogChoices,
  dateOptions,
  formatLocalDate,
  formatMoney,
  formatSlotTime,
  localToday,
  barberSupportsServices,
  serviceIdsForChoice,
} from "@/components/connected-client/format";
import { AuthPrompt, ConnectedClientGate } from "@/components/connected-client/state";
import type { AvailableDateOption, AvailableSlot, CatalogChoice, CustomerDependent, PublicBarber } from "@/components/connected-client/types";
import styles from "@/components/connected-client/connected-client.module.css";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { APPOINTMENT_SCHEDULE_CONFLICT_MESSAGE } from "@/lib/appointment-errors";
import { showManagerError } from "@/components/manager-error-dialog";
import { CATALOG_AUDIENCES, audienceLabel, filterByAudience, type CatalogAudience } from "@/lib/catalog-audiences";
import { clientVocabulary } from "@/components/connected-client/vocabulary";
import { InternalLinkModal } from "@/components/connected-client/internal-link-modal";
import { safeExternalLink } from "@/lib/external-links";

type Draft = {
  choiceId: string;
  offerId?: string;
  barberMode?: BarberMode;
  barberId: string;
  localDate: string;
  startsAt: string;
  step: number;
  audience?: CatalogAudience;
};
type BookingPlanChoice = { id: string; label: string; kind: "subscription" | "project" };

type BarberMode = "ANY" | "SPECIFIC" | "";
type SubscriptionBookingContext = {
  plan_id: string;
  scheduling_mode?: "FIXED" | "FREE";
  available_from?: string;
  services: Array<{ id: string; name: string; description: string | null; price_cents: number; duration_minutes: number }>;
  barbers: PublicBarber[];
};

function periodLabel(startsAt: string, timezone: string) {
  const hour = Number(new Intl.DateTimeFormat("pt-BR", {
    hour: "2-digit",
    hour12: false,
    timeZone: timezone,
  }).format(new Date(startsAt)).slice(0, 2));
  if (hour < 12) return "Manhã";
  if (hour < 18) return "Tarde";
  return "Noite";
}

function isAvailableDateOption(slot: AvailableSlot | AvailableDateOption): slot is AvailableDateOption {
  return "barber_id" in slot;
}

function bookingDateParts(isoDate: string) {
  const [year, month, day] = isoDate.split("-").map(Number);
  const parts = new Intl.DateTimeFormat("pt-BR", {
    timeZone: "UTC",
    weekday: "short",
    day: "2-digit",
    month: "short",
  }).formatToParts(new Date(Date.UTC(year, month - 1, day, 12)));
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value.replace(".", "") ?? "";
  return { weekday: part("weekday"), day: part("day"), month: part("month") };
}

function draftKey(slug: string) {
  return `los-barberos:booking-draft:${slug}`;
}

function bookingHoldStorageKey(slug: string, userId: string, customerId: string) {
  return `los-barberos:booking-hold:${slug}:${userId}:${customerId}`;
}

function countdownLabel(seconds: number) {
  const safeSeconds = Math.max(0, seconds);
  return `${String(Math.floor(safeSeconds / 60)).padStart(2, "0")}:${String(safeSeconds % 60).padStart(2, "0")}`;
}

export function ConnectedBooking() {
  return <ConnectedClientGate><BookingContent /></ConnectedClientGate>;
}

function BookingContent() {
  const { context, slug, user, customer, identity, entry } = useConnectedClient();
  const bookingAudiences = useMemo(() => context?.audiences ?? CATALOG_AUDIENCES.map((audience_key, index) => ({
    audience_key,
    name: audienceLabel(audience_key),
    active: true,
    sort_order: (index + 1) * 10,
    is_default: true,
  })), [context?.audiences]);
  const vocabulary = clientVocabulary(identity, entry?.product_key);
  const bookingSteps = [vocabulary.serviceLabel, vocabulary.professionalLabel, "Horário", "Confirmar"];
  const router = useRouter();
  const supabase = useMemo(() => getSupabaseBrowserClient(), []);
  const [selectedAudience, setSelectedAudience] = useState<CatalogAudience | null>(null);
  const choices = useMemo(() => {
    if (!context || !selectedAudience) return [];
    return filterByAudience(catalogChoices(context), selectedAudience);
  }, [context, selectedAudience]);
  const dates = useMemo(() => context ? dateOptions(context.organization.timezone) : [], [context]);
  const [step, setStep] = useState(1);
  const [choiceId, setChoiceId] = useState("");
  const [selectedOfferId, setSelectedOfferId] = useState("");
  const [externalLinkUrl, setExternalLinkUrl] = useState<string | null>(null);
  const [offerDialogChoiceId, setOfferDialogChoiceId] = useState("");
  const [pendingOfferId, setPendingOfferId] = useState("");
  const [subscriptionSessionId, setSubscriptionSessionId] = useState<string | null>(null);
  const [subscriptionBundleSessionId, setSubscriptionBundleSessionId] = useState<string | null>(null);
  const [subscriptionPlanId, setSubscriptionPlanId] = useState<string | null>(null);
  const [subscriptionBookingContext, setSubscriptionBookingContext] = useState<SubscriptionBookingContext | null>(null);
  const [subscriptionSelections, setSubscriptionSelections] = useState<Array<{ type: "SERVICE"; service_id: string; quantity: number }>>([]);
  const [barberMode, setBarberMode] = useState<BarberMode>("");
  const [barberId, setBarberId] = useState("");
  const [localDate, setLocalDate] = useState("");
  const [startsAt, setStartsAt] = useState("");
  const [dependents, setDependents] = useState<CustomerDependent[]>([]);
  const [attendeeDependentId, setAttendeeDependentId] = useState("");
  const [walkinQueueHoldId, setWalkinQueueHoldId] = useState<string | null>(null);
  const [bookingHold, setBookingHold] = useState<BookingHold | null>(null);
  const [holdSeconds, setHoldSeconds] = useState(0);
  const holdRequestKeyRef = useRef("");
  useEffect(() => { if (supabase && context && customer) void listCustomerDependents(supabase, context.organization.id, customer.id).then(setDependents).catch(() => setDependents([])); }, [context, customer, supabase]);
  // A vaga escolhida na fila pública sobrevive à seleção do serviço após login.
  // O cliente ainda pode substituí-la explicitamente nos passos 2/3.
  const queuePresetRef = useRef<{ barberId: string; startsAt: string } | null>(null);
  const [slots, setSlots] = useState<AvailableSlot[]>([]);
  const [dateAvailableSlots, setDateAvailableSlots] = useState<AvailableDateOption[]>([]);
  const [availableDates, setAvailableDates] = useState<string[]>([]);
  const [availableDatesLoading, setAvailableDatesLoading] = useState(false);
  const [availableDatesError, setAvailableDatesError] = useState("");
  const [dateSlotsLoading, setDateSlotsLoading] = useState(false);
  const [dateSlotsError, setDateSlotsError] = useState("");
  const [availabilityRetry, setAvailabilityRetry] = useState(0);
  const [slotsLoading, setSlotsLoading] = useState(false);
  const [slotsError, setSlotsError] = useState("");
  const [accepted, setAccepted] = useState(false);
  const [whatsappAccepted, setWhatsappAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [restored, setRestored] = useState(false);
  const [bookingPlanChoices, setBookingPlanChoices] = useState<BookingPlanChoice[]>([]);
  const [bookingPlanChoiceMode, setBookingPlanChoiceMode] = useState<"checking" | "choose" | "single" | "error">("checking");
  const [bookingPlanChoiceError, setBookingPlanChoiceError] = useState("");
  const dialogRef = useRef<HTMLDialogElement>(null);
  const dialogBodyRef = useRef<HTMLDivElement>(null);
  const stepHeadingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (!context || !slug) return;
    const query = new URLSearchParams(window.location.search);
    if (query.has("subscriptionBundleSession") || query.has("subscriptionSession") || !supabase || !customer || !user) {
      queueMicrotask(() => setBookingPlanChoiceMode("single"));
      return;
    }
    let active = true;
    queueMicrotask(() => setBookingPlanChoiceMode("checking"));
    void Promise.all([
      supabase.from("customer_subscriptions")
        .select("id,contract_accepted_at,plan:subscription_plans(name)")
        .eq("organization_id", context.organization.id)
        .eq("customer_id", customer.id)
        .eq("status", "ACTIVE"),
      supabase.from("project_engagements")
        .select("id,accepted_at,project:projects(name),package:project_packages(name)")
        .eq("organization_id", context.organization.id)
        .eq("customer_id", customer.id)
        .eq("status", "ACTIVE"),
    ]).then(([subscriptionResult, projectResult]) => {
      if (!active) return;
      if (subscriptionResult.error || projectResult.error) {
        setBookingPlanChoiceError("Não foi possível verificar seus planos ativos. Tente novamente ou escolha um agendamento avulso.");
        setBookingPlanChoiceMode("error");
        return;
      }
      const subscriptionChoices = (subscriptionResult.data ?? []).filter((item) => item.contract_accepted_at).map((item) => {
        const plan = item.plan as { name: string } | { name: string }[] | null;
        const planName = Array.isArray(plan) ? plan[0]?.name : plan?.name;
        return { id: item.id, label: planName ?? "Plano de assinatura", kind: "subscription" as const };
      });
      const projectChoices = (projectResult.data ?? []).filter((item) => item.accepted_at).map((item) => {
        const project = item.project as { name: string } | { name: string }[] | null;
        const pkg = item.package as { name: string } | { name: string }[] | null;
        const projectName = Array.isArray(project) ? project[0]?.name : project?.name;
        const packageName = Array.isArray(pkg) ? pkg[0]?.name : pkg?.name;
        return { id: item.id, label: [projectName, packageName].filter(Boolean).join(" · ") || "Plano de projeto", kind: "project" as const };
      });
      const choices = [...subscriptionChoices, ...projectChoices];
      setBookingPlanChoices(choices);
      setBookingPlanChoiceMode(choices.length ? "choose" : "single");
    }).catch(() => {
      if (active) {
        setBookingPlanChoiceError("Não foi possível verificar seus planos ativos. Tente novamente ou escolha um agendamento avulso.");
        setBookingPlanChoiceMode("error");
      }
    });
    return () => { active = false; };
  }, [context, customer, slug, supabase, user]);

  const isBundleSubscriptionBooking = Boolean(subscriptionBundleSessionId && subscriptionSelections.length);
  const isSubscriptionBooking = Boolean((subscriptionSessionId || subscriptionBundleSessionId) && subscriptionSelections.length);
  const isFreeSubscriptionBooking = Boolean(isSubscriptionBooking && subscriptionBookingContext?.scheduling_mode === "FREE");
  const subscriptionChoice = useMemo<CatalogChoice | null>(() => {
    const service = subscriptionBookingContext?.services[0];
    const publicService = service ? context?.services.find((item) => item.id === service.id) : null;
    return service ? {
      id: service.id,
      kind: "SERVICE",
      name: service.name,
      description: service.description,
      externalLink: publicService?.external_link ?? null,
      priceCents: service.price_cents,
      durationMinutes: service.duration_minutes,
      audiences: [],
    } : null;
  }, [context, subscriptionBookingContext]);
  const baseChoice = useMemo(() => choices.find((item) => item.id === choiceId)
    ?? (isSubscriptionBooking && subscriptionChoice?.id === choiceId ? subscriptionChoice : null),
  [choiceId, choices, isSubscriptionBooking, subscriptionChoice]);
  const selectedOffer = baseChoice?.offers?.find((offer) => offer.id === selectedOfferId) ?? null;
  const selectedOfferName = selectedOffer?.name?.trim() || (selectedOffer ? `Oferta ${(baseChoice?.offers ?? []).findIndex((offer) => offer.id === selectedOffer.id) + 1}` : "");
  const choice = useMemo(() => baseChoice && selectedOffer
    ? { ...baseChoice, name: `${baseChoice.name} — ${selectedOfferName}`, description: selectedOffer.description, priceCents: selectedOffer.priceCents, durationMinutes: selectedOffer.durationMinutes, offerId: selectedOffer.id }
    : baseChoice, [baseChoice, selectedOffer, selectedOfferName]);
  const offerDialogChoice = choices.find((item) => item.id === offerDialogChoiceId && item.kind === "SERVICE") ?? null;
  const serviceExternalLink = choice?.kind === "SERVICE"
    && (!baseChoice?.offers?.length || Boolean(selectedOffer))
    ? safeExternalLink(choice.externalLink)
    : null;
  const currentSelections = useCallback(() => subscriptionSelections.length ? subscriptionSelections : choice ? bookingSelection(choice) : [], [choice, subscriptionSelections]);
  const dateCandidates = useMemo(() => {
    if (!context || !isFreeSubscriptionBooking) return dates;
    const today = localToday(context.organization.timezone);
    return dates.filter((date) => date.slice(0, 7) === today.slice(0, 7)
      && date >= today
      && date >= (subscriptionBookingContext?.available_from ?? today));
  }, [context, dates, isFreeSubscriptionBooking, subscriptionBookingContext?.available_from]);
  const resetBookingHold = useCallback((options?: { clearSlot?: boolean; refreshAvailability?: boolean }) => {
    setBookingHold(null);
    setAccepted(false);
    holdRequestKeyRef.current = "";
    if (options?.clearSlot) setStartsAt("");
    if (options?.refreshAvailability) setAvailabilityRetry((current) => current + 1);
    if (slug && user && customer) {
      window.sessionStorage.removeItem(bookingHoldStorageKey(slug, user.id, customer.id));
    }
  }, [customer, slug, user]);

  useEffect(() => {
    if (!slug) return;
    const query = new URLSearchParams(window.location.search);
    const barber = query.get("barbeiro");
    const starts = query.get("horario");
    const stored = window.sessionStorage.getItem(holdStorageKey);
    const bookingStorageKey = user && customer
      ? bookingHoldStorageKey(slug, user.id, customer.id)
      : null;
    const storedBookingHold = bookingStorageKey
      ? window.sessionStorage.getItem(bookingStorageKey)
      : null;
    queueMicrotask(() => {
      if (barber) {
        queuePresetRef.current = starts && !Number.isNaN(new Date(starts).getTime())
          ? { barberId: barber, startsAt: starts }
          : null;
        setBarberMode("SPECIFIC");
        setBarberId(barber);
      }
      if (starts && !Number.isNaN(new Date(starts).getTime())) {
        setStartsAt(starts);
        setLocalDate(starts.slice(0, 10));
      }
      if (stored) {
        try {
          const hold = JSON.parse(stored) as { id?: string; expiresAt?: string };
          if (hold.id && hold.expiresAt && new Date(hold.expiresAt) > new Date()) setWalkinQueueHoldId(hold.id);
        } catch {
          window.sessionStorage.removeItem(holdStorageKey);
        }
      }
      if (storedBookingHold) {
        try {
          const hold = JSON.parse(storedBookingHold) as BookingHold;
          if (hold.status === "HELD" && hold.expires_at && new Date(hold.expires_at) > new Date()) {
            setBookingHold(hold);
            setStep(4);
          } else {
            window.sessionStorage.removeItem(bookingStorageKey!);
          }
        } catch {
          window.sessionStorage.removeItem(bookingStorageKey!);
        }
      }
    });
  }, [customer, slug, user]);

  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    const bundleSessionId = query.get("subscriptionBundleSession");
    const sessionId = query.get("subscriptionSession");
    if (!bundleSessionId && !sessionId) return;
    queueMicrotask(() => {
      setSubscriptionBundleSessionId(bundleSessionId);
      setSubscriptionSessionId(sessionId);
    });
    if (!supabase || !context || !customer) return;
    let active = true;
    if (bundleSessionId) {
      void Promise.resolve(supabase.rpc("get_customer_subscription_bundle_booking_context", {
        p_organization_id: context.organization.id,
        p_customer_id: customer.id,
        p_session_id: bundleSessionId,
      })).then(({ data, error }) => {
        const booking = data as SubscriptionBookingContext | null;
        if (error || !booking?.plan_id || !booking.services?.length) throw new Error(error?.message ?? "Sessão do plano indisponível para agendamento.");
        if (!active) return;
        setSubscriptionBookingContext(booking);
        setSubscriptionBundleSessionId(bundleSessionId);
        setSubscriptionSessionId(null);
        setSubscriptionPlanId(booking.plan_id);
        setSubscriptionSelections(booking.services.map((service) => ({ type: "SERVICE" as const, service_id: service.id, quantity: 1 })));
        const firstService = context.services.find((service) => service.id === booking.services[0].id);
        setSelectedAudience(firstService?.audiences?.[0] ?? bookingAudiences[0]?.audience_key ?? null);
        setChoiceId(booking.services[0].id);
        setSelectedOfferId("");
        setBarberMode("SPECIFIC");
        setBarberId("");
        setLocalDate("");
        setStartsAt("");
        setStep(2);
      }).catch((cause: unknown) => { if (active) setError(cause instanceof Error ? cause.message : "Sessão do plano indisponível para agendamento."); });
      return () => { active = false; };
    }
    void Promise.resolve(supabase.rpc("get_customer_subscription_booking_context", {
      p_organization_id: context.organization.id,
      p_customer_id: customer.id,
      p_subscription_session_id: sessionId,
    })).then(({ data, error }) => {
      const booking = data as SubscriptionBookingContext | null;
      if (error || !booking?.plan_id || !booking.services?.length) throw new Error("Sessão de assinatura indisponível.");
      if (!active) return;
      setSubscriptionBookingContext(booking);
      setSubscriptionSessionId(sessionId);
      setSubscriptionBundleSessionId(null);
      setSubscriptionPlanId(booking.plan_id);
      setSubscriptionSelections(booking.services.map((service) => ({ type: "SERVICE" as const, service_id: service.id, quantity: 1 })));
      const firstService = context.services.find((service) => service.id === booking.services[0].id);
      setSelectedAudience(firstService?.audiences?.[0] ?? bookingAudiences[0]?.audience_key ?? null);
      setChoiceId(booking.services[0].id);
      setSelectedOfferId("");
      setStep(2);
    }).catch((cause: unknown) => { if (active) setError(cause instanceof Error ? cause.message : "Sessão de assinatura indisponível."); });
    return () => { active = false; };
  }, [bookingAudiences, context, customer, supabase]);
  const compatibleBarbers = useMemo(() => {
    const bookingBarbers = isSubscriptionBooking && subscriptionBookingContext
      ? subscriptionBookingContext.barbers
      : context?.barbers ?? [];
    if (!context || (!choice && !isSubscriptionBooking)) return bookingBarbers;
    const requiredServices = isSubscriptionBooking
      ? subscriptionSelections.map((selection) => selection.service_id)
      : choice ? serviceIdsForChoice(context, choice) : [];
    return bookingBarbers.filter((item) =>
      barberSupportsServices(requiredServices, item.service_ids)
      && (!choice || choice.kind !== "PACKAGE" || item.package_ids === undefined || item.package_ids.includes(choice.id))
      && (!isSubscriptionBooking || !subscriptionPlanId || item.subscription_plan_ids === undefined || item.subscription_plan_ids.includes(subscriptionPlanId))
    );
  }, [choice, context, isSubscriptionBooking, subscriptionBookingContext, subscriptionPlanId, subscriptionSelections]);
  const barber = compatibleBarbers.find((item) => item.id === barberId) ?? null;

  useEffect(() => {
    if (!supabase || !context || !customer) {
      queueMicrotask(() => setWhatsappAccepted(false));
      return;
    }
    let active = true;
    void getCustomerPrivacy(supabase, context.organization.id, customer.id)
      .then((privacy) => {
        if (active) setWhatsappAccepted(privacy.whatsappGranted);
      })
      .catch(() => {
        if (active) setWhatsappAccepted(false);
      });
    return () => { active = false; };
  }, [context, customer, supabase]);

  useEffect(() => {
    if (barberId && !compatibleBarbers.some((item) => item.id === barberId)) {
      queueMicrotask(() => {
        setBarberId("");
        setStartsAt("");
        if (barberMode === "SPECIFIC") setBarberMode("");
      });
    }
  }, [barberId, barberMode, compatibleBarbers]);

  useEffect(() => {
    if (!context || !slug || restored) return;
    queueMicrotask(() => {
      const raw = window.sessionStorage.getItem(draftKey(slug));
      if (raw) {
        try {
          const draft = JSON.parse(raw) as Partial<Draft>;
          if (typeof draft.choiceId === "string") setChoiceId(draft.choiceId);
          if (typeof draft.offerId === "string") setSelectedOfferId(draft.offerId);
          if (typeof draft.audience === "string" && bookingAudiences.some((audience) => audience.audience_key === draft.audience)) setSelectedAudience(draft.audience);
          if (!queuePresetRef.current) {
            if (draft.barberMode === "ANY" || draft.barberMode === "SPECIFIC") setBarberMode(draft.barberMode);
            else if (typeof draft.barberId === "string" && draft.barberId) setBarberMode("SPECIFIC");
            if (typeof draft.barberId === "string") setBarberId(draft.barberId);
          }
          if (typeof draft.localDate === "string") setLocalDate(draft.localDate);
          if (!queuePresetRef.current && typeof draft.startsAt === "string") setStartsAt(draft.startsAt);
          if (typeof draft.step === "number" && draft.step >= 1 && draft.step <= 4) {
            const storedHold = user && customer
              ? window.sessionStorage.getItem(bookingHoldStorageKey(slug, user.id, customer.id))
              : null;
            let hasActiveHold = false;
            if (storedHold) {
              try {
                const hold = JSON.parse(storedHold) as BookingHold;
                hasActiveHold = hold.status === "HELD" && Boolean(hold.expires_at) && new Date(hold.expires_at ?? 0) > new Date();
              } catch {
                window.sessionStorage.removeItem(bookingHoldStorageKey(slug, user!.id, customer!.id));
              }
            }
            setStep(draft.step === 4 && !hasActiveHold ? 3 : draft.step);
          }
        } catch {
          window.sessionStorage.removeItem(draftKey(slug));
        }
      }
      setLocalDate((current) => current || dates[0] || "");
      setRestored(true);
    });
  }, [bookingAudiences, context, customer, dates, restored, slug, user]);

  useEffect(() => {
    if (!slug || !restored) return;
    const draft: Draft = { choiceId, offerId: selectedOfferId || undefined, barberMode, barberId, localDate, startsAt, step, audience: selectedAudience ?? undefined };
    window.sessionStorage.setItem(draftKey(slug), JSON.stringify(draft));
  }, [barberId, barberMode, choiceId, localDate, restored, selectedAudience, selectedOfferId, slug, startsAt, step]);

  useEffect(() => {
    if (!bookingHold?.expires_at || !supabase || !slug) {
      queueMicrotask(() => setHoldSeconds(0));
      return;
    }
    const expiresAt = new Date(bookingHold.expires_at).getTime();
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
      setHoldSeconds(remaining);
      if (remaining > 0) return;
      const expiredId = bookingHold.appointment_id;
      resetBookingHold({ clearSlot: true, refreshAvailability: true });
      setStep(3);
      setError("O tempo para concluir terminou. Escolha o horário novamente.");
      void releaseBookingHold(supabase, expiredId).catch(() => undefined);
    };
    tick();
    const interval = window.setInterval(tick, 1000);
    return () => window.clearInterval(interval);
  }, [bookingHold, resetBookingHold, slug, supabase]);

  useEffect(() => {
    if (!supabase || !context || !slug || !choice || barberMode !== "SPECIFIC" || !barberId || !localDate || (subscriptionBundleSessionId && !customer) || !context.organization.accepting_bookings) {
      queueMicrotask(() => setSlots([]));
      return;
    }
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      setSlotsLoading(true);
      setSlotsError("");
      // Ao converter a vaga da fila em hold de agendamento, o hold da fila é
      // consumido. Não limpe o horário enquanto o novo hold estiver ativo.
      if (!walkinQueueHoldId && !bookingHold) setStartsAt("");
    });
    const loadSlots = subscriptionBundleSessionId
      ? supabase.rpc("get_customer_subscription_bundle_slots", {
          p_organization_id: context.organization.id,
          p_customer_id: customer!.id,
          p_session_id: subscriptionBundleSessionId,
          p_barber_id: barberId,
          p_local_date: localDate,
        }).then(({ data, error }) => {
          if (error) throw new Error(error.message);
          return data as { slots?: AvailableSlot[] } | null;
        })
      : getAvailableSlots(supabase, {
          organizationSlug: slug,
          barberId,
          localDate,
          selections: currentSelections(),
          walkinQueueHoldId,
        });
    void Promise.resolve(loadSlots).then((result) => {
      if (active) setSlots(result?.slots ?? []);
    }).catch((cause: unknown) => {
      if (active) {
        setSlots([]);
        setSlotsError(toClientError(cause, "Não foi possível consultar horários."));
      }
    }).finally(() => {
      if (active) setSlotsLoading(false);
    });
    return () => { active = false; };
  }, [availabilityRetry, barberId, barberMode, bookingHold, choice, context, currentSelections, customer, localDate, slug, subscriptionBundleSessionId, supabase, walkinQueueHoldId]);

  useEffect(() => {
    if (!supabase || !context || !slug || !choice || barberMode !== "ANY" || !localDate || !context.organization.accepting_bookings) {
      queueMicrotask(() => {
        setDateAvailableSlots([]);
        setDateSlotsLoading(false);
        setDateSlotsError("");
      });
      return;
    }
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      setDateSlotsLoading(true);
      setDateSlotsError("");
    });
    void getAvailableSlotsForDate(supabase, {
      organizationSlug: slug,
      localDate,
      selections: currentSelections(),
    }).then((result) => {
      if (active) setDateAvailableSlots(result?.options ?? []);
    }).catch((cause: unknown) => {
      if (active) {
        setDateAvailableSlots([]);
        setDateSlotsError(toClientError(cause, "Não foi possível consultar horários."));
      }
    }).finally(() => {
      if (active) setDateSlotsLoading(false);
    });
    return () => { active = false; };
  }, [availabilityRetry, barberMode, choice, context, currentSelections, localDate, slug, supabase]);

  useEffect(() => {
    if (!supabase || !context || !slug || !choice || !barberMode || (barberMode === "SPECIFIC" && !barberId)
      || !context.organization.accepting_bookings || (subscriptionBundleSessionId && !customer) || !dateCandidates.length) {
      setAvailableDates([]);
      setAvailableDatesLoading(false);
      setAvailableDatesError("");
      return;
    }

    let active = true;
    setAvailableDatesLoading(true);
    setAvailableDatesError("");
    void getAvailableBookingDates(supabase, {
      organizationSlug: slug,
      barberId: barberMode === "SPECIFIC" ? barberId : null,
      localDates: dateCandidates,
      selections: currentSelections(),
      organizationId: subscriptionBundleSessionId ? context.organization.id : null,
      customerId: subscriptionBundleSessionId ? customer?.id : null,
      subscriptionBundleSessionId,
      walkinQueueHoldId: barberMode === "SPECIFIC" ? walkinQueueHoldId : null,
    }).then((result) => {
      if (!active) return;
      setAvailableDates(result);
      setLocalDate((current) => result.includes(current) ? current : result[0] ?? "");
    }).catch((cause: unknown) => {
      if (!active) return;
      setAvailableDates([]);
      setAvailableDatesError(toClientError(cause, "Não foi possível consultar os dias disponíveis."));
    }).finally(() => {
      if (active) setAvailableDatesLoading(false);
    });

    return () => { active = false; };
  }, [availabilityRetry, barberId, barberMode, choice, context, currentSelections, customer, dateCandidates, slug, subscriptionBundleSessionId, supabase, walkinQueueHoldId]);

  useEffect(() => {
    if (!context?.organization.accepting_bookings) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (typeof dialog.showModal === "function") {
      if (dialog.open) dialog.close();
      dialog.showModal();
    } else {
      dialog.setAttribute("open", "");
    }
    window.requestAnimationFrame(() => stepHeadingRef.current?.focus());
    return () => {
      if (typeof dialog.close === "function" && dialog.open) dialog.close();
    };
  }, [context?.organization.accepting_bookings]);

  useEffect(() => {
    if (!restored) return;
    if (dialogBodyRef.current) dialogBodyRef.current.scrollTop = 0;
    window.requestAnimationFrame(() => stepHeadingRef.current?.focus());
  }, [restored, step]);

  if (!context || !slug) return null;
  if (bookingPlanChoiceMode === "checking") return <div className={styles.planChoiceState} role="status">Verificando planos ativos…</div>;
  if (bookingPlanChoiceMode === "error") return <div className={styles.planChoiceLayer} role="presentation">
    <section className={styles.planChoice} role="alertdialog" aria-modal="true" aria-labelledby="booking-plan-error-title">
      <span className={styles.choiceKind}>Agendamento</span>
      <h1 id="booking-plan-error-title">Verificação pendente</h1>
      <p>{bookingPlanChoiceError}</p>
      <button className={styles.primaryButton} type="button" onClick={() => window.location.reload()}>Tentar novamente</button>
      <button className={styles.secondaryButton} type="button" onClick={() => setBookingPlanChoiceMode("single")}>Continuar com sessão avulsa</button>
    </section>
  </div>;
  if (bookingPlanChoiceMode === "choose") return <div className={styles.planChoiceLayer} role="presentation">
    <section className={styles.planChoice} role="dialog" aria-modal="true" aria-labelledby="booking-plan-choice-title">
      <span className={styles.choiceKind}>Agendamento</span>
      <h1 id="booking-plan-choice-title">Como deseja agendar?</h1>
      <p>Escolha uma sessão de um plano ativo ou faça um agendamento avulso.</p>
      <div className={styles.planChoiceOptions}>
        {bookingPlanChoices.map((choice) => <button key={`${choice.kind}-${choice.id}`} type="button" onClick={() => {
          const destination = new URLSearchParams({ barbearia: slug, aba: "agenda" });
          router.push(`/cliente/assinaturas/meus-planos/${encodeURIComponent(choice.id)}?${destination.toString()}`);
        }}>
          <strong>{choice.kind === "project" ? "Sessão do plano" : "Sessão da assinatura"}</strong><span>{choice.label}</span>
        </button>)}
      </div>
      <button className={styles.primaryButton} type="button" onClick={() => setBookingPlanChoiceMode("single")}>Agendar sessão avulsa</button>
    </section>
  </div>;
  const organization = context.organization;
  const tenantSlug = slug;
  const visibleDates = availableDatesLoading || availableDatesError
    ? []
    : dateCandidates.filter((date) => availableDates.includes(date));
  const canContinue = step === 1
    ? Boolean(choice && (choice.kind !== "SERVICE" || (choice.offers?.length ?? 0) < 2 || selectedOffer))
    : step === 2
      ? Boolean(choice && (barberMode === "ANY" || (barberMode === "SPECIFIC" && barber)))
      : step === 3
        ? Boolean(choice && barber && startsAt)
        : false;
  const visibleSlots: Array<AvailableSlot | AvailableDateOption> = barberMode === "ANY" ? dateAvailableSlots : slots;
  const groupedSlots = visibleSlots.reduce<Array<{ label: string; slots: Array<AvailableSlot | AvailableDateOption> }>>((groups, slot) => {
    const label = periodLabel(slot.starts_at, organization.timezone);
    const group = groups.find((item) => item.label === label);
    if (group) group.slots.push(slot);
    else groups.push({ label, slots: [slot] });
    return groups;
  }, []);

  function resetBookingAfterChoice() {
    if (queuePresetRef.current) return;
    setBarberMode("");
    setBarberId("");
    setStartsAt("");
    holdRequestKeyRef.current = "";
  }

  function selectDate(date: string) {
    setLocalDate(date);
    setStartsAt("");
    holdRequestKeyRef.current = "";
    if (barberMode === "ANY") setBarberId("");
  }

  async function protectBookingForReview(selection?: { barberId: string; startsAt: string }) {
    const selectedBarber = compatibleBarbers.find((item) => item.id === (selection?.barberId ?? barberId)) ?? null;
    const selectedStartsAt = selection?.startsAt ?? startsAt;
    if (!supabase || !choice || !selectedBarber || !selectedStartsAt || !user || !customer) return;
    if (customer.auth_user_id !== user.id) {
      setError("Sua conta de cliente não corresponde a este estabelecimento.");
      return;
    }
    setBusy(true);
    setError("");
    const requestKey = holdRequestKeyRef.current || crypto.randomUUID();
    holdRequestKeyRef.current = requestKey;
    try {
      if (subscriptionBundleSessionId) {
        const { data, error: bookingError } = await supabase.rpc("book_customer_subscription_bundle_session", {
          p_organization_id: organization.id,
          p_customer_id: customer.id,
          p_session_id: subscriptionBundleSessionId,
          p_barber_id: selectedBarber.id,
          p_starts_at: selectedStartsAt,
          p_attendee_dependent_id: attendeeDependentId || null,
        });
        if (bookingError) throw bookingError;
        resetBookingHold();
        window.sessionStorage.removeItem(draftKey(tenantSlug));
        router.push(`/cliente/reservas?barbearia=${encodeURIComponent(tenantSlug)}&appointment_id=${String((data as { appointment_id?: string }).appointment_id ?? "")}`);
        return;
      }
      if (subscriptionSessionId) {
        const { data, error: bookingError } = await supabase.rpc("book_customer_subscription_session", {
          p_organization_id: organization.id,
          p_customer_id: customer.id,
          p_subscription_session_id: subscriptionSessionId,
          p_barber_id: selectedBarber.id,
          p_starts_at: selectedStartsAt,
          p_attendee_dependent_id: attendeeDependentId || null,
        });
        if (bookingError) throw bookingError;
        resetBookingHold();
        window.sessionStorage.removeItem(draftKey(tenantSlug));
        router.push(`/cliente/reservas?barbearia=${encodeURIComponent(tenantSlug)}&appointment_id=${String((data as { appointment_id?: string }).appointment_id ?? "")}`);
        return;
      }
      const hold = await acquireBookingHold(supabase, {
        organizationId: organization.id,
        customerId: customer.id,
        barberId: selectedBarber.id,
        startsAt: selectedStartsAt,
        selections: currentSelections(),
        idempotencyKey: requestKey,
        walkinQueueHoldId,
        attendeeDependentId: attendeeDependentId || null,
      });
      if (hold.status === "CONFIRMED") {
        window.sessionStorage.removeItem(holdStorageKey);
        setWalkinQueueHoldId(null);
        window.sessionStorage.removeItem(draftKey(tenantSlug));
        router.push(`/cliente/reservas?barbearia=${encodeURIComponent(tenantSlug)}&appointment_id=${hold.appointment_id}`);
        return;
      }
      if (!hold.expires_at) throw new Error("appointment hold expired");
      setBookingHold(hold);
      window.sessionStorage.setItem(
        bookingHoldStorageKey(tenantSlug, user.id, customer.id),
        JSON.stringify(hold),
      );
      window.sessionStorage.removeItem(holdStorageKey);
      setWalkinQueueHoldId(null);
      setStep(4);
    } catch (cause: unknown) {
      const errorKind = bookingErrorKind(cause);
      const clientError = toClientError(cause, "Não foi possível proteger horário.");
      if (errorKind === "OUTSIDE_SCHEDULE") {
        setError("");
        showManagerError(APPOINTMENT_SCHEDULE_CONFLICT_MESSAGE, {
          title: "Horário indisponível",
          action: {
            label: "Escolher outro horário",
            onClick: () => {
              window.sessionStorage.removeItem(holdStorageKey);
              setWalkinQueueHoldId(null);
              resetBookingHold({ clearSlot: true, refreshAvailability: true });
              setStep(3);
            },
          },
        });
      } else {
        setError(clientError);
      }
      if (errorKind === "CONFLICT" || errorKind === "EXPIRED") {
        window.sessionStorage.removeItem(holdStorageKey);
        setWalkinQueueHoldId(null);
        resetBookingHold({ clearSlot: true, refreshAvailability: true });
        setStep(3);
      }
    } finally {
      setBusy(false);
    }
  }

  async function confirmBooking() {
    if (!supabase || !user || !customer || !accepted) return;
    if (!isSubscriptionBooking && !bookingHold) return;
    setBusy(true);
    setError("");
    try {
      if (barber && startsAt && subscriptionBundleSessionId) {
        const { data, error: bookingError } = await supabase.rpc("book_customer_subscription_bundle_session", {
          p_organization_id: organization.id,
          p_customer_id: customer.id,
          p_session_id: subscriptionBundleSessionId,
          p_barber_id: barber.id,
          p_starts_at: startsAt,
          p_attendee_dependent_id: attendeeDependentId || null,
        });
        if (bookingError) throw bookingError;
        resetBookingHold();
        window.sessionStorage.removeItem(draftKey(tenantSlug));
        router.push(`/cliente/reservas?barbearia=${encodeURIComponent(tenantSlug)}&appointment_id=${String((data as { appointment_id?: string }).appointment_id ?? "")}`);
        return;
      }
      if (barber && startsAt && subscriptionSessionId) {
        const { data, error: bookingError } = await supabase.rpc("book_customer_subscription_session", {
          p_organization_id: organization.id,
          p_customer_id: customer.id,
          p_subscription_session_id: subscriptionSessionId,
          p_barber_id: barber.id,
          p_starts_at: startsAt,
          p_attendee_dependent_id: attendeeDependentId || null,
        });
        if (bookingError) throw bookingError;
        resetBookingHold();
        window.sessionStorage.removeItem(draftKey(tenantSlug));
        router.push(`/cliente/reservas?barbearia=${encodeURIComponent(tenantSlug)}&appointment_id=${String((data as { appointment_id?: string }).appointment_id ?? "")}`);
        return;
      }
      if (!bookingHold) return;
      const confirmed = await confirmBookingHold(supabase, bookingHold.appointment_id);
      if (confirmed.status === "EXPIRED") throw new Error("appointment hold expired");
      resetBookingHold();
      window.sessionStorage.removeItem(draftKey(tenantSlug));
      router.push(`/cliente/reservas?barbearia=${encodeURIComponent(tenantSlug)}&appointment_id=${confirmed.appointment_id}`);
    } catch (cause: unknown) {
      const errorKind = bookingErrorKind(cause);
      const clientError = toClientError(cause, "Não foi possível concluir reserva.");
      if (errorKind === "OUTSIDE_SCHEDULE") {
        setError("");
        showManagerError(APPOINTMENT_SCHEDULE_CONFLICT_MESSAGE, {
          title: "Horário indisponível",
          action: {
            label: "Escolher outro horário",
            onClick: () => {
              setStep(3);
              setStartsAt("");
              releaseReviewHold(() => setAvailabilityRetry((current) => current + 1));
            },
          },
        });
      } else {
        setError(clientError);
      }
      if (errorKind === "EXPIRED" || errorKind === "CONFLICT") {
        resetBookingHold({ clearSlot: true, refreshAvailability: true });
        setStep(3);
      }
    } finally {
      setBusy(false);
    }
  }

  function releaseReviewHold(onSettled?: () => void) {
    const currentHold = bookingHold;
    resetBookingHold();
    if (!supabase || !currentHold) {
      onSettled?.();
      return;
    }
    void releaseBookingHold(supabase, currentHold.appointment_id)
      .catch(() => undefined)
      .finally(onSettled);
  }

  function backFromCurrentStep() {
    setError("");
    if (step !== 4) {
      setStep((current) => current - 1);
      return;
    }
    releaseReviewHold(() => setAvailabilityRetry((current) => current + 1));
    setStep(3);
  }

  function exitBooking() {
    releaseReviewHold();
    window.sessionStorage.removeItem(draftKey(tenantSlug));
    router.push(exitHref);
  }

  if (!organization.accepting_bookings) {
    return (
      <section className={styles.bookingBlocked}>
        <Clock3 size={28} aria-hidden="true" />
        <span>Agenda temporariamente pausada</span>
        <h1>{organization.name} não aceita novas reservas agora.</h1>
        <p>Reservas existentes continuam disponíveis em “Reservas”. Tente novamente depois.</p>
      </section>
    );
  }

  const stepTitle = step === 1
    ? entry?.product_key === "le-gras"
      ? "Escolha o Serviço"
      : `Escolha ${vocabulary.serviceArticle === "a" ? "a" : "o"} ${vocabulary.service}`
    : step === 2
      ? "Quem vai cuidar de você?"
      : step === 3
        ? "Quando fica melhor?"
        : "Revise e agende";
  const stepDescription = step === 1
    ? ""
    : step === 2
      ? `Escolha um ${vocabulary.professional} ou deixe o sistema encontrar o primeiro horário livre.`
      : step === 3
        ? "Selecione a data e um horário ainda disponível."
        : "Confira os dados e confirme. O pagamento será feito no atendimento.";
  const exitHref = `/cliente?barbearia=${encodeURIComponent(tenantSlug)}`;
  const bookingReturnParams = new URLSearchParams({ barbearia: tenantSlug });
  if (subscriptionSessionId) bookingReturnParams.set("subscriptionSession", subscriptionSessionId);
  if (subscriptionBundleSessionId) bookingReturnParams.set("subscriptionBundleSession", subscriptionBundleSessionId);
  if (barberId) bookingReturnParams.set("barbeiro", barberId);
  if (startsAt) bookingReturnParams.set("horario", startsAt);
  const bookingAuthNext = `/cliente/agendar?${bookingReturnParams.toString()}`;
  const bookingAuthHref = `/cliente/entrar?${new URLSearchParams({ barbearia: tenantSlug, next: bookingAuthNext }).toString()}`;

  return (
    <dialog
      ref={dialogRef}
      open
      className={`${styles.bookingDialog} ${externalLinkUrl ? styles.bookingDialogExternalLink : ""}`}
      aria-modal="true"
      aria-labelledby="booking-step-title"
      aria-describedby={stepDescription ? "booking-step-description" : undefined}
      onCancel={(event) => {
        event.preventDefault();
        void exitBooking();
      }}
    >
      <header className={styles.bookingDialogHeader}>
        <div className={styles.bookingContext}>
          <span>{organization.name}</span>
          <span>Etapa {step} de 4</span>
          <button type="button" className={styles.bookingClose} aria-label="Fechar agendamento" disabled={busy} onClick={() => void exitBooking()}>
            <X size={20} aria-hidden="true" />
          </button>
        </div>
        <h1 ref={stepHeadingRef} tabIndex={-1} id="booking-step-title">{stepTitle}</h1>
        {stepDescription && <p id="booking-step-description">{stepDescription}</p>}
        <ol className={styles.steps} aria-label={`Etapa ${step} de 4`}>
          {bookingSteps.map((label, index) => {
            const itemStep = index + 1;
            return (
              <li
                key={label}
                aria-current={step === itemStep ? "step" : undefined}
                className={step === itemStep ? styles.current : step > itemStep ? styles.done : undefined}
              >
                <span>{step > itemStep ? <Check size={14} aria-hidden="true" /> : itemStep}</span>
                {label}
              </li>
            );
          })}
        </ol>
      </header>

      <div ref={dialogBodyRef} className={styles.bookingDialogBody}>
        {step > 1 && step < 4 && choice && (
          <div className={styles.selectionStrip}>
            {entry?.product_key === "le-gras" ? <Camera size={18} aria-hidden="true" /> : <Scissors size={18} aria-hidden="true" />}
            <span><strong>{isSubscriptionBooking ? `${vocabulary.servicesLabel} do plano completo` : choice.name}</strong></span>
            <b>{isSubscriptionBooking ? "Incluída no plano" : formatMoney(choice.priceCents, organization.currency)}</b>
          </div>
        )}

        {step === 1 && (
          <section className={styles.bookingStep} aria-label={`Escolher ${vocabulary.service}`}>
            <div className={styles.audienceFilter} role="tablist" aria-label={`Público ${vocabulary.organizationPhrase}`}>
              <span>Para quem é {vocabulary.serviceArticle} {vocabulary.service}?</span>
              {bookingAudiences.map(({ audience_key: audience }) => (
                <button
                  type="button"
                  key={audience}
                  role="tab"
                  aria-selected={selectedAudience === audience}
                  className={selectedAudience === audience ? styles.selected : undefined}
                  onClick={() => {
                    setSelectedAudience(audience);
                    setChoiceId("");
                    setSelectedOfferId("");
                    resetBookingAfterChoice();
                  }}
                >
                  {audienceLabel(audience, bookingAudiences)}
                </button>
              ))}
            </div>
            {!selectedAudience ? (
              <p className={styles.empty}>Escolha o público para ver {vocabulary.services} e pacotes.</p>
            ) : !choices.length ? (
              <p className={styles.empty}>Nenhum item disponível para este público.</p>
            ) : (
              <>
                <div className={styles.cards}>
                  {choices.map((item) => {
                    const selected = item.id === choiceId;
                    const itemHasOffers = item.kind === "SERVICE" && (item.offers?.length ?? 0) > 1;
                    return (
                      <button
                        type="button"
                        key={`${item.kind}-${item.id}`}
                        className={selected ? styles.selected : undefined}
                        aria-pressed={selected}
                        onClick={() => {
                          resetBookingAfterChoice();
                          setChoiceId(item.id);
                          setSelectedOfferId(itemHasOffers ? "" : item.offers?.[0]?.id ?? "");
                          if (itemHasOffers) {
                            setPendingOfferId("");
                            setOfferDialogChoiceId(item.id);
                          } else setOfferDialogChoiceId("");
                        }}
                      >
                        {item.kind === "PACKAGE" && <span className={styles.choiceKind}>Pacote</span>}
                        <strong>{item.name}</strong>
                        <small>{itemHasOffers ? `${item.offers?.length} ofertas disponíveis. Escolha uma para continuar.` : item.description || `Detalhes informados ${vocabulary.byOrganization}.`}</small>
                        <span className={styles.choiceMeta}><Clock3 size={14} aria-hidden="true" /> {item.durationMinutes} min <b>{formatMoney(item.priceCents, organization.currency)}</b></span>
                        {selected && <i><Check size={15} aria-hidden="true" /></i>}
                      </button>
                    );
                  })}
                </div>
                {serviceExternalLink && <button type="button" className={styles.bookingLinkTrigger} onClick={() => setExternalLinkUrl(serviceExternalLink)}><ExternalLink size={16} aria-hidden="true" /> Ver informações do serviço</button>}
              </>
            )}
          </section>
        )}

        {step === 2 && choice && (
          <section className={styles.bookingStep} aria-label={`Escolher ${vocabulary.professional}`}>
            {!compatibleBarbers.length ? (
              <p className={styles.empty}>Nenhum profissional habilitado para esta seleção.</p>
            ) : (
              <>
                {!isBundleSubscriptionBooking && <button
                  type="button"
                  className={`${styles.anyBarber} ${barberMode === "ANY" ? styles.selected : ""}`}
                  aria-pressed={barberMode === "ANY"}
                  onClick={() => {
                    queuePresetRef.current = null;
                    setBarberMode("ANY");
                    setBarberId("");
                    setStartsAt("");
                    holdRequestKeyRef.current = "";
                  }}
                >
                  <span><Clock3 size={22} aria-hidden="true" /></span>
                  <span><strong>Escolher Horário Primeiro</strong></span>
                  {barberMode === "ANY" && <Check size={20} aria-hidden="true" />}
                </button>}
                <div className={styles.choiceDivider}><span>ou escolher por {vocabulary.professional} primeiro</span></div>
                <div className={styles.barbers}>
                  {compatibleBarbers.map((item) => {
                    const selected = barberMode === "SPECIFIC" && barberId === item.id;
                    return (
                      <button
                        type="button"
                        key={item.id}
                        aria-pressed={selected}
                        className={selected ? styles.selected : undefined}
                        onClick={() => {
                          queuePresetRef.current = null;
                          setBarberMode("SPECIFIC");
                          setBarberId(item.id);
                          setStartsAt("");
                          holdRequestKeyRef.current = "";
                          if (isSubscriptionBooking) setStep(3);
                        }}
                      >
                        <span>{item.avatar_url ? <Image src={item.avatar_url} alt="" width={42} height={42} sizes="42px" /> : item.name.slice(0, 2).toUpperCase()}</span>
                        <strong>{item.name}</strong>
                        <small>{item.bio || "Profissional da equipe"}</small>
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </section>
        )}

        {step === 3 && choice && barberMode && (
          <section className={styles.bookingStep} aria-label="Escolher data e horário">
            {dependents.length > 0 && <label className={styles.attendeePicker}>Quem será atendido?<select value={attendeeDependentId} onChange={(event) => {
              setAttendeeDependentId(event.target.value);
              holdRequestKeyRef.current = "";
              setError("");
            }}><option value="">Cliente titular</option>{dependents.map((dependent) => <option key={dependent.id} value={dependent.id}>{dependent.full_name}</option>)}</select></label>}
            <div className={styles.scheduleIntro}>
              <CalendarDays size={20} aria-hidden="true" />
              <span>
                <strong>{barberMode === "ANY" ? "Primeiro horário livre" : barber?.name}</strong>
              </span>
            </div>
            <div className={styles.scheduleGroup}>
              <h2>Escolha a data</h2>
              {availableDatesLoading ? (
                <p className={styles.loadingLine} role="status" aria-live="polite"><LoaderCircle className={styles.spin} /> Consultando dias disponíveis…</p>
              ) : availableDatesError ? (
                <div className={styles.availabilityError} role="alert">
                  <span>{availableDatesError}</span>
                  <button type="button" className={styles.secondaryButton} onClick={() => setAvailabilityRetry((current) => current + 1)}>Tentar novamente</button>
                </div>
              ) : visibleDates.length ? (
                <div className={styles.dates}>
                  {visibleDates.map((date) => {
                    const dateParts = bookingDateParts(date);
                    return (
                      <button type="button" key={date} className={localDate === date ? styles.selected : undefined} aria-pressed={localDate === date} onClick={() => selectDate(date)}>
                        <small>{dateParts.weekday}</small>
                        <strong>{dateParts.day}</strong>
                        <span>{dateParts.month}</span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <p className={styles.empty}>Nenhum dia disponível nesta agenda. Escolha outro profissional ou serviço.</p>
              )}
            </div>
            <div className={styles.scheduleGroup}>
              <h2>Escolha o horário</h2>
              {(barberMode === "ANY" ? dateSlotsLoading : slotsLoading) ? (
                <p className={styles.loadingLine} role="status" aria-live="polite"><LoaderCircle className={styles.spin} /> Consultando agenda…</p>
              ) : (barberMode === "ANY" ? dateSlotsError : slotsError) ? (
                <div className={styles.availabilityError} role="alert">
                  <span>{barberMode === "ANY" ? dateSlotsError : slotsError}</span>
                  <button type="button" className={styles.secondaryButton} onClick={() => setAvailabilityRetry((current) => current + 1)}>Tentar novamente</button>
                </div>
              ) : !groupedSlots.length ? (
                <p className={styles.empty}>Nenhum horário disponível nesta data. Escolha outro dia.</p>
              ) : (
                <div className={styles.slotGroups}>
                  {groupedSlots.map((group) => (
                    <section key={group.label} aria-labelledby={`slot-period-${group.label}`}>
                      <h3 id={`slot-period-${group.label}`}>{group.label}</h3>
                      <div className={`${styles.slots} ${barberMode === "ANY" ? styles.slotsWithBarber : ""}`}>
                        {group.slots.map((slot) => {
                          const assignedBarberId = isAvailableDateOption(slot) ? slot.barber_id : barberId;
                          const selected = startsAt === slot.starts_at && barberId === assignedBarberId;
                          return (
                            <button
                              type="button"
                              key={`${assignedBarberId}:${slot.starts_at}`}
                              className={selected ? styles.selected : undefined}
                              aria-pressed={selected}
                              onClick={() => {
                                const selectedBarberId = isAvailableDateOption(slot) ? slot.barber_id : barberId;
                                if (!selectedBarberId) return;
                                setBarberId(selectedBarberId);
                                setStartsAt(slot.starts_at);
                                holdRequestKeyRef.current = "";
                                setError("");
                                if (isSubscriptionBooking || !user || !customer) {
                                  setStep(4);
                                  return;
                                }
                                void protectBookingForReview({ barberId: selectedBarberId, startsAt: slot.starts_at });
                              }}
                            >
                              <strong>{formatSlotTime(slot.starts_at, organization.timezone)}</strong>
                              {isAvailableDateOption(slot) && <span>{slot.barber_name}</span>}
                              {selected && <Check size={15} aria-hidden="true" />}
                            </button>
                          );
                        })}
                      </div>
                    </section>
                  ))}
                </div>
              )}
            </div>
            {barberMode === "ANY" && barber && startsAt && (
              <p className={styles.assignmentNotice} role="status"><Check size={18} aria-hidden="true" /> Seu atendimento será com <strong>{barber.name}</strong>.</p>
            )}
          </section>
        )}

        {step === 4 && choice && barber && startsAt && (
          <div className={styles.reviewGrid}>
            <aside className={styles.summary}>
              <span>Resumo do agendamento</span><h2>{choice.name}</h2>
              <dl><div><dt>Profissional</dt><dd>{barber.name}</dd></div><div><dt>Data e hora</dt><dd>{formatLocalDate(localDate)} · {formatSlotTime(startsAt, organization.timezone)}</dd></div><div><dt>Total</dt><dd>{isSubscriptionBooking ? "Incluída no plano" : formatMoney(choice.priceCents, organization.currency)}</dd></div><div className={styles.due}><dt>{isSubscriptionBooking ? "Cobrança" : "Pagar no atendimento"}</dt><dd>{isSubscriptionBooking ? "Sem cobrança avulsa" : formatMoney(choice.priceCents, organization.currency)}</dd></div></dl>
              <p>{isSubscriptionBooking ? "Esta sessão será vinculada à sua assinatura." : "Sem pagamento antecipado neste momento."}</p>
            </aside>
            <div className={styles.reviewMain}>
              {!user ? <AuthPrompt description="Entre com e-mail para identificar seu cadastro antes de confirmar." /> : (
                <>
                  <section className={styles.panel}>
                    <div className={styles.sectionTitle}><UserRound aria-hidden="true" /><div><h2>Confirme seus dados</h2></div></div>
                    <p className={styles.customerDetails}>{customer?.full_name ?? "Cliente"}<span>{customer?.phone_e164 ?? "Contato não informado"}</span><span>Atendimento para {dependents.find((dependent) => dependent.id === attendeeDependentId)?.full_name ?? "cliente titular"}.</span></p>
                  </section>
                  <label className={styles.policy}><input type="checkbox" checked={accepted} onChange={(event) => setAccepted(event.target.checked)} /><span><ShieldCheck size={17} aria-hidden="true" /> Aceito a política desta reserva. Cancelamentos e alterações seguem o prazo informado {vocabulary.byOrganization}.</span></label>
                  <p className={`${styles.whatsappPreference} ${whatsappAccepted ? "" : styles.whatsappPreferenceOff}`}><ShieldCheck size={17} aria-hidden="true" /> {whatsappAccepted ? "Mensagens de confirmação e lembrete pelo WhatsApp estão ativas. Você pode desativá-las no Perfil." : "Mensagens automáticas pelo WhatsApp estão desativadas no seu Perfil. A reserva continua disponível."}</p>
                  {isSubscriptionBooking ? (
                    <p className={styles.holdNotice} role="status">A sessão do plano será confirmada ao concluir o agendamento.</p>
                  ) : (
                    <p className={styles.holdNotice} role="timer" aria-live="polite"><Clock3 size={18} aria-hidden="true" /> Horário protegido por <strong>{countdownLabel(holdSeconds)}</strong>. Conclua antes do contador terminar.</p>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {error && <div className={styles.errorBox} role="alert"><strong>Reserva não concluída</strong><span>{error}</span></div>}
      </div>

      {offerDialogChoice && <div className={styles.offerDialogLayer} role="presentation"><button className={styles.offerDialogBackdrop} type="button" aria-label="Fechar seleção de ofertas" onClick={() => { setOfferDialogChoiceId(""); setPendingOfferId(""); setChoiceId(""); setSelectedOfferId(""); }} /><section className={styles.offerDialog} role="dialog" aria-modal="true" aria-labelledby="service-offer-title"><span className={styles.choiceKind}>Escolha da oferta</span><h2 id="service-offer-title">{offerDialogChoice.name}</h2><p>Selecione a opção que deseja agendar.</p><div className={styles.offerDialogOptions}>{offerDialogChoice.offers?.map((offer, index) => <label key={offer.id} className={pendingOfferId === offer.id ? styles.offerDialogOptionSelected : styles.offerDialogOption}><input type="radio" name="service-offer" value={offer.id} checked={pendingOfferId === offer.id} onChange={() => setPendingOfferId(offer.id)} /><span><strong>{offer.name?.trim() || `Oferta ${index + 1}`}</strong><small>{offer.description || "Detalhes desta oferta"}</small><em>{offer.durationMinutes} min <b>{formatMoney(offer.priceCents, organization.currency)}</b></em></span></label>)}</div><footer><button type="button" className={styles.secondaryButton} onClick={() => { setOfferDialogChoiceId(""); setPendingOfferId(""); setChoiceId(""); setSelectedOfferId(""); }}>Voltar</button><button type="button" className={styles.primaryButton} disabled={!pendingOfferId} onClick={() => { setSelectedOfferId(pendingOfferId); setOfferDialogChoiceId(""); setPendingOfferId(""); }}>Escolher oferta</button></footer></section></div>}

      <footer className={`${styles.bookingDialogFooter} ${step === 1 && choice ? styles.bookingDialogFooterSelected : ""}`}>
        <span>{choice && <><small>{choice.name}</small>{!subscriptionSessionId && !subscriptionBundleSessionId && <strong>{formatMoney(choice.priceCents, organization.currency)}</strong>}</>}</span>
        <div>
          {step === 1 && !choice ? (
            <Link href={exitHref} className={styles.secondaryButton}>Cancelar</Link>
          ) : step > 1 ? (
            <button type="button" className={styles.secondaryButton} disabled={busy} onClick={() => void backFromCurrentStep()}>Voltar</button>
          ) : null}
          {step < 4 ? (
            step !== 3 || startsAt ? (
              <button type="button" className={styles.primaryButton} disabled={!canContinue || busy} onClick={() => step === 3 ? void protectBookingForReview() : setStep((current) => current + 1)}>{busy && step === 3 ? <><LoaderCircle className={styles.spin} /> Protegendo…</> : step === 1 ? "Avançar" : "Continuar"}</button>
            ) : null
          ) : user ? (
            <button type="button" className={styles.primaryButton} disabled={busy || !accepted} onClick={() => void confirmBooking()}>{busy ? <><LoaderCircle className={styles.spin} /> Processando…</> : "Confirmar agendamento"}</button>
          ) : (
            <Link href={bookingAuthHref} className={styles.primaryButton}>Entrar para agendar</Link>
          )}
        </div>
      </footer>
      {externalLinkUrl && <InternalLinkModal url={externalLinkUrl} title={choice?.name ?? "Informações do serviço"} withinBooking onClose={() => setExternalLinkUrl(null)} />}
    </dialog>
  );
}
