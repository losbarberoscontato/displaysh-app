import "server-only";

import { getAccessContext } from "@/lib/auth/context";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import { parsePostgresRange } from "./format";
import type {
  AppointmentRecord,
  AppointmentItemRecord,
  AppointmentStatusEventRecord,
  AgendaEnvironmentRecord,
  AgendaEnvironmentAssignmentIssueRecord,
  AvailabilityExceptionRecord,
  BarberRecord,
  BarberServiceRecord,
  CommissionLedgerRecord,
  CommissionPayoutRecord,
  CommissionRuleRecord,
  CustomerRecord,
  FinancialSummaryRecord,
  FinancialAccountBalanceRecord,
  FinancialAccountRecord,
  FinancialCommissionDetailRecord,
  FinancialEntryRecord,
  FinancialEntryTagRecord,
  FinancialSettlementRecord,
  FinancialTagRecord,
  LocationRecord,
  MerchantAccountRecord,
  OrganizationRecord,
  OutboxRecord,
  ProfessionalFunctionRecord,
  PackageItemRecord,
  PackageRecord,
  ServiceRecord,
  SubscriptionRecord,
  RefundJobRecord,
  SupplierRecord,
  ChartAccountRecord,
  CostCenterRecord,
  AppointmentCashActivityRecord,
  BarberCashReceiptRecord,
  BarberCashMovementRecord,
  AppointmentReceivableRecord,
  PaymentAccountMappingRecord,
  FinancialBudgetVersionRecord,
  FinancialReportingFactRecord,
  BarberCashClosureReportRecord,
  WorkIntervalRecord,
} from "./types";
import type { WhatsAppSettingsStatus } from "./whatsapp-settings";
import { resolveWhatsAppProductTemplates } from "./whatsapp-product-copy";
import { parseProductKey } from "@/lib/product-routes";
import type { OrganizationDateBlock } from "./date-block-calendar";
import {
  appointmentServiceDateKey,
  DEFAULT_FINANCIAL_TIMEZONE,
  isReceivableAppointmentStatus,
} from "@/lib/domain/financial-receivables";

const MANAGER_ROW_LIMIT = 1_000;

async function managerClient() {
  const [context, supabase] = await Promise.all([
    getAccessContext(),
    getSupabaseServerClient(),
  ]);
  if (
    !context ||
    context.role !== "OWNER" ||
    !context.organizationId ||
    !supabase
  ) {
    throw new Error("Sessão de gestor inválida.");
  }
  return { context, supabase, organizationId: context.organizationId };
}

function requireData<T>(
  result: { data: T | null; error: { message: string } | null },
  label: string,
): T {
  if (result.error) throw new Error(`${label}: ${result.error.message}`);
  return result.data as T;
}

function firstNameOfDisplayName(value: string | null | undefined) {
  return value?.trim().split(/\s+/)[0] || "Usuário";
}

export async function loadCustomersData() {
  const { context, supabase, organizationId } = await managerClient();
  const [
    result,
    dependents,
    appointments,
    appointmentItems,
    financial,
    barbers,
    statusEvents,
    consents,
    subscriptions,
    subscriptionCancellationRequests,
    subscriptionCycles,
    subscriptionSessions,
    subscriptionPlanServices,
    barberServices,
    barberSubscriptionPlans,
    subscriptionServiceDurations,
    workIntervals,
    agendaEnvironments,
    chartAccounts,
    financialAccounts,
    costCenters,
    financialTags,
    subscriptionModule,
    contractsModule,
    bundlePlanQuery,
    subscriptionBundleVersions,
    organizationTimezone,
  ] = await Promise.all([
    supabase
      .from("customers")
      .select(
        "id,organization_id,auth_user_id,full_name,phone_e164,email,birth_date,cpf_cnpj,notes,active,inactivation_reason,inactivated_at,created_at",
      )
      .eq("organization_id", organizationId)
      .is("merged_into_customer_id", null)
      .order("active", { ascending: false })
      .order("full_name")
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("customer_dependents")
      .select("id,organization_id,customer_id,full_name,birth_date,relationship,active")
      .eq("organization_id", organizationId)
      .eq("active", true)
      .order("full_name")
      .limit(MANAGER_ROW_LIMIT * 8),
    supabase
      .from("appointments")
      .select(
        "id,organization_id,customer_id,barber_id,status,source,service_period,payment_mode,currency,total_cents_snapshot,notes,schedule_override_reason,subscription_session_id,created_at",
      )
      .eq("organization_id", organizationId)
      .order("service_period", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("appointment_items")
      .select(
        "id,organization_id,appointment_id,service_name_snapshot,position",
      )
      .eq("organization_id", organizationId)
      .order("position")
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("appointment_financial_summary")
      .select(
        "appointment_id,captured_cents,refunded_cents,net_paid_cents,outstanding_cents,financial_status",
      )
      .eq("organization_id", organizationId)
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("barbers")
      .select(
        "id,organization_id,location_id,display_name,bio,avatar_url,whatsapp_e164,active",
      )
      .eq("organization_id", organizationId)
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("appointment_status_events")
      .select("id,organization_id,appointment_id,reason,created_at")
      .eq("organization_id", organizationId)
      .eq("reason", "appointment_rescheduled")
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("consent_events")
      .select("customer_id,action,occurred_at")
      .eq("organization_id", organizationId)
      .eq("kind", "WHATSAPP_TRANSACTIONAL")
      .order("occurred_at", { ascending: false })
      .limit(MANAGER_ROW_LIMIT * 10),
    supabase
      .from("customer_subscriptions")
      .select(
        "id,customer_id,plan_id,status,contract_number,contract_accepted_at,manager_activated_provisionally_at,start_date,end_date,payment_method,first_due_date,fixed_schedule_cadence_weeks,fixed_schedule_start_date,fixed_schedule_local_time,fixed_schedule_barber_id,fixed_schedule_environment_id,fixed_schedule_slots,fixed_schedule_created_at,plan:subscription_plans(name,description,contract_template_id),plan_version:subscription_plan_versions(id,model,price_cents,billing_period,sessions_per_cycle,scheduling_mode,fixed_schedule_cadence_weeks,fixed_schedule_pattern,bundle_scheduling_mode,bundle_service_id,bundle_sessions_per_week,bundle_sessions_per_month,bundle_session_duration_minutes,bundle_total_sessions,bundle_price_per_session_cents,bundle_entry_cents,bundle_installment_count,bundle_discount_type,bundle_discount_value)",
      )
      .eq("organization_id", organizationId)
      .in("status", ["REQUESTED", "PENDING_PAYMENT", "ACTIVE", "CANCELED", "EXPIRED", "DECLINED"])
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("customer_subscription_cancellation_requests")
      .select("id,organization_id,subscription_id,customer_id,status,reason,observations,last_session_id,last_bundle_session_id,last_cycle_id,requested_at")
      .eq("organization_id", organizationId)
      .eq("status", "PENDING")
      .order("requested_at", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("customer_subscription_cycles")
      .select(
        "id,subscription_id,cycle_number,starts_on,ends_on,due_on,amount_cents,status,paid_at",
      )
      .eq("organization_id", organizationId)
      .order("cycle_number")
      .limit(MANAGER_ROW_LIMIT * 10),
    supabase
      .from("customer_subscription_sessions")
      .select(
        "id,subscription_id,cycle_id,session_number,status,appointment_id,available_until,rescheduled_from",
      )
      .eq("organization_id", organizationId)
      .order("session_number")
      .limit(MANAGER_ROW_LIMIT * 20),
    supabase
      .from("subscription_plan_services")
      .select("plan_version_id,service_id,service_name_snapshot,duration_minutes_snapshot,position")
      .eq("organization_id", organizationId)
      .order("position"),
    supabase
      .from("barber_services")
      .select("barber_id,service_id,active")
      .eq("organization_id", organizationId)
      .eq("active", true),
    supabase
      .from("barber_subscription_plans")
      .select("barber_id,plan_id,active")
      .eq("organization_id", organizationId)
      .eq("active", true),
    supabase
      .from("services")
      .select("id,name,description,price_cents,duration_minutes,active,accepts_subscription")
      .eq("organization_id", organizationId)
      .eq("active", true)
      .eq("accepts_subscription", true),
    supabase
      .from("work_intervals")
      .select("id,organization_id,barber_id,weekday,starts_at,ends_at,active,environment_id,service_ids")
      .eq("organization_id", organizationId)
      .eq("active", true)
      .order("weekday")
      .order("starts_at"),
    supabase
      .from("agenda_environments")
      .select("id,organization_id,location_id,name,sort_order,max_simultaneous_appointments,active")
      .eq("organization_id", organizationId)
      .eq("active", true)
      .order("sort_order")
      .order("name"),
    supabase
      .from("chart_of_accounts")
      .select("id,name,kind,active")
      .eq("organization_id", organizationId)
      .eq("kind", "REVENUE")
      .eq("active", true)
      .order("name"),
    supabase
      .from("financial_accounts")
      .select("id,name,kind,active")
      .eq("organization_id", organizationId)
      .eq("active", true)
      .order("name"),
    supabase
      .from("cost_centers")
      .select("id,organization_id,name,active")
      .eq("organization_id", organizationId)
      .order("active", { ascending: false })
      .order("name"),
    supabase
      .from("financial_tags")
      .select("id,organization_id,name,color,active")
      .eq("organization_id", organizationId)
      .order("active", { ascending: false })
      .order("name"),
    supabase
      .from("organization_module_entitlements")
      .select("enabled")
      .eq("organization_id", organizationId)
      .eq("module_key", "subscription_plans")
      .maybeSingle(),
    supabase
      .from("organization_module_entitlements")
      .select("enabled")
      .eq("organization_id", organizationId)
      .eq("module_key", "contracts")
      .maybeSingle(),
    supabase
      .from("subscription_plans")
      .select("id,name,description,active,archived_at,contract_template_id")
      .eq("organization_id", organizationId)
      .eq("active", true)
      .is("archived_at", null)
      .order("name"),
    supabase
      .from("subscription_plan_versions")
      .select("id,plan_id,version,model,price_cents,payment_method,bundle_scheduling_mode,bundle_service_id,bundle_sessions_per_week,bundle_sessions_per_month,bundle_session_duration_minutes,bundle_total_sessions,bundle_price_per_session_cents,bundle_entry_cents,bundle_installment_count,bundle_discount_type,bundle_discount_value")
      .eq("organization_id", organizationId)
      .eq("model", "SESSION_BUNDLE_V1")
      .order("version", { ascending: false }),
    supabase
      .from("organizations")
      .select("timezone,slot_interval_minutes,slug")
      .eq("id", organizationId)
      .single(),
  ]);
  const latestConsentByCustomer = new Map<string, "GRANTED" | "REVOKED">();
  for (const event of requireData(consents, "Consentimentos WhatsApp") as {
    customer_id: string;
    action: "GRANTED" | "REVOKED";
  }[]) {
    if (!latestConsentByCustomer.has(event.customer_id))
      latestConsentByCustomer.set(event.customer_id, event.action);
  }
  const customerRows = requireData(result, "Clientes") as CustomerRecord[];
  const dependentRows = dependents.error ? [] : (requireData(dependents, "Dependentes") as NonNullable<CustomerRecord["dependents"]>);
  const bundlePlanRows = bundlePlanQuery.error
    ? []
    : requireData(bundlePlanQuery, "Planos de assinatura") as Array<{
        id: string; name: string; description: string | null; active: boolean; archived_at: string | null; contract_template_id: string | null;
      }>;
  const bundleVersionRows = subscriptionBundleVersions.error
    ? []
    : requireData(subscriptionBundleVersions, "Versões de planos de assinatura") as Array<{
        id: string; plan_id: string; version: number; model: string; price_cents: number; payment_method: string;
        bundle_scheduling_mode: "FREE" | "FIXED" | null; bundle_service_id: string | null;
        bundle_sessions_per_week: number | null; bundle_sessions_per_month: number | null; bundle_session_duration_minutes: number | null;
        bundle_total_sessions: number | null; bundle_price_per_session_cents: number | null;
        bundle_entry_cents: number | null; bundle_installment_count: number | null;
        bundle_discount_type: "NONE" | "FIXED" | "PERCENT" | null; bundle_discount_value: number | null;
      }>;
  const subscriptionServiceRows = subscriptionServiceDurations.error
    ? []
    : requireData(subscriptionServiceDurations, "Serviços elegíveis") as Array<{
        id: string; name: string; description: string | null; price_cents: number;
        duration_minutes: number; active: boolean; accepts_subscription: boolean;
      }>;
  const serviceById = new Map(subscriptionServiceRows.map((service) => [service.id, service]));
  const subscriptionBundlePlans = bundlePlanRows.flatMap((plan) => {
    const version = bundleVersionRows.find((item) => item.plan_id === plan.id);
    const service = version?.bundle_service_id ? serviceById.get(version.bundle_service_id) : undefined;
    if (!version || !service || !version.bundle_scheduling_mode) return [];
    return [{ ...plan, version, service }];
  });
  return {
    organizationId,
    organizationSlug: organizationTimezone.data?.slug ?? "",
    timezone: organizationTimezone.data?.timezone ?? DEFAULT_FINANCIAL_TIMEZONE,
    slotIntervalMinutes: Number(organizationTimezone.data?.slot_interval_minutes ?? 15),
    billingStatus: context.billingStatus,
    subscriptionModuleEnabled: subscriptionModule.error ? false : Boolean(subscriptionModule.data?.enabled),
    contractsModuleEnabled: contractsModule.error ? false : Boolean(contractsModule.data?.enabled),
    customers: customerRows.map((customer) => ({
      ...customer,
      dependents: dependentRows.filter((item) => item.customer_id === customer.id),
      whatsapp_transactional_opted_out:
        latestConsentByCustomer.get(customer.id) === "REVOKED",
    })) as CustomerRecord[],
    appointments: requireData(
      appointments,
      "Agendamentos",
    ) as AppointmentRecord[],
    appointmentItems: requireData(
      appointmentItems,
      "Itens da agenda",
    ) as AppointmentItemRecord[],
    financial: requireData(financial, "Financeiro") as FinancialSummaryRecord[],
    barbers: requireData(barbers, "Equipe") as BarberRecord[],
    statusEvents: requireData(
      statusEvents,
      "Histórico de reagendamentos",
    ) as AppointmentStatusEventRecord[],
    subscriptions: subscriptions.error
      ? []
      : (requireData(subscriptions, "Assinaturas") as Array<
          Record<string, unknown>
        >),
    subscriptionCancellationRequests: subscriptionCancellationRequests.error
      ? []
      : (requireData(subscriptionCancellationRequests, "Solicitações de cancelamento") as Array<Record<string, unknown>>),
    subscriptionCycles: subscriptionCycles.error
      ? []
      : (requireData(subscriptionCycles, "Ciclos de assinatura") as Array<
          Record<string, unknown>
        >),
    subscriptionSessions: subscriptionSessions.error
      ? []
      : (requireData(subscriptionSessions, "Sessões de assinatura") as Array<
          Record<string, unknown>
        >),
    subscriptionPlanServices: subscriptionPlanServices.error
      ? []
      : (requireData(subscriptionPlanServices, "Serviços dos planos") as Array<
          Record<string, unknown>
        >),
    barberServices: barberServices.error
      ? []
      : (requireData(barberServices, "Serviços por profissional") as Array<
          Record<string, unknown>
        >),
    barberSubscriptionPlans: barberSubscriptionPlans.error
      ? []
      : (requireData(barberSubscriptionPlans, "Planos por profissional") as Array<Record<string, unknown>>),
    subscriptionServiceDurations: subscriptionServiceDurations.error
      ? []
      : (subscriptionServiceRows),
    subscriptionBundlePlans,
    workIntervals: workIntervals.error
      ? []
      : (requireData(workIntervals, "Escalas dos profissionais") as WorkIntervalRecord[]),
    agendaEnvironments: agendaEnvironments.error
      ? []
      : (requireData(agendaEnvironments, "Salas e ambientes") as AgendaEnvironmentRecord[]),
    chartAccounts: chartAccounts.error
      ? []
      : (requireData(chartAccounts, "Plano de contas") as Array<
          Record<string, unknown>
        >),
    financialAccounts: financialAccounts.error
      ? []
      : (requireData(financialAccounts, "Contas financeiras") as Array<{
          id: string;
          name: string;
          kind: string;
          active: boolean;
        }>),
    costCenters: costCenters.error
      ? []
      : (requireData(costCenters, "Centros de custo") as CostCenterRecord[]),
    financialTags: financialTags.error
      ? []
      : (requireData(financialTags, "Tags financeiras") as FinancialTagRecord[]),
  };
}

export async function loadCatalogData() {
  const { context, supabase, organizationId } = await managerClient();
  const [servicesResult, packagesResult, itemsResult, audiencesResult] = await Promise.all([
    supabase
      .from("services")
      .select("*")
      .eq("organization_id", organizationId)
      .order("sort_order")
      .order("name"),
    supabase
      .from("packages")
      .select("*")
      .eq("organization_id", organizationId)
      .order("sort_order")
      .order("name"),
    supabase
      .from("package_items")
      .select("*")
      .eq("organization_id", organizationId)
      .eq("active", true)
      .order("position"),
    supabase
      .from("organization_audiences")
      .select("organization_id,audience_key,name,active,sort_order,is_default,created_at")
      .eq("organization_id", organizationId)
      .order("sort_order")
      .order("name"),
  ]);
  return {
    organizationId,
    billingStatus: context.billingStatus,
    services: requireData(servicesResult, "Serviços") as ServiceRecord[],
    packages: requireData(packagesResult, "Pacotes") as PackageRecord[],
    packageItems: requireData(
      itemsResult,
      "Itens dos pacotes",
    ) as PackageItemRecord[],
    organizationAudiences: requireData(audiencesResult, "Públicos do estabelecimento") as import("./types").OrganizationAudienceRecord[],
  };
}

export async function loadTeamData() {
  const { context, supabase, organizationId } = await managerClient();
  const [
    organization,
    locations,
    barbers,
    services,
    links,
    intervals,
    exceptions,
    rules,
    financialAccounts,
    barberAccountPermissions,
    environments,
    professionalFunctions,
    projectsEntitlement,
    packages,
    barberPackages,
    subscriptionPlans,
    barberSubscriptionPlans,
  ] = await Promise.all([
    supabase
      .from("organizations")
      .select("timezone")
      .eq("id", organizationId)
      .single(),
    supabase
      .from("locations")
      .select("*")
      .eq("organization_id", organizationId)
      .order("active", { ascending: false }),
    supabase
      .from("barbers")
      .select("*")
      .eq("organization_id", organizationId)
      .order("active", { ascending: false })
      .order("display_name"),
    supabase
      .from("services")
      .select("*")
      .eq("organization_id", organizationId)
      .eq("active", true)
      .order("name"),
    supabase
      .from("barber_services")
      .select("*")
      .eq("organization_id", organizationId),
    supabase
      .from("work_intervals")
      .select("*")
      .eq("organization_id", organizationId)
      .order("weekday")
      .order("starts_at"),
    supabase
      .from("availability_exceptions")
      .select("*")
      .eq("organization_id", organizationId)
      .order("service_period"),
    supabase
      .from("commission_rules")
      .select("*")
      .eq("organization_id", organizationId)
      .order("created_at", { ascending: false }),
    supabase
      .from("financial_accounts")
      .select("id,organization_id,kind,name,active")
      .eq("organization_id", organizationId)
      .eq("active", true)
      .order("name"),
    supabase
      .from("barber_financial_account_permissions")
      .select("barber_id,financial_account_id")
      .eq("organization_id", organizationId)
      .eq("active", true),
    supabase
      .from("agenda_environments")
      .select("id,organization_id,location_id,name,sort_order,max_simultaneous_appointments,active")
      .eq("organization_id", organizationId)
      .order("sort_order")
      .order("name"),
    supabase
      .from("professional_functions")
      .select("id,organization_id,name,created_at")
      .eq("organization_id", organizationId)
      .order("name"),
    supabase
      .from("organization_module_entitlements")
      .select("enabled")
      .eq("organization_id", organizationId)
      .eq("module_key", "projects")
      .maybeSingle(),
    supabase
      .from("packages")
      .select("id,organization_id,name,active,sort_order")
      .eq("organization_id", organizationId)
      .eq("active", true)
      .order("sort_order")
      .order("name"),
    supabase
      .from("barber_packages")
      .select("organization_id,barber_id,package_id,active")
      .eq("organization_id", organizationId),
    supabase
      .from("subscription_plans")
      .select("id,organization_id,name,active")
      .eq("organization_id", organizationId)
      .eq("active", true)
      .is("archived_at", null)
      .order("name"),
    supabase
      .from("barber_subscription_plans")
      .select("organization_id,barber_id,plan_id,active")
      .eq("organization_id", organizationId),
  ]);
  return {
    organizationId,
    managerUserId: context.userId,
    billingStatus: context.billingStatus,
    timezone: (requireData(organization, "Organização") as { timezone: string })
      .timezone,
    locations: requireData(locations, "Unidade") as LocationRecord[],
    barbers: requireData(barbers, "Equipe") as BarberRecord[],
    services: requireData(services, "Serviços") as ServiceRecord[],
    barberServices: requireData(links, "Competências") as BarberServiceRecord[],
    workIntervals: requireData(intervals, "Escalas") as WorkIntervalRecord[],
    exceptions: requireData(
      exceptions,
      "Exceções",
    ) as AvailabilityExceptionRecord[],
    commissionRules: requireData(rules, "Comissões") as CommissionRuleRecord[],
    financialAccounts: financialAccounts.error
      ? []
      : (requireData(financialAccounts, "Contas permitidas") as {
          id: string;
          organization_id: string;
          kind: "BANK" | "CASH";
          name: string;
          active: boolean;
        }[]),
    barberAccountPermissions: barberAccountPermissions.error
      ? []
      : (requireData(barberAccountPermissions, "Permissões de conta") as {
          barber_id: string;
          financial_account_id: string;
      }[]),
    environments: requireData(environments, "Ambientes") as AgendaEnvironmentRecord[],
    professionalFunctions: requireData(professionalFunctions, "Funções profissionais") as ProfessionalFunctionRecord[],
    projectsModuleEnabled: Boolean(projectsEntitlement.data?.enabled),
    packages: requireData(packages, "Pacotes") as Array<{
      id: string; organization_id: string; name: string; active: boolean; sort_order: number;
    }>,
    barberPackages: requireData(barberPackages, "Pacotes por profissional") as import("./types").BarberPackageRecord[],
    subscriptionPlans: requireData(subscriptionPlans, "Planos de assinatura") as Array<{
      id: string; organization_id: string; name: string; active: boolean;
    }>,
    barberSubscriptionPlans: requireData(barberSubscriptionPlans, "Planos por profissional") as import("./types").BarberSubscriptionPlanRecord[],
  };
}

export async function loadAgendaData() {
  const { context, supabase, organizationId } = await managerClient();
  const now = new Date();
  const from = new Date(now);
  from.setDate(from.getDate() - 31);
  const to = new Date(now);
  to.setDate(to.getDate() + 93);
  const [
    org,
    appointments,
    appointmentItems,
    customers,
    barbers,
    services,
    packages,
    links,
    financial,
    appointmentActivity,
    accounts,
    chartAccounts,
    costCenters,
    tags,
    mappings,
    subscriptionSessions,
    subscriptionCycles,
    subscriptionBundleSessions,
    subscriptionBundleInstallments,
    subscriptions,
    packageItems,
    appointmentAuxiliaries,
    appointmentAuxiliaryRules,
    appointmentAuxiliaryModule,
    environments,
    dateBlocks,
  ] = await Promise.all([
    supabase
      .from("organizations")
      .select("*")
      .eq("id", organizationId)
      .single(),
    supabase
      .from("appointments")
      .select("*")
      .eq("organization_id", organizationId)
      .not("status", "in", "(HELD,EXPIRED)")
      .overlaps("service_period", `[${from.toISOString()},${to.toISOString()})`)
      .order("service_period")
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("appointment_items")
      .select(
        "id,organization_id,appointment_id,service_id,service_name_snapshot,quantity,list_price_cents_snapshot,position",
      )
      .eq("organization_id", organizationId)
      .order("position")
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("customers")
      .select(
        "id,organization_id,auth_user_id,full_name,phone_e164,email,birth_date,notes,active,inactivation_reason,inactivated_at,created_at",
      )
      .eq("organization_id", organizationId)
      .eq("active", true)
      .is("merged_into_customer_id", null)
      .order("full_name")
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("barbers")
      .select("*")
      .eq("organization_id", organizationId)
      .eq("active", true)
      .order("display_name"),
    supabase
      .from("services")
      .select("*")
      .eq("organization_id", organizationId)
      .eq("active", true)
      .order("name"),
    supabase
      .from("packages")
      .select("*")
      .eq("organization_id", organizationId)
      .eq("active", true)
      .order("name"),
    supabase
      .from("barber_services")
      .select("*")
      .eq("organization_id", organizationId)
      .eq("active", true),
    supabase
      .from("appointment_financial_summary")
      .select("*")
      .eq("organization_id", organizationId)
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("appointment_cash_activity")
      .select(
        "payment_transaction_id,payment_order_id,organization_id,appointment_id,customer_id,payment_mode,provider,kind,amount_cents,signed_cents,occurred_at,financial_account_id,needs_reconciliation,cash_remaining_cents,can_manage_cash_receipt",
      )
      .eq("organization_id", organizationId)
      .order("occurred_at", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("financial_accounts")
      .select(
        "id,organization_id,kind,name,bank_code,branch,account_number,description,opening_balance_cents,active",
      )
      .eq("organization_id", organizationId)
      .order("active", { ascending: false })
      .order("name"),
    supabase
      .from("chart_of_accounts")
      .select(
        "id,organization_id,parent_id,code,name,kind,active,dre_group,cash_flow_activity",
      )
      .eq("organization_id", organizationId)
      .order("kind")
      .order("code")
      .order("name"),
    supabase
      .from("cost_centers")
      .select("id,organization_id,name,active")
      .eq("organization_id", organizationId)
      .order("active", { ascending: false })
      .order("name"),
    supabase
      .from("financial_tags")
      .select("id,organization_id,name,color,active")
      .eq("organization_id", organizationId)
      .order("active", { ascending: false })
      .order("name"),
    supabase
      .from("payment_account_mappings")
      .select("id,organization_id,provider,payment_mode,financial_account_id")
      .eq("organization_id", organizationId),
    supabase
      .from("customer_subscription_sessions")
      .select("id,subscription_id,cycle_id,session_number,status,appointment_id")
      .eq("organization_id", organizationId)
      .limit(MANAGER_ROW_LIMIT * 20),
    supabase
      .from("customer_subscription_cycles")
      .select("id,subscription_id,cycle_number,starts_on,due_on,amount_cents,status,paid_at")
      .eq("organization_id", organizationId)
      .limit(MANAGER_ROW_LIMIT * 10),
    supabase
      .from("subscription_bundle_sessions")
      .select("id,subscription_id,session_number,status,appointment_id")
      .eq("organization_id", organizationId)
      .is("deleted_at", null)
      .limit(MANAGER_ROW_LIMIT * 20),
    supabase
      .from("subscription_bundle_installments")
      .select("id,subscription_id,installment_number,kind,due_on,amount_cents,payment_method,status,paid_at")
      .eq("organization_id", organizationId)
      .order("installment_number")
      .limit(MANAGER_ROW_LIMIT * 10),
    supabase
      .from("customer_subscriptions")
      .select("id,customer_id,contract_number,payment_method,status,plan:subscription_plans(name)")
      .eq("organization_id", organizationId)
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("package_items")
      .select("id,organization_id,package_id,service_id,quantity,position,active")
      .eq("organization_id", organizationId)
      .eq("active", true)
      .order("position"),
    supabase
      .from("appointment_auxiliaries")
      .select("id,organization_id,appointment_id,assistant_barber_id")
      .eq("organization_id", organizationId)
      .order("created_at", { ascending: false })
      .limit(MANAGER_ROW_LIMIT * 3),
    supabase
      .from("appointment_auxiliary_commission_rules")
      .select("organization_id,auxiliary_id,appointment_item_id,commission_mode,fixed_cents,percentage_bps")
      .eq("organization_id", organizationId)
      .limit(MANAGER_ROW_LIMIT * 10),
    supabase
      .from("organization_module_entitlements")
      .select("enabled")
      .eq("organization_id", organizationId)
      .eq("module_key", "appointment_assistants")
      .maybeSingle(),
    supabase
      .from("agenda_environments")
      .select("id,organization_id,location_id,name,sort_order,max_simultaneous_appointments,active")
      .eq("organization_id", organizationId)
      .eq("active", true)
      .order("sort_order")
      .order("name"),
    supabase
      .from("organization_date_blocks")
      .select("id,organization_id,block_type,name,description,holiday_scope,recurrence,start_date,end_date,start_time,end_time")
      .eq("organization_id", organizationId)
      .order("start_date"),
  ]);
  const [kanbanEntitlement, whatsappStatus] = await Promise.all([
    supabase.from("organization_module_entitlements").select("enabled").eq("organization_id", organizationId).eq("module_key", "kanban").maybeSingle(),
    supabase.rpc("get_whatsapp_connection_status", { p_organization_id: organizationId }),
  ]);
  const kanbanEnabled = Boolean(kanbanEntitlement.data?.enabled);
  const [kanbanBoards, kanbanCards] = kanbanEnabled ? await Promise.all([
    supabase.from("service_kanban_boards").select("id,name").eq("organization_id", organizationId),
    supabase.from("service_kanban_cards").select("appointment_id,board_id,archived_at").eq("organization_id", organizationId).not("appointment_id", "is", null).is("archived_at", null),
  ]) : [{ data: [], error: null }, { data: [], error: null }];
  const whatsapp = whatsappStatus.data as WhatsAppSettingsStatus | null;
  const whatsappAutomations = whatsapp?.automation;
  const whatsappRequested = Boolean(whatsappAutomations && Object.entries(whatsappAutomations).some(([key, value]) => key.endsWith("_enabled") && value === true));
  const whatsappConnected = Boolean(whatsapp?.connections?.some((connection) => connection.is_active && connection.status === "CONNECTED"));
  return {
    organizationId,
    billingStatus: context.billingStatus,
    kanbanEnabled,
    kanbanBoards: (kanbanBoards.data ?? []) as { id: string; name: string }[],
    kanbanCards: (kanbanCards.data ?? []) as { appointment_id: string; board_id: string; archived_at: string | null }[],
    whatsappPending: whatsappRequested && !whatsappConnected,
    organization: requireData(org, "Organização") as OrganizationRecord,
    appointments: requireData(appointments, "Agenda") as AppointmentRecord[],
    appointmentItems: requireData(
      appointmentItems,
      "Itens da agenda",
    ) as AppointmentItemRecord[],
    customers: requireData(customers, "Clientes") as CustomerRecord[],
    barbers: requireData(barbers, "Equipe") as BarberRecord[],
    services: requireData(services, "Serviços") as ServiceRecord[],
    packages: requireData(packages, "Pacotes") as PackageRecord[],
    barberServices: requireData(links, "Competências") as BarberServiceRecord[],
    subscriptionSessions: subscriptionSessions.error ? [] : (requireData(subscriptionSessions, "Sessões de assinatura") as Array<Record<string, unknown>>),
    subscriptionCycles: subscriptionCycles.error ? [] : (requireData(subscriptionCycles, "Ciclos de assinatura") as Array<Record<string, unknown>>),
    subscriptionBundleSessions: subscriptionBundleSessions.error ? [] : (requireData(subscriptionBundleSessions, "Sessões dos contratos") as Array<Record<string, unknown>>),
    subscriptionBundleInstallments: subscriptionBundleInstallments.error ? [] : (requireData(subscriptionBundleInstallments, "Parcelas dos contratos") as Array<Record<string, unknown>>),
    subscriptions: subscriptions.error ? [] : (requireData(subscriptions, "Assinaturas") as Array<Record<string, unknown>>),
    packageItems: packageItems.error ? [] : (requireData(packageItems, "Serviços dos pacotes") as import("./types").PackageItemRecord[]),
    appointmentAuxiliaries: appointmentAuxiliaries.error ? [] : (requireData(appointmentAuxiliaries, "Auxiliares dos atendimentos") as Array<{ id: string; appointment_id: string; assistant_barber_id: string }>),
    appointmentAuxiliaryRules: appointmentAuxiliaryRules.error ? [] : (requireData(appointmentAuxiliaryRules, "Comissões dos auxiliares") as Array<{ auxiliary_id: string; appointment_item_id: string; commission_mode: "FIXED" | "PERCENT"; fixed_cents: number | null; percentage_bps: number | null }>),
    appointmentAuxiliaryModuleEnabled: Boolean(appointmentAuxiliaryModule.data?.enabled),
    environments: requireData(environments, "Ambientes") as AgendaEnvironmentRecord[],
    dateBlocks: requireData(dateBlocks, "Bloqueios de datas") as OrganizationDateBlock[],
    financial: requireData(financial, "Financeiro") as FinancialSummaryRecord[],
    appointmentActivity: requireData(
      appointmentActivity,
      "Recebimentos de agendamento",
    ) as AppointmentCashActivityRecord[],
    receiptCatalogs: {
      accounts: requireData(
        accounts,
        "Contas financeiras da agenda",
      ) as FinancialAccountRecord[],
      chartAccounts: requireData(
        chartAccounts,
        "Plano de contas da agenda",
      ) as ChartAccountRecord[],
      costCenters: requireData(
        costCenters,
        "Centros de custo da agenda",
      ) as CostCenterRecord[],
      tags: requireData(
        tags,
        "Tags financeiras da agenda",
      ) as FinancialTagRecord[],
      mappings: requireData(
        mappings,
        "Mapeamentos de recebimento da agenda",
      ) as PaymentAccountMappingRecord[],
    },
  };
}

export async function loadFinanceData() {
  const { context, supabase, organizationId } = await managerClient();
  const [
    financial,
    appointments,
    customers,
    barbers,
    ledger,
    payouts,
    refunds,
    outbox,
    accounts,
    accountBalances,
    entries,
    settlements,
    organization,
    barberCashSessions,
    barberCashReceipts,
    barberCashMovements,
    barberCashReconciliations,
  ] = await Promise.all([
    supabase
      .from("appointment_financial_summary")
      .select("*")
      .eq("organization_id", organizationId)
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("appointments")
      .select(
        "id,organization_id,customer_id,barber_id,status,source,service_period,payment_mode,currency,total_cents_snapshot,notes,schedule_override_reason,created_at",
      )
      .eq("organization_id", organizationId)
      .order("created_at", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("customers")
      .select(
        "id,organization_id,auth_user_id,full_name,phone_e164,email,birth_date,notes,active,inactivation_reason,inactivated_at,created_at",
      )
      .eq("organization_id", organizationId)
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("barbers")
      .select("*")
      .eq("organization_id", organizationId)
      .order("display_name"),
    supabase
      .from("commission_ledger")
      .select(
        "id,source_entry_id,barber_id,appointment_id,kind,amount_cents,reason,earned_at",
      )
      .eq("organization_id", organizationId)
      .order("earned_at", { ascending: false })
      .limit(500),
    supabase
      .from("commission_payouts")
      .select("*")
      .eq("organization_id", organizationId)
      .order("created_at", { ascending: false })
      .limit(200),
    supabase
      .from("refund_jobs")
      .select(
        "id,appointment_id,amount_cents,status,attempts,next_attempt_at,last_error,created_at",
      )
      .eq("organization_id", organizationId)
      .in("status", ["PENDING", "PROCESSING", "FAILED", "SEND_UNKNOWN"])
      .order("created_at", { ascending: false })
      .limit(100),
    supabase
      .from("notification_outbox")
      .select(
        "id,appointment_id,template_key,recipient_e164,status,attempts,next_attempt_at,last_error,created_at",
      )
      .eq("organization_id", organizationId)
      .in("status", ["FAILED", "SEND_UNKNOWN"])
      .order("created_at", { ascending: false })
      .limit(100),
    supabase
      .from("financial_accounts")
      .select(
        "id,organization_id,kind,name,bank_code,branch,account_number,description,opening_balance_cents,active",
      )
      .eq("organization_id", organizationId)
      .eq("active", true)
      .order("name"),
    supabase
      .from("financial_account_balances")
      .select("financial_account_id,balance_cents")
      .eq("organization_id", organizationId),
    supabase
      .from("financial_entry_summary")
      .select("id,organization_id,source,kind,due_date,remaining_cents,status")
      .eq("organization_id", organizationId)
      .in("source", ["MANUAL", "SUBSCRIPTION"])
      .is("canceled_at", null)
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("financial_settlements")
      .select("entry_id,kind,amount_cents,settled_on")
      .eq("organization_id", organizationId)
      .order("settled_on", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("organizations")
      .select("timezone")
      .eq("id", organizationId)
      .maybeSingle(),
    supabase.from("barber_cash_sessions")
      .select(
        "id,barber_id,business_date,status,expected_cents,reconciled_cents,variance_cents,variance_reason",
      )
      .eq("organization_id", organizationId)
      .order("business_date", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase.from("barber_cash_receipts")
      .select("id,cash_session_id,appointment_id,financial_account_id,amount_cents,payment_method,status,created_at")
      .eq("organization_id", organizationId)
      .order("created_at", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase.from("barber_cash_movements")
      .select("id,organization_id,cash_session_id,barber_id,kind,description,issue_date,due_date,amount_cents,financial_account_id,counterparty_name_snapshot,status,created_at")
      .eq("organization_id", organizationId)
      .order("created_at", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase.from("barber_cash_reconciliations")
      .select("id,cash_session_id")
      .eq("organization_id", organizationId)
      .order("reconciled_at", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
  ]);
  const timezone =
    (
      requireData(organization, "Organização financeira") as {
        timezone?: string;
      } | null
    )?.timezone ?? DEFAULT_FINANCIAL_TIMEZONE;
  const reconciliationIdBySessionId = new Map(
    (barberCashReconciliations.error ? [] : requireData(barberCashReconciliations, "Conciliações dos caixas") as Array<{ id: number; cash_session_id: string }>).map((item) => [item.cash_session_id, item.id]),
  );
  return {
    organizationId,
    timezone,
    billingStatus: context.billingStatus,
    financial: requireData(
      financial,
      "Resumo financeiro",
    ) as FinancialSummaryRecord[],
    appointments: requireData(
      appointments,
      "Agendamentos",
    ) as AppointmentRecord[],
    customers: requireData(customers, "Clientes") as CustomerRecord[],
    barbers: requireData(barbers, "Equipe") as BarberRecord[],
    ledger: requireData(
      ledger,
      "Ledger de comissão",
    ) as CommissionLedgerRecord[],
    payouts: requireData(payouts, "Lotes") as CommissionPayoutRecord[],
    refundJobs: requireData(
      refunds,
      "Reembolsos pendentes",
    ) as RefundJobRecord[],
    outboxIssues: requireData(outbox, "Mensagens pendentes") as OutboxRecord[],
    financialAccounts: requireData(
      accounts,
      "Contas para comissão",
    ) as FinancialAccountRecord[],
    financialAccountBalances: requireData(
      accountBalances,
      "Saldos das contas",
    ) as FinancialAccountBalanceRecord[],
    financialEntries: requireData(entries, "Contas financeiras") as Array<{
      id: string;
      organization_id: string;
      source: "MANUAL" | "APPOINTMENT" | "SUBSCRIPTION";
      kind: "REVENUE" | "EXPENSE";
      due_date: string;
      remaining_cents: number;
      status: string;
    }>,
    financialSettlements: requireData(
      settlements,
      "Liquidações financeiras",
    ) as Array<{
      entry_id: string;
      kind: "SETTLEMENT" | "REVERSAL";
      amount_cents: number;
      settled_on: string;
    }>,
    barberCashSessions: barberCashSessions.error
      ? []
      : (requireData(barberCashSessions, "Caixas dos profissionais") as Array<{
          id: string;
          barber_id: string;
          business_date: string;
          status: "OPEN" | "RECONCILED";
          expected_cents: number;
          reconciled_cents: number | null;
          variance_cents: number | null;
          variance_reason: string | null;
        }>).map((session) => ({ ...session, reconciliation_id: reconciliationIdBySessionId.get(session.id) ?? null })),
    barberCashReceipts: barberCashReceipts.error
      ? []
      : (requireData(barberCashReceipts, "Recebimentos dos caixas") as BarberCashReceiptRecord[]),
    barberCashMovements: barberCashMovements.error
      ? []
      : (requireData(barberCashMovements, "Movimentações dos caixas") as BarberCashMovementRecord[]),
    barberNames: Object.fromEntries(
      (requireData(barbers, "Equipe") as BarberRecord[]).map((barber) => [
        barber.id,
        barber.display_name,
      ]),
    ),
  };
}

export async function loadCashData() {
  const { context, supabase, organizationId } = await managerClient();
  const [
    accounts,
    balances,
    suppliers,
    chartAccounts,
    costCenters,
    tags,
    customers,
    entries,
    entryTags,
    settlements,
    appointmentActivity,
    commissionSettlements,
    commissionSettlementReversals,
    commissionPayouts,
    mappings,
    appointmentFinancial,
    appointments,
    appointmentItems,
    barbers,
    organization,
    barberCashSessions,
    barberCashReceipts,
    barberCashMovements,
    barberCashReconciliations,
    managerProfile,
  ] = await Promise.all([
    supabase
      .from("financial_accounts")
      .select(
        "id,organization_id,kind,name,bank_code,branch,account_number,description,opening_balance_cents,active",
      )
      .eq("organization_id", organizationId)
      .order("active", { ascending: false })
      .order("name"),
    supabase
      .from("financial_account_balances")
      .select("financial_account_id,balance_cents")
      .eq("organization_id", organizationId),
    supabase
      .from("suppliers")
      .select(
        "id,organization_id,person_kind,name,document,phone_e164,email,address,notes,active",
      )
      .eq("organization_id", organizationId)
      .order("active", { ascending: false })
      .order("name"),
    supabase
      .from("chart_of_accounts")
      .select(
        "id,organization_id,parent_id,code,name,kind,active,dre_group,cash_flow_activity",
      )
      .eq("organization_id", organizationId)
      .order("kind")
      .order("code")
      .order("name"),
    supabase
      .from("cost_centers")
      .select("id,organization_id,name,active")
      .eq("organization_id", organizationId)
      .order("active", { ascending: false })
      .order("name"),
    supabase
      .from("financial_tags")
      .select("id,organization_id,name,color,active")
      .eq("organization_id", organizationId)
      .order("active", { ascending: false })
      .order("name"),
    supabase
      .from("customers")
      .select("id,organization_id,full_name,active")
      .eq("organization_id", organizationId)
      .is("merged_into_customer_id", null)
      .order("full_name")
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("financial_entry_summary")
      .select(
        "id,organization_id,source,kind,description,issue_date,due_date,total_cents,settled_cents,remaining_cents,status,chart_account_id,cost_center_id,preferred_financial_account_id,counterparty_kind,customer_id,supplier_id,document_number,canceled_at,cancellation_reason",
      )
      .eq("organization_id", organizationId)
      .order("due_date", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("financial_entry_tags")
      .select("entry_id,tag_id")
      .eq("organization_id", organizationId)
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("financial_settlements")
      .select(
        "id,entry_id,financial_account_id,created_by,kind,source_settlement_id,amount_cents,settled_on,payment_method,reference",
      )
      .eq("organization_id", organizationId)
      .order("settled_on", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("appointment_cash_activity")
      .select(
        "payment_transaction_id,payment_order_id,organization_id,appointment_id,customer_id,payment_mode,provider,kind,amount_cents,signed_cents,occurred_at,financial_account_id,needs_reconciliation,conciliation_at,reconciliation_id,reconciliation_label,cash_remaining_cents,can_manage_cash_receipt",
      )
      .eq("organization_id", organizationId)
      .order("occurred_at", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("commission_payout_settlements")
      .select(
        "id,organization_id,payout_id,financial_account_id,amount_cents,paid_on,document_number,tags,payment_method,reference,created_by",
      )
      .eq("organization_id", organizationId)
      .order("paid_on", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("commission_payout_settlement_reversals")
      .select(
        "id,organization_id,settlement_id,amount_cents,reversed_on,reason,created_by",
      )
      .eq("organization_id", organizationId)
      .order("reversed_on", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("commission_payouts")
      .select("id,barber_id")
      .eq("organization_id", organizationId)
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("payment_account_mappings")
      .select("id,organization_id,provider,payment_mode,financial_account_id")
      .eq("organization_id", organizationId),
    supabase
      .from("appointment_financial_summary")
      .select(
        "appointment_id,captured_cents,refunded_cents,net_paid_cents,outstanding_cents,financial_status",
      )
      .eq("organization_id", organizationId)
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("appointments")
      .select(
        "id,organization_id,customer_id,barber_id,status,payment_mode,service_period,total_cents_snapshot,created_at",
      )
      .eq("organization_id", organizationId)
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("appointment_items")
      .select("appointment_id,service_name_snapshot,position")
      .eq("organization_id", organizationId)
      .order("position")
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("barbers")
      .select("id,display_name,auth_user_id")
      .eq("organization_id", organizationId)
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("organizations")
      .select("timezone")
      .eq("id", organizationId)
      .maybeSingle(),
    supabase.from("barber_cash_sessions")
      .select(
        "id,organization_id,barber_id,business_date,status,expected_cents,reconciled_cents,variance_cents,variance_reason",
      )
      .eq("organization_id", organizationId)
      .order("business_date", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase.from("barber_cash_receipts")
      .select("id,cash_session_id,appointment_id,payment_transaction_id,financial_account_id,amount_cents,payment_method,status,created_at,created_by")
      .eq("organization_id", organizationId)
      .order("created_at", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase.from("barber_cash_movements")
      .select("id,organization_id,cash_session_id,barber_id,kind,description,issue_date,due_date,amount_cents,financial_account_id,counterparty_name_snapshot,status,created_at,financial_entry_id,created_by")
      .eq("organization_id", organizationId)
      .order("created_at", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase.from("barber_cash_reconciliations")
      .select("id,cash_session_id")
      .eq("organization_id", organizationId)
      .order("reconciled_at", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase.from("profiles")
      .select("id,display_name")
      .eq("id", context.userId)
      .maybeSingle(),
  ]);
  const timezone =
    (
      requireData(organization, "Organização financeira") as {
        timezone?: string;
      } | null
    )?.timezone ?? DEFAULT_FINANCIAL_TIMEZONE;
  const activityRows = requireData(
    appointmentActivity,
    "Recebimentos de agendamento",
  ) as AppointmentCashActivityRecord[];
  const cashReceiptRows = (requireData(barberCashReceipts, "Recebimentos dos caixas") as BarberCashReceiptRecord[]);
  const cashMovementRows = (requireData(barberCashMovements, "Movimentações dos caixas") as BarberCashMovementRecord[]);
  const cashReconciliationRows = requireData(barberCashReconciliations, "Conciliações dos caixas") as Array<{ id: number; cash_session_id: string }>;
  const reconciliationIdBySessionId = new Map(cashReconciliationRows.map((item) => [item.cash_session_id, item.id]));
  const receiptByPaymentTransactionId = new Map(cashReceiptRows.filter((item) => item.payment_transaction_id).map((item) => [item.payment_transaction_id!, item]));
  const barberRows = requireData(barbers, "Profissionais financeiros") as Array<{ id: string; display_name: string; auth_user_id: string | null }>;
  const cashActorNames: Record<string, string> = {};
  const profileName = (managerProfile.data as { display_name?: string | null } | null)?.display_name;
  if (profileName) cashActorNames[context.userId] = firstNameOfDisplayName(profileName);
  barberRows.forEach((barber) => {
    if (barber.auth_user_id) cashActorNames[barber.auth_user_id] = firstNameOfDisplayName(barber.display_name);
  });
  const cashMovementsWithReconciliation = cashMovementRows.map((movement) => ({
    ...movement,
    reconciliation_id: reconciliationIdBySessionId.get(movement.cash_session_id) ?? null,
  }));
  const commissionSettlementRows = requireData(
    commissionSettlements,
    "Pagamentos de comissão",
  ) as Array<{
    id: string;
    organization_id: string;
    payout_id: string;
    financial_account_id: string;
    amount_cents: number;
    paid_on: string;
    document_number: string | null;
    tags: string | null;
    payment_method: string;
    reference: string | null;
    created_by: string | null;
  }>;
  const commissionSettlementReversalRows = requireData(
    commissionSettlementReversals,
    "Estornos de comissão",
  ) as Array<{
    id: string;
    organization_id: string;
    settlement_id: string;
    amount_cents: number;
    reversed_on: string;
    reason: string;
    created_by: string | null;
  }>;
  const commissionPayoutRows = requireData(
    commissionPayouts,
    "Lotes de comissão",
  ) as Array<{ id: string; barber_id: string }>;
  const barberByPayoutId = new Map(
    commissionPayoutRows.map((item) => [item.id, item.barber_id]),
  );
  const financialRows = requireData(
    appointmentFinancial,
    "Resumo de pagamentos",
  ) as Array<{
    appointment_id: string;
    captured_cents: number;
    refunded_cents: number;
    net_paid_cents: number;
    outstanding_cents: number;
    financial_status: string;
  }>;
  const financialByAppointment = new Map(
    financialRows.map((item) => [item.appointment_id, item]),
  );
  const statusByAppointment = new Map(
    financialRows.map((item) => [item.appointment_id, item.financial_status]),
  );
  const appointmentRows = requireData(
    appointments,
    "Agendamentos financeiros",
  ) as Array<{
    id: string;
    organization_id: string;
    customer_id: string;
    barber_id: string;
    status: string;
    payment_mode: string;
    service_period: string;
    total_cents_snapshot: number;
    created_at: string;
  }>;
  const appointmentById = new Map(
    appointmentRows.map((item) => [item.id, item]),
  );
  const barberById = new Map(
    (
      requireData(barbers, "Profissionais financeiros") as Array<{
        id: string;
        display_name: string;
      }>
    ).map((item) => [item.id, item.display_name]),
  );
  const itemNamesByAppointment = new Map<string, string[]>();
  (
    requireData(appointmentItems, "Itens financeiros") as Array<{
      appointment_id: string;
      service_name_snapshot: string;
    }>
  ).forEach((item) =>
    itemNamesByAppointment.set(item.appointment_id, [
      ...(itemNamesByAppointment.get(item.appointment_id) ?? []),
      item.service_name_snapshot,
    ]),
  );
  const customerById = new Map(
    (
      requireData(customers, "Clientes financeiros") as Array<{
        id: string;
        full_name: string;
      }>
    ).map((item) => [item.id, item.full_name]),
  );
  const appointmentReceivables: AppointmentReceivableRecord[] =
    appointmentRows.flatMap((appointment) => {
      const financial = financialByAppointment.get(appointment.id);
      const dueDate = appointmentServiceDateKey(
        appointment.service_period,
        timezone,
      );
      if (
        !isReceivableAppointmentStatus(appointment.status) ||
        !dueDate ||
        !financial ||
        financial.outstanding_cents <= 0
      )
        return [];
      const services =
        itemNamesByAppointment
          .get(appointment.id)
          ?.filter(Boolean)
          .join(" + ") || "Atendimento";
      return [
        {
          appointment_id: appointment.id,
          organization_id: appointment.organization_id,
          customer_id: appointment.customer_id,
          customer_name: customerById.get(appointment.customer_id) ?? "Cliente",
          description: `${services} · Profissional: ${barberById.get(appointment.barber_id) ?? "Não informado"}`,
          amount_cents: appointment.total_cents_snapshot,
          issue_date: new Intl.DateTimeFormat("en-CA", {
            timeZone: timezone,
          }).format(new Date(appointment.created_at)),
          due_date: dueDate,
          document_number: `ATD-${appointment.id.slice(0, 8).toUpperCase()}`,
          outstanding_cents: financial.outstanding_cents,
          net_paid_cents: financial.net_paid_cents,
        },
      ];
    });
  return {
    organizationId,
    timezone,
    billingStatus: context.billingStatus,
    accounts: requireData(
      accounts,
      "Contas financeiras",
    ) as FinancialAccountRecord[],
    balances: requireData(
      balances,
      "Saldos das contas",
    ) as FinancialAccountBalanceRecord[],
    suppliers: requireData(suppliers, "Fornecedores") as SupplierRecord[],
    chartAccounts: requireData(
      chartAccounts,
      "Plano de contas",
    ) as ChartAccountRecord[],
    costCenters: requireData(
      costCenters,
      "Centros de custo",
    ) as CostCenterRecord[],
    tags: requireData(tags, "Tags financeiras") as FinancialTagRecord[],
    customers: requireData(customers, "Clientes financeiros") as Pick<
      CustomerRecord,
      "id" | "organization_id" | "full_name" | "active"
    >[],
    entries: requireData(
      entries,
      "Lançamentos financeiros",
    ) as FinancialEntryRecord[],
    entryTags: requireData(
      entryTags,
      "Tags dos lançamentos",
    ) as FinancialEntryTagRecord[],
    settlements: requireData(
      settlements,
      "Liquidações",
    ) as FinancialSettlementRecord[],
    appointmentActivity: activityRows.map((item) => {
      const appointment = appointmentById.get(item.appointment_id);
      const services =
        itemNamesByAppointment
          .get(item.appointment_id)
          ?.filter(Boolean)
          .join(" + ") || "Atendimento";
      const barber = appointment
        ? barberById.get(appointment.barber_id)
        : undefined;
      return {
        ...item,
        created_by: receiptByPaymentTransactionId.get(item.payment_transaction_id)?.created_by ?? null,
        display_description: `${services} · Profissional: ${barber ?? "Não informado"}`,
        financial_status:
          statusByAppointment.get(item.appointment_id) ?? "UNPAID",
      };
    }),
    commissionSettlements: commissionSettlementRows.map((item) => ({
      ...item,
      barber_id: barberByPayoutId.get(item.payout_id) ?? "",
    })),
    commissionSettlementReversals: commissionSettlementReversalRows,
    mappings: requireData(
      mappings,
      "Mapeamentos de recebimento",
    ) as PaymentAccountMappingRecord[],
    appointmentReceivables,
    barberCashSessions: barberCashSessions.error
      ? []
      : (requireData(barberCashSessions, "Caixas dos profissionais") as Array<{
          id: string;
          organization_id: string;
          barber_id: string;
          business_date: string;
          status: "OPEN" | "RECONCILED";
          expected_cents: number;
          reconciled_cents: number | null;
          variance_cents: number | null;
          variance_reason: string | null;
        }>),
    barberCashReceipts: cashReceiptRows,
    barberCashMovements: cashMovementsWithReconciliation,
    barberNames: Object.fromEntries(barberById),
    cashActorNames,
  };
}

export async function loadFinancialReportsData() {
  const { context, supabase, organizationId } = await managerClient();
  const now = new Date();
  const from = new Date(now.getFullYear(), now.getMonth() - 11, 1)
    .toISOString()
    .slice(0, 10);
  const to = new Date(now.getFullYear(), now.getMonth() + 1, 0)
    .toISOString()
    .slice(0, 10);
  const [
    facts,
    customers,
    barbers,
    locations,
    chartAccounts,
    costCenters,
    accounts,
    budgetVersions,
    commissionDetails,
    tags,
    projectsModule,
    entryTags,
    settlements,
    receiptClassifications,
    cashClosures,
    cashClosureSessions,
    cashClosureReceipts,
    cashClosureAppointments,
  ] = await Promise.all([
    supabase
      .from("financial_reporting_facts")
      .select("*")
      .eq("organization_id", organizationId)
      .gte("fact_date", from)
      .lte("fact_date", to)
      .order("fact_date", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("customers")
      .select("id,organization_id,full_name,active")
      .eq("organization_id", organizationId)
      .is("merged_into_customer_id", null)
      .order("full_name")
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("barbers")
      .select(
        "id,organization_id,location_id,display_name,bio,avatar_url,whatsapp_e164,active",
      )
      .eq("organization_id", organizationId)
      .order("display_name")
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("locations")
      .select("id,organization_id,name,address,active")
      .eq("organization_id", organizationId)
      .order("name"),
    supabase
      .from("chart_of_accounts")
      .select(
        "id,organization_id,parent_id,code,name,kind,active,dre_group,cash_flow_activity",
      )
      .eq("organization_id", organizationId)
      .order("code"),
    supabase
      .from("cost_centers")
      .select("id,organization_id,name,active")
      .eq("organization_id", organizationId)
      .order("name"),
    supabase
      .from("financial_accounts")
      .select(
        "id,organization_id,kind,name,bank_code,branch,account_number,description,opening_balance_cents,active",
      )
      .eq("organization_id", organizationId)
      .order("name"),
    supabase
      .from("financial_budget_versions")
      .select("id,organization_id,budget_id,version_number,status,approved_at")
      .eq("organization_id", organizationId)
      .order("version_number", { ascending: false })
      .limit(100),
    supabase
      .from("commission_service_details")
      .select("*")
      .eq("organization_id", organizationId)
      .order("service_date", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("financial_tags")
      .select("id,name,active")
      .eq("organization_id", organizationId),
    supabase
      .from("organization_module_entitlements")
      .select("enabled")
      .eq("organization_id", organizationId)
      .eq("module_key", "projects")
      .maybeSingle(),
    supabase
      .from("financial_entry_tags")
      .select("entry_id,tag_id")
      .eq("organization_id", organizationId)
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("financial_settlements")
      .select("id,entry_id")
      .eq("organization_id", organizationId)
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("appointment_receipt_classifications")
      .select("payment_transaction_id,tag_ids")
      .eq("organization_id", organizationId)
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("barber_cash_reconciliations")
      .select("id,organization_id,cash_session_id,reconciled_on,reconciled_at,reconciled_cents")
      .eq("organization_id", organizationId)
      .order("id", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("barber_cash_sessions")
      .select("id,organization_id,barber_id,reconciled_by_name")
      .eq("organization_id", organizationId)
      .eq("status", "RECONCILED")
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("barber_cash_receipts")
      .select("id,organization_id,cash_session_id,appointment_id,financial_account_id,amount_cents,payment_method,created_at,status")
      .eq("organization_id", organizationId)
      .eq("status", "RECONCILED")
      .order("created_at", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("appointments")
      .select("id,organization_id,customer_id")
      .eq("organization_id", organizationId)
      .limit(MANAGER_ROW_LIMIT),
  ]);
  const tagNames = new Map(
    (
      requireData(tags, "Tags dos relatórios") as Array<{
        id: string;
        name: string;
      }>
    ).map((tag) => [tag.id, tag.name]),
  );
  const reportTags = requireData(tags, "Tags dos relatórios") as Array<{
    id: string;
    name: string;
    active: boolean;
  }>;
  const entryTagNames = new Map<string, string[]>();
  (
    requireData(entryTags, "Tags dos lançamentos") as Array<{
      entry_id: string;
      tag_id: string;
    }>
  ).forEach((item) => {
    const name = tagNames.get(item.tag_id);
    if (name)
      entryTagNames.set(item.entry_id, [
        ...(entryTagNames.get(item.entry_id) ?? []),
        name,
      ]);
  });
  const settlementEntryIds = new Map(
    (
      requireData(settlements, "Liquidações dos relatórios") as Array<{
        id: string;
        entry_id: string;
      }>
    ).map((item) => [item.id, item.entry_id]),
  );
  const receiptTagNames = new Map<string, string[]>();
  (
    requireData(receiptClassifications, "Tags dos recebimentos") as Array<{
      payment_transaction_id: string;
      tag_ids: string[] | null;
    }>
  ).forEach((item) =>
    receiptTagNames.set(
      item.payment_transaction_id,
      (item.tag_ids ?? [])
        .map((id) => tagNames.get(id))
        .filter((name): name is string => Boolean(name)),
    ),
  );
  const reportFacts = (
    requireData(facts, "Fatos financeiros") as FinancialReportingFactRecord[]
  ).map((fact) => ({
    ...fact,
    tag_names:
      fact.source_type === "APPOINTMENT_PAYMENT"
        ? (receiptTagNames.get(fact.source_id) ?? [])
        : (entryTagNames.get(
            fact.source_type === "FINANCIAL_SETTLEMENT"
              ? (settlementEntryIds.get(fact.source_id) ?? "")
              : fact.source_id,
          ) ?? []),
  }));
  const reportCustomers = requireData(customers, "Clientes financeiros") as Pick<
    CustomerRecord,
    "id" | "organization_id" | "full_name" | "active"
  >[];
  const reportBarbers = requireData(barbers, "Profissionais financeiros") as BarberRecord[];
  const reportAccounts = requireData(accounts, "Contas financeiras") as FinancialAccountRecord[];
  const customerNames = new Map(reportCustomers.map((customer) => [customer.id, customer.full_name]));
  const barberNames = new Map(reportBarbers.map((barber) => [barber.id, barber.display_name]));
  const accountNames = new Map(reportAccounts.map((account) => [account.id, account.name]));
  const appointmentCustomers = new Map(
    (requireData(cashClosureAppointments, "Agendamentos dos fechamentos") as Array<{ id: string; customer_id: string }>).map(
      (appointment) => [appointment.id, appointment.customer_id],
    ),
  );
  const sessionById = new Map(
    (requireData(cashClosureSessions, "Caixas fechados") as Array<{ id: string; barber_id: string; reconciled_by_name: string | null }>).map(
      (session) => [session.id, session],
    ),
  );
  const receiptsBySession = new Map<string, BarberCashClosureReportRecord["launches"]>();
  (requireData(cashClosureReceipts, "Lançamentos dos fechamentos") as Array<{
    id: string;
    cash_session_id: string;
    appointment_id: string;
    financial_account_id: string;
    amount_cents: number;
    payment_method: string;
    created_at: string;
  }>).forEach((receipt) => {
    const customerId = appointmentCustomers.get(receipt.appointment_id);
    const launch = {
      id: receipt.id,
      customer_name: customerNames.get(customerId ?? "") ?? "Cliente não informado",
      transaction_date: receipt.created_at,
      amount_cents: receipt.amount_cents,
      financial_account_name: accountNames.get(receipt.financial_account_id) ?? "Conta não informada",
      payment_method: receipt.payment_method,
    };
    receiptsBySession.set(receipt.cash_session_id, [...(receiptsBySession.get(receipt.cash_session_id) ?? []), launch]);
  });
  const cashClosureRows = (requireData(cashClosures, "Fechamentos de caixa") as Array<{
    id: number;
    cash_session_id: string;
    reconciled_on: string;
    reconciled_at: string;
    reconciled_cents: number;
  }>).map((closure): BarberCashClosureReportRecord => {
    const session = sessionById.get(closure.cash_session_id);
    const barberId = session?.barber_id ?? "";
    return {
      id: closure.id,
      cash_session_id: closure.cash_session_id,
      barber_id: barberId,
      barber_name: barberNames.get(barberId) ?? "Profissional não informado",
      reconciled_on: closure.reconciled_on,
      reconciled_at: closure.reconciled_at,
      reconciled_by_name: session?.reconciled_by_name ?? "Administrador",
      reconciled_cents: closure.reconciled_cents,
      launches: (receiptsBySession.get(closure.cash_session_id) ?? []).sort((a, b) => a.transaction_date.localeCompare(b.transaction_date)),
    };
  });
  return {
    organizationId,
    billingStatus: context.billingStatus,
    from,
    to,
    facts: reportFacts,
    customers: reportCustomers,
    barbers: reportBarbers,
    locations: requireData(
      locations,
      "Unidades financeiras",
    ) as LocationRecord[],
    chartAccounts: requireData(
      chartAccounts,
      "Plano de contas",
    ) as ChartAccountRecord[],
    costCenters: requireData(
      costCenters,
      "Centros de custo",
    ) as CostCenterRecord[],
    accounts: reportAccounts,
    tags: reportTags,
    projectsModuleEnabled: projectsModule.error ? false : Boolean(projectsModule.data?.enabled),
    budgetVersions: requireData(
      budgetVersions,
      "Versões de orçamento",
    ) as FinancialBudgetVersionRecord[],
    commissionDetails: requireData(
      commissionDetails,
      "Detalhes de comissão",
    ) as FinancialCommissionDetailRecord[],
    barberCashClosures: cashClosureRows,
  };
}

export async function loadModulesData() {
  const { context, supabase, organizationId } = await managerClient();
  const [modules, entitlements, prices, assignment, kanbanPrices, kanbanBilling, subscription, organization, contractsPrices, contractsBilling] = await Promise.all([
    supabase
      .from("platform_modules")
      .select("key,name,description,active")
      .eq("active", true)
      .order("name"),
    supabase
      .from("organization_module_entitlements")
      .select("module_key,enabled,changed_at,data_retention_until,data_retention_status")
      .eq("organization_id", organizationId),
    supabase
      .from("platform_module_price_versions")
      .select("module_key,monthly_price_cents,effective_from,effective_until,stripe_test_price_id,stripe_live_price_id,currency")
      .order("effective_from", { ascending: false }),
    supabase.from("organization_product_assignments").select("product_key").eq("organization_id", organizationId).maybeSingle(),
    supabase.from("platform_kanban_price_versions").select("id,product_key,monthly_price_cents,contract_version,contract_body,retired_at"),
    supabase.from("organization_kanban_billing").select("price_version_id,charge_starts_at").eq("organization_id", organizationId).maybeSingle(),
    supabase.from("saas_subscriptions").select("current_period_ends_at").eq("organization_id", organizationId).maybeSingle(),
    supabase.from("organizations").select("timezone").eq("id", organizationId).maybeSingle(),
    supabase.from("platform_contracts_price_versions").select("id,product_key,monthly_price_cents,contract_version,contract_body,retired_at"),
    supabase.from("organization_contracts_billing").select("price_version_id,charge_starts_at").eq("organization_id", organizationId).maybeSingle(),
  ]);
  return {
    organizationId,
    billingStatus: context.billingStatus,
    productKey: assignment.data?.product_key ?? null,
    kanbanPrices: (kanbanPrices.data ?? []) as { id: string; product_key: string; monthly_price_cents: number; contract_version: string; contract_body: string; retired_at: string | null }[],
    kanbanBilling: kanbanBilling.data as { price_version_id: string; charge_starts_at: string | null } | null,
    contractsPrices: (contractsPrices.data ?? []) as { id: string; product_key: string; monthly_price_cents: number; contract_version: string; contract_body: string; retired_at: string | null }[],
    contractsBilling: contractsBilling.data as { price_version_id: string; charge_starts_at: string | null } | null,
    nextChargeAt: subscription.data?.current_period_ends_at ?? null,
    timezone: organization.data?.timezone ?? "America/Sao_Paulo",
    modules: requireData(modules, "Módulos") as {
      key: string;
      name: string;
      description: string;
      active: boolean;
    }[],
    entitlements: requireData(entitlements, "Ativações de módulos") as {
      module_key: string;
      enabled: boolean;
      changed_at: string;
      data_retention_until: string | null;
      data_retention_status: "NONE" | "PENDING_DELETION" | "RESTORED" | "DELETED";
    }[],
    prices: prices.error
      ? []
      : (requireData(prices, "Preços de módulos") as {
          module_key: string;
          monthly_price_cents: number;
          effective_from: string;
          effective_until: string | null;
          stripe_test_price_id: string | null;
          stripe_live_price_id: string | null;
          currency: string;
        }[]),
  };
}

export async function loadSubscriptionPlansData() {
  const { context, supabase, organizationId } = await managerClient();
  const [plans, versions, planServices, services, module] = await Promise.all([
    supabase
      .from("subscription_plans")
      .select("id,organization_id,name,description,external_link,contract_body_override,active,archived_at,created_at")
      .eq("organization_id", organizationId)
      .order("archived_at", { ascending: true, nullsFirst: true })
      .order("active", { ascending: false })
      .order("name"),
    supabase
      .from("subscription_plan_versions")
      .select(
        "id,plan_id,version,model,price_cents,billing_period,duration_months,sessions_per_cycle,payment_method,contract_version,bundle_scheduling_mode,bundle_service_id,bundle_sessions_per_week,bundle_sessions_per_month,bundle_session_duration_minutes,bundle_total_sessions,bundle_price_per_session_cents,bundle_entry_cents,bundle_installment_count,bundle_discount_type,bundle_discount_value",
      )
      .eq("organization_id", organizationId)
      .order("version", { ascending: false }),
    supabase
      .from("subscription_plan_services")
      .select("plan_version_id,service_id,service_name_snapshot,position")
      .eq("organization_id", organizationId)
      .order("position"),
    supabase
      .from("services")
      .select(
        "id,name,description,price_cents,duration_minutes,accepts_subscription,active",
      )
      .eq("organization_id", organizationId)
      .eq("active", true)
      .eq("accepts_subscription", true)
      .order("name"),
    supabase
      .from("organization_module_entitlements")
      .select("enabled")
      .eq("organization_id", organizationId)
      .eq("module_key", "subscription_plans")
      .maybeSingle(),
  ]);
  type PlanRow = {
    id: string;
    organization_id: string;
    name: string;
    description: string | null;
    external_link: string | null;
    contract_body_override: string | null;
    active: boolean;
    archived_at: string | null;
    created_at: string;
  };
  type VersionRow = {
    id: string;
    plan_id: string;
    version: number;
    model: string;
    price_cents: number;
    billing_period: "BIWEEKLY" | "MONTHLY";
    duration_months: number;
    sessions_per_cycle: number;
    payment_method: string;
    contract_version: string;
    bundle_scheduling_mode: "FREE" | "FIXED" | null;
    bundle_service_id: string | null;
    bundle_sessions_per_week: number | null;
    bundle_sessions_per_month: number | null;
    bundle_session_duration_minutes: number | null;
    bundle_total_sessions: number | null;
    bundle_price_per_session_cents: number | null;
    bundle_entry_cents: number | null;
    bundle_installment_count: number | null;
    bundle_discount_type: "NONE" | "FIXED" | "PERCENT" | null;
    bundle_discount_value: number | null;
  };
  type PlanServiceRow = {
    plan_version_id: string;
    service_id: string;
    service_name_snapshot: string;
    position: number;
  };
  type EligibleServiceRow = {
    id: string;
    name: string;
    description: string | null;
    price_cents: number;
    duration_minutes: number;
    accepts_subscription: boolean;
    active: boolean;
  };
  return {
    organizationId,
    billingStatus: context.billingStatus,
    subscriptionModuleEnabled: module.error ? false : Boolean(module.data?.enabled),
    plans: requireData(plans, "Planos") as PlanRow[],
    versions: requireData(versions, "Versões de planos") as VersionRow[],
    planServices: requireData(planServices, "Serviços dos planos") as PlanServiceRow[],
    services: requireData(
      services,
      "Serviços elegíveis",
    ) as EligibleServiceRow[],
  };
}

export async function loadSettingsData() {
  const { context, supabase, organizationId } = await managerClient();
  const [
    authResult,
    organization,
    locations,
    merchant,
    googleCalendar,
    subscription,
    whatsappResult,
    environments,
    environmentIssues,
    professionalFunctions,
    dateBlocks,
    organizationAudiences,
  ] = await Promise.all([
    supabase.auth.getUser(),
    supabase
      .from("organizations")
      .select("*")
      .eq("id", organizationId)
      .single(),
    supabase
      .from("locations")
      .select("*")
      .eq("organization_id", organizationId)
      .order("active", { ascending: false }),
    supabase
      .from("merchant_accounts")
      .select("status,external_account_id,connected_at,token_expires_at")
      .eq("organization_id", organizationId)
      .eq("provider", "MERCADO_PAGO")
      .maybeSingle(),
    supabase
      .from("google_calendar_connections")
      .select("id,google_account_email,status,connected_at,last_sync_at,last_error")
      .eq("organization_id", organizationId)
      .eq("target_type", "ORGANIZATION")
      .maybeSingle(),
    supabase
      .from("saas_subscriptions")
      .select(
        "status,trial_ends_at,current_period_ends_at,grace_ends_at,retention_ends_at",
      )
      .eq("organization_id", organizationId)
      .maybeSingle(),
    supabase.rpc("get_whatsapp_connection_status", {
      p_organization_id: organizationId,
    }),
    supabase
      .from("agenda_environments")
      .select("id,organization_id,location_id,name,sort_order,max_simultaneous_appointments,active")
      .eq("organization_id", organizationId)
      .order("sort_order")
      .order("name"),
    supabase
      .from("agenda_environment_assignment_issues")
      .select("id,organization_id,location_id,work_interval_id,appointment_id,reason,details,resolved_at,created_at")
      .eq("organization_id", organizationId)
      .is("resolved_at", null)
      .order("created_at"),
    supabase
      .from("professional_functions")
      .select("id,organization_id,name,created_at")
      .eq("organization_id", organizationId)
      .order("name"),
    supabase
      .from("organization_date_blocks")
      .select("id,organization_id,block_type,name,description,holiday_scope,recurrence,start_date,end_date,start_time,end_time")
      .eq("organization_id", organizationId)
      .order("start_date"),
    supabase
      .from("organization_audiences")
      .select("organization_id,audience_key,name,active,sort_order,is_default,created_at")
      .eq("organization_id", organizationId)
      .order("sort_order")
      .order("name"),
  ]);
  const professionalFunctionsMigrationPending = Boolean(
    professionalFunctions.error && (
      ["PGRST205", "42P01"].includes(professionalFunctions.error.code) ||
      /professional_functions.*(?:does not exist|schema cache)|could not find.*professional_functions.*schema cache/i.test(professionalFunctions.error.message)
    ),
  );
  return {
    organizationId,
    billingStatus: context.billingStatus,
    accountEmail: authResult.error
      ? null
      : (authResult.data.user?.email ?? null),
    organization: requireData(
      organization,
      "Organização",
    ) as OrganizationRecord,
    locations: requireData(locations, "Unidade") as LocationRecord[],
    merchant: requireData(
      merchant,
      "Mercado Pago",
    ) as MerchantAccountRecord | null,
    googleCalendar: requireData(googleCalendar, "Google Agenda") as {
      id: string; google_account_email: string; status: string; connected_at: string;
      last_sync_at: string | null; last_error: string | null;
    } | null,
    subscription: requireData(
      subscription,
      "Assinatura",
    ) as SubscriptionRecord | null,
    whatsapp: whatsappResult.error
      ? null
      : (whatsappResult.data as WhatsAppSettingsStatus),
    environments: requireData(environments, "Ambientes") as AgendaEnvironmentRecord[],
    environmentIssues: requireData(environmentIssues, "Pendências de ambientes") as AgendaEnvironmentAssignmentIssueRecord[],
    professionalFunctions: professionalFunctionsMigrationPending
      ? []
      : requireData(professionalFunctions, "Funções profissionais") as ProfessionalFunctionRecord[],
    professionalFunctionsAvailable: !professionalFunctionsMigrationPending,
    dateBlocks: requireData(dateBlocks, "Bloqueios de datas") as OrganizationDateBlock[],
    organizationAudiences: requireData(organizationAudiences, "Públicos do estabelecimento") as import("./types").OrganizationAudienceRecord[],
  };
}

export async function loadWhatsAppSettingsData() {
  const { context, supabase, organizationId } = await managerClient();
  const organization = requireData(
    await supabase
      .from("organizations")
      .select("id,name")
      .eq("id", organizationId)
      .single(),
    "Organização",
  ) as { id: string; name: string };
  const productAssignment = requireData(
    await supabase
      .from("organization_product_assignments")
      .select("product_key")
      .eq("organization_id", organizationId)
      .maybeSingle(),
    "Sistema do estabelecimento",
  ) as { product_key: string } | null;
  const productKey = parseProductKey(productAssignment?.product_key);
  if (!productKey) throw new Error("Sistema do estabelecimento não configurado.");
  const result = await supabase.rpc("get_whatsapp_connection_status", {
    p_organization_id: organizationId,
  });
  const status: WhatsAppSettingsStatus = result.error
    ? {
        connections: [],
        managerNotification: { phoneE164: null, matchesQrPhone: false },
        automation: {
          booking_client_enabled: true,
          booking_staff_enabled: true,
          reminder_t24_enabled: false,
          reminder_morning_enabled: false,
          reminder_t180_enabled: false,
          reminder_t45_enabled: true,
          message_templates: resolveWhatsAppProductTemplates(productKey, undefined),
          custom_messages: [],
        },
      }
    : (() => {
        const raw = result.data as WhatsAppSettingsStatus & {
          manager_notification?: {
            phone_e164?: string | null;
            matches_qr_phone?: boolean;
          };
        };
        return {
          ...raw,
          automation: {
            ...raw.automation,
            message_templates: resolveWhatsAppProductTemplates(productKey, raw.automation?.message_templates),
          },
          managerNotification: {
            phoneE164: raw.manager_notification?.phone_e164 ?? null,
            matchesQrPhone: raw.manager_notification?.matches_qr_phone === true,
          },
        };
      })();

  const runtimeResult = await supabase.rpc("get_whatsapp_runtime_status", {
    p_organization_id: organizationId,
  });
  if (!runtimeResult.error && runtimeResult.data)
    status.runtime = runtimeResult.data;
  return {
    organizationId,
    productKey,
    billingStatus: context.billingStatus,
    organization,
    status,
    schemaReady: !result.error,
  };
}

export async function loadDashboardData() {
  const { context, supabase, organizationId } = await managerClient();
  const from = new Date(Date.now() - 31 * 86_400_000).toISOString();
  const to = new Date(Date.now() + 93 * 86_400_000).toISOString();
  const [
    organization,
    appointments,
    customers,
    barbers,
    financial,
    payouts,
    whatsappResult,
    payableEntries,
    commissionLedger,
    accountBalances,
    barberCashSessions,
    barberCashReceipts,
    barberCashMovements,
    financialAccounts,
    cashBarbers,
    barberCashReconciliations,
  ] = await Promise.all([
    supabase
      .from("organizations")
      .select("id,name,timezone")
      .eq("id", organizationId)
      .single(),
    supabase
      .from("appointments")
      .select("*")
      .eq("organization_id", organizationId)
      .overlaps("service_period", `[${from},${to})`)
      .order("service_period")
      .limit(500),
    supabase
      .from("customers")
      .select("id,organization_id,full_name,created_at")
      .eq("organization_id", organizationId)
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("barbers")
      .select("id,organization_id,display_name")
      .eq("organization_id", organizationId)
      .eq("active", true)
      .order("display_name"),
    supabase
      .from("appointment_financial_summary")
      .select("appointment_id,outstanding_cents")
      .eq("organization_id", organizationId)
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("commission_payouts")
      .select("*")
      .eq("organization_id", organizationId)
      .eq("status", "OPEN"),
    supabase.rpc("get_whatsapp_connection_status", {
      p_organization_id: organizationId,
    }),
    supabase
      .from("financial_entry_summary")
      .select("kind,due_date,remaining_cents,status")
      .eq("organization_id", organizationId)
      .eq("kind", "EXPENSE")
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("commission_ledger")
      .select("appointment_id,kind,amount_cents,earned_at")
      .eq("organization_id", organizationId)
      .gte("earned_at", from)
      .lte("earned_at", to)
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("financial_account_balances")
      .select("balance_cents")
      .eq("organization_id", organizationId),
    supabase
      .from("barber_cash_sessions")
      .select("id,barber_id,business_date,status,expected_cents,reconciled_cents,variance_cents,variance_reason")
      .eq("organization_id", organizationId)
      .order("business_date", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("barber_cash_receipts")
      .select("id,cash_session_id,appointment_id,financial_account_id,amount_cents,payment_method,status,created_at")
      .eq("organization_id", organizationId)
      .order("created_at", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("barber_cash_movements")
      .select("id,organization_id,cash_session_id,barber_id,kind,description,issue_date,due_date,amount_cents,financial_account_id,counterparty_name_snapshot,status,created_at")
      .eq("organization_id", organizationId)
      .order("created_at", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
    supabase
      .from("financial_accounts")
      .select("id,organization_id,kind,name,bank_code,branch,account_number,description,opening_balance_cents,active")
      .eq("organization_id", organizationId)
      .eq("active", true)
      .order("name"),
    supabase
      .from("barbers")
      .select("id,display_name")
      .eq("organization_id", organizationId)
      .order("display_name"),
    supabase
      .from("barber_cash_reconciliations")
      .select("id,cash_session_id")
      .eq("organization_id", organizationId)
      .order("reconciled_at", { ascending: false })
      .limit(MANAGER_ROW_LIMIT),
  ]);
  const organizationData = requireData(
    organization,
    "Organização",
  ) as Pick<OrganizationRecord, "id" | "name" | "timezone">;
  const todayKey = new Intl.DateTimeFormat("en-CA", {
    timeZone: organizationData.timezone,
  }).format(new Date());
  const todayAppointmentIds = new Set(
    (requireData(appointments, "Agenda") as AppointmentRecord[])
      .filter((appointment) => {
        const period = parsePostgresRange(appointment.service_period);
        return (
          period &&
          new Intl.DateTimeFormat("en-CA", {
            timeZone: organizationData.timezone,
          }).format(period.start) === todayKey &&
          !["CANCELED", "NO_SHOW", "EXPIRED"].includes(appointment.status)
        );
      })
      .map((appointment) => appointment.id),
  );
  const commissionsTodayCents = (
    requireData(commissionLedger, "Ledger de comissão") as Array<{
      appointment_id: string;
      kind: string;
      amount_cents: number;
      earned_at: string;
    }>
  )
    .filter(
      (entry) =>
        todayAppointmentIds.has(entry.appointment_id) &&
        entry.kind === "EARNED" &&
        new Intl.DateTimeFormat("en-CA", {
          timeZone: organizationData.timezone,
        }).format(new Date(entry.earned_at)) === todayKey,
    )
    .reduce((total, entry) => total + entry.amount_cents, 0);
  const reconciliationIdBySessionId = new Map(
    (barberCashReconciliations.error ? [] : requireData(barberCashReconciliations, "Conciliações dos caixas") as Array<{ id: number; cash_session_id: string }>).map((item) => [item.cash_session_id, item.id]),
  );
  return {
    organizationId,
    billingStatus: context.billingStatus,
    organization: organizationData,
    appointments: requireData(appointments, "Agenda") as AppointmentRecord[],
    customers: requireData(customers, "Clientes") as Pick<CustomerRecord, "id" | "organization_id" | "full_name" | "created_at">[],
    barbers: requireData(barbers, "Equipe") as Pick<BarberRecord, "id" | "organization_id" | "display_name">[],
    financial: requireData(financial, "Financeiro") as Pick<FinancialSummaryRecord, "appointment_id" | "outstanding_cents">[],
    openPayouts: requireData(payouts, "Comissões") as CommissionPayoutRecord[],
    whatsapp: whatsappResult.error
      ? null
      : (whatsappResult.data as WhatsAppSettingsStatus),
    payablesTodayCents: (
      requireData(payableEntries, "Contas a pagar") as Array<{
        due_date: string;
        remaining_cents: number;
        status: string;
      }>
    )
      .filter(
        (entry) => entry.due_date === todayKey && entry.status !== "CANCELED",
      )
      .reduce((total, entry) => total + Math.max(entry.remaining_cents, 0), 0),
    commissionsTodayCents,
    cashBalanceCents: (
      requireData(accountBalances, "Saldos das contas") as Array<{
        balance_cents: number;
      }>
    ).reduce((total, account) => total + account.balance_cents, 0),
    barberCashSessions: barberCashSessions.error
      ? []
      : (requireData(barberCashSessions, "Caixas dos profissionais") as Array<{
          id: string;
          barber_id: string;
          business_date: string;
          status: "OPEN" | "RECONCILED";
          expected_cents: number;
          reconciled_cents: number | null;
          variance_cents: number | null;
          variance_reason: string | null;
        }>).map((session) => ({ ...session, reconciliation_id: reconciliationIdBySessionId.get(session.id) ?? null })),
    barberCashReceipts: barberCashReceipts.error
      ? []
      : (requireData(barberCashReceipts, "Recebimentos dos caixas") as BarberCashReceiptRecord[]),
    barberCashMovements: barberCashMovements.error
      ? []
      : (requireData(barberCashMovements, "Movimentações dos caixas") as BarberCashMovementRecord[]),
    financialAccounts: requireData(financialAccounts, "Contas financeiras") as FinancialAccountRecord[],
    barberNames: Object.fromEntries(
      (cashBarbers.error ? [] : requireData(cashBarbers, "Equipe dos caixas") as Array<{ id: string; display_name: string }>).map((barber) => [barber.id, barber.display_name]),
    ),
  };
}
