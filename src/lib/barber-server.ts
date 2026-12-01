import { getSupabaseServerClient } from "@/lib/supabase/server";
import type {
  BarberAccessState,
  BarberAccountBalance,
  BarberAccountProfile,
  BarberAppContext,
  BarberAppointment,
  BarberAppointmentItem,
  BarberCashReceipt,
  BarberCashMovement,
  BarberCashSession,
  BarberCashChartAccount,
  BarberCashCostCenter,
  BarberCashTag,
  BarberCashSupplier,
  BarberCustomer,
  BarberEnvironment,
  BarberFinancialAccount,
  BarberLoginOrganization,
  BarberProfessional,
  BarberService,
  BarberProject,
  BarberProjectBoard,
  BarberProjectEngagement,
  BarberProjectLink,
} from "@/components/connected-barber/types";
import { normalizeTenantSlug } from "@/components/connected-client/format";
import { localDateTimeToIso } from "@/components/connected-manager/format";
import { parseProductKey } from "@/lib/product-context";
import { getPublishedProductIdentity } from "@/lib/product-identity-server";
import type { ProductKey } from "@/lib/product-context";

function rows<T>(value: T[] | null | undefined): T[] {
  return value ?? [];
}

async function listBarberContexts(slug?: string | null): Promise<BarberAppContext[]> {
  const supabase = await getSupabaseServerClient();
  if (!supabase) return [];
  const { data, error } = await supabase.rpc("get_my_barber_app_context", {
    p_organization_slug: slug ?? null,
  });
  if (error) return [];
  const contexts = rows(data as Omit<BarberAppContext, "product_key" | "product_identity">[]);
  const organizationIds = contexts.map((context) => context.organization_id);
  const { data: kanbanEntitlements } = organizationIds.length
    ? await supabase.from("organization_module_entitlements").select("organization_id,enabled")
      .eq("module_key", "kanban").in("organization_id", organizationIds)
    : { data: [] };
  const kanbanEnabled = new Set((kanbanEntitlements ?? []).filter((item) => item.enabled).map((item) => item.organization_id));
  const productContexts = await Promise.all(contexts.map(async (context) => {
    const { data: publicEntry } = await supabase.rpc("get_public_client_entry_context", {
      p_booking_public_id: null,
      p_organization_slug: context.organization_slug,
    });
    const entry = publicEntry as { product_key?: unknown } | null;
    return { context, productKey: parseProductKey(entry?.product_key) ?? "los-barberos" };
  }));
  const identities = new Map<ProductKey, Awaited<ReturnType<typeof getPublishedProductIdentity>>>();
  await Promise.all([...new Set(productContexts.map(({ productKey }) => productKey))].map(async (productKey) => {
    identities.set(productKey, await getPublishedProductIdentity(productKey));
  }));
  return productContexts.map(({ context, productKey }) => ({
    ...context,
    product_key: productKey,
    product_identity: identities.get(productKey) ?? null,
    kanban_access_enabled: kanbanEnabled.has(context.organization_id),
    organization_logo_url: context.organization_logo_path
      ? supabase.storage.from("organization-logos").getPublicUrl(context.organization_logo_path).data.publicUrl
      : null,
  }));
}

export async function getBarberLoginOrganization(slug: string | null | undefined): Promise<BarberLoginOrganization | null> {
  const normalizedSlug = normalizeTenantSlug(slug);
  if (!normalizedSlug) return null;
  const supabase = await getSupabaseServerClient();
  if (!supabase) return null;
  const { data, error } = await supabase.rpc("get_public_client_entry_context", {
    p_booking_public_id: null,
    p_organization_slug: normalizedSlug,
  });
  if (error) return null;
  const entry = data as { organization_name?: unknown; logo_path?: unknown; product_key?: unknown } | null;
  if (!entry || typeof entry.organization_name !== "string") return null;
  const logoPath = typeof entry.logo_path === "string" ? entry.logo_path : null;
  return {
    name: entry.organization_name,
    logoUrl: logoPath ? supabase.storage.from("organization-logos").getPublicUrl(logoPath).data.publicUrl : null,
    productKey: parseProductKey(entry.product_key) ?? "los-barberos",
  };
}

export async function getOrganizationProductKeyBySlug(slug: string | null | undefined): Promise<ProductKey> {
  const organization = await getBarberLoginOrganization(slug);
  return organization?.productKey ?? "los-barberos";
}

export async function getBarberAppContext(slug?: string | null): Promise<BarberAppContext | null> {
  const normalizedSlug = normalizeTenantSlug(slug);
  if (!normalizedSlug) return null;
  const contexts = await listBarberContexts(normalizedSlug);
  return contexts[0] ?? null;
}

export async function listMyBarberOrganizations(): Promise<BarberAppContext[]> {
  return listBarberContexts();
}

export async function getBarberAccessState(): Promise<BarberAccessState | null> {
  const supabase = await getSupabaseServerClient();
  if (!supabase) return null;
  const { data: authData, error: authError } = await supabase.auth.getUser();
  const user = authData.user;
  if (authError || !user) return null;
  const [organizations, profileResult] = await Promise.all([
    listBarberContexts(),
    supabase.from("profiles").select("id,display_name,avatar_url,phone_e164,bio").eq("id", user.id).maybeSingle(),
  ]);
  const profile: BarberAccountProfile = profileResult.data ?? {
    id: user.id,
    display_name: null,
    avatar_url: null,
    phone_e164: null,
    bio: null,
  };
  return { user_id: user.id, email: user.email ?? null, profile, organizations };
}

export async function loadBarberAgenda(slug?: string | null, selectedDate?: string | null) {
  const context = await getBarberAppContext(slug);
  const supabase = await getSupabaseServerClient();
  if (!context || !supabase) return null;
  const now = new Date();
  const requestedDate = selectedDate && /^\d{4}-\d{2}-\d{2}$/u.test(selectedDate) ? new Date(`${selectedDate}T12:00:00.000Z`) : null;
  const isValidRequestedDate = Boolean(requestedDate && !Number.isNaN(requestedDate.getTime()) && requestedDate.toISOString().slice(0, 10) === selectedDate);
  const nextDate = isValidRequestedDate ? new Date(requestedDate!) : null;
  nextDate?.setUTCDate(nextDate.getUTCDate() + 1);
  const nextDateKey = nextDate?.toISOString().slice(0, 10);
  const from = isValidRequestedDate
    ? new Date(localDateTimeToIso(`${selectedDate}T00:00`, context.timezone))
    : new Date(now);
  const to = isValidRequestedDate && nextDateKey
    ? new Date(localDateTimeToIso(`${nextDateKey}T00:00`, context.timezone))
    : new Date(now);
  if (!isValidRequestedDate) {
    from.setDate(from.getDate() - 7);
    to.setDate(to.getDate() + 31);
  }
  const [appointments, appointmentItems, customers, services, professionals, environments, financial, accounts] = await Promise.all([
    supabase.from("appointments").select("id,customer_id,barber_id,environment_id,status,service_period,total_cents_snapshot,payment_mode,notes,source,created_at,whatsapp_response_status").eq("organization_id", context.organization_id).not("status", "in", "(HELD,EXPIRED)").overlaps("service_period", `[${from.toISOString()},${to.toISOString()})`).order("service_period").limit(500),
    supabase.from("appointment_items").select("appointment_id,service_name_snapshot,position").eq("organization_id", context.organization_id).limit(1500),
    supabase.from("customers").select("id,full_name,phone_e164,customer_dependents(id,full_name)").eq("organization_id", context.organization_id).eq("active", true).is("merged_into_customer_id", null).order("full_name").limit(500),
    supabase.from("services").select("id,name,price_cents,duration_minutes").eq("organization_id", context.organization_id).eq("active", true).order("name"),
    supabase.from("barbers").select("id,display_name").eq("organization_id", context.organization_id).eq("active", true).order("display_name"),
    supabase.from("agenda_environments").select("id,name").eq("organization_id", context.organization_id).order("sort_order"),
    supabase.from("appointment_financial_summary").select("appointment_id,outstanding_cents").eq("organization_id", context.organization_id).limit(500),
    context.cash_access_enabled
      ? supabase.from("financial_accounts").select("id,name,kind").eq("organization_id", context.organization_id).eq("active", true).order("name")
      : Promise.resolve({ data: [] }),
  ]);
  const [kanbanBoards, kanbanCards] = context.kanban_access_enabled ? await Promise.all([
    supabase.from("service_kanban_boards").select("id,name").eq("organization_id", context.organization_id),
    supabase.from("service_kanban_cards").select("appointment_id,board_id").eq("organization_id", context.organization_id).not("appointment_id", "is", null).is("archived_at", null),
  ]) : [{ data: [] }, { data: [] }];
  return {
    context,
    kanbanBoards: rows(kanbanBoards.data as { id: string; name: string }[]),
    kanbanCards: rows(kanbanCards.data as { appointment_id: string; board_id: string }[]),
    appointments: rows(appointments.data as BarberAppointment[]),
    appointmentItems: rows(appointmentItems.data as BarberAppointmentItem[]),
    customers: rows(customers.data as BarberCustomer[]),
    services: rows(services.data as BarberService[]),
    professionals: rows(professionals.data as BarberProfessional[]),
    environments: rows(environments.data as BarberEnvironment[]),
    outstandingByAppointment: new Map(rows(financial.data as { appointment_id: string; outstanding_cents: number }[]).map((item) => [item.appointment_id, item.outstanding_cents])),
    accounts: rows(accounts.data as BarberFinancialAccount[]),
  };
}

export async function loadBarberCash(slug?: string | null) {
  const context = await getBarberAppContext(slug);
  const supabase = await getSupabaseServerClient();
  if (!context || !context.cash_access_enabled || !supabase) return null;
  const [sessions, receipts, accounts, appointments, financial, closures, movements, activeCustomers, chartAccounts, costCenters, tags, suppliers] = await Promise.all([
    supabase.from("barber_cash_sessions").select("id,business_date,opened_at,status,expected_cents,reconciled_cents,variance_cents,reconciled_at,reconciled_by_name").eq("organization_id", context.organization_id).eq("barber_id", context.barber_id).order("business_date", { ascending: false }).limit(90),
    supabase.from("barber_cash_receipts").select("id,cash_session_id,appointment_id,payment_transaction_id,financial_account_id,amount_cents,payment_method,notes,status,created_at").eq("organization_id", context.organization_id).eq("received_by_barber_id", context.barber_id).order("created_at", { ascending: false }).limit(500),
    supabase.from("financial_accounts").select("id,name,kind").eq("organization_id", context.organization_id).eq("active", true).order("name"),
    supabase.from("appointments").select("id,customer_id,barber_id,status,service_period,total_cents_snapshot,payment_mode,notes").eq("organization_id", context.organization_id).eq("status", "COMPLETED").order("service_period", { ascending: false }).limit(250),
    supabase.from("appointment_financial_summary").select("appointment_id,outstanding_cents").eq("organization_id", context.organization_id).limit(500),
    supabase.from("barber_cash_reconciliations").select("id,cash_session_id").eq("organization_id", context.organization_id).order("reconciled_at", { ascending: false }).limit(90),
    supabase.from("barber_cash_movements").select("id,cash_session_id,kind,description,issue_date,due_date,amount_cents,chart_account_id,financial_account_id,cost_center_id,counterparty_kind,customer_id,supplier_id,counterparty_name_snapshot,document_number,payment_method,reference,status,financial_entry_id,created_at").eq("organization_id", context.organization_id).eq("barber_id", context.barber_id).order("created_at", { ascending: false }).limit(500),
    supabase.from("customers").select("id,full_name,phone_e164,active").eq("organization_id", context.organization_id).eq("active", true).order("full_name").limit(1000),
    supabase.from("chart_of_accounts").select("id,code,name,kind,active").eq("organization_id", context.organization_id).eq("active", true).order("code"),
    supabase.from("cost_centers").select("id,name,active").eq("organization_id", context.organization_id).eq("active", true).order("name"),
    supabase.from("financial_tags").select("id,name,color,active").eq("organization_id", context.organization_id).eq("active", true).order("name"),
    supabase.from("suppliers").select("id,name,active").eq("organization_id", context.organization_id).eq("active", true).order("name").limit(1000),
  ]);
  const activeAccountRows = rows(accounts.data as BarberFinancialAccount[]);
  const receiptRowsRaw = rows(receipts.data as Array<Omit<BarberCashReceipt, "customer_name" | "financial_account_name">>);
  const movementRowsRaw = rows(movements.data as Array<Omit<BarberCashMovement, "financial_account_name" | "tag_ids">>);
  const appointmentRows = rows(appointments.data as BarberAppointment[]);
  const receiptAppointmentIds = [...new Set(receiptRowsRaw.map((receipt) => receipt.appointment_id))];
  const missingAppointmentIds = receiptAppointmentIds.filter((id) => !appointmentRows.some((appointment) => appointment.id === id));
  const receiptAppointmentsResult = missingAppointmentIds.length > 0
    ? await supabase.from("appointments").select("id,customer_id,barber_id,status,service_period,total_cents_snapshot,payment_mode,notes").eq("organization_id", context.organization_id).in("id", missingAppointmentIds)
    : { data: [] };
  const allAppointmentRows = [...appointmentRows, ...rows(receiptAppointmentsResult.data as BarberAppointment[])];
  const historicalAccountIds = [...new Set([...receiptRowsRaw.map((receipt) => receipt.financial_account_id), ...movementRowsRaw.map((movement) => movement.financial_account_id)])];
  const historicalAccountsResult = historicalAccountIds.length > 0
    ? await supabase.from("financial_accounts").select("id,name,kind").eq("organization_id", context.organization_id).in("id", historicalAccountIds)
    : { data: [] };
  const knownAccounts = [...activeAccountRows, ...rows(historicalAccountsResult.data as BarberFinancialAccount[])].filter((account, index, list) => list.findIndex((item) => item.id === account.id) === index);
  const accountById = new Map(knownAccounts.map((account) => [account.id, account]));
  for (const accountId of historicalAccountIds) {
    if (!accountById.has(accountId)) accountById.set(accountId, { id: accountId, name: "Conta financeira histórica", kind: "BANK" });
  }
  const customerIds = [...new Set([...allAppointmentRows.map((appointment) => appointment.customer_id), ...movementRowsRaw.map((movement) => movement.customer_id).filter((id): id is string => Boolean(id))])];
  const historicalCustomersResult = customerIds.length > 0
    ? await supabase.from("customers").select("id,full_name,phone_e164,active").eq("organization_id", context.organization_id).in("id", customerIds)
    : { data: [] };
  const customerRows = [...rows(activeCustomers.data as BarberCustomer[]), ...rows(historicalCustomersResult.data as BarberCustomer[])].filter((customer, index, list) => list.findIndex((item) => item.id === customer.id) === index);
  const supplierIds = [...new Set(movementRowsRaw.map((movement) => movement.supplier_id).filter((id): id is string => Boolean(id)))];
  const historicalSuppliersResult = supplierIds.length > 0
    ? await supabase.from("suppliers").select("id,name,active").eq("organization_id", context.organization_id).in("id", supplierIds)
    : { data: [] };
  const supplierRows = [...rows(suppliers.data as BarberCashSupplier[]), ...rows(historicalSuppliersResult.data as BarberCashSupplier[])].filter((supplier, index, list) => list.findIndex((item) => item.id === supplier.id) === index);
  const movementIds = movementRowsRaw.map((movement) => movement.id);
  const movementTagsResult = movementIds.length > 0
    ? await supabase.from("barber_cash_movement_tags").select("movement_id,tag_id").eq("organization_id", context.organization_id).in("movement_id", movementIds)
    : { data: [] };
  const tagIdsByMovement = new Map<string, string[]>();
  for (const link of rows(movementTagsResult.data as Array<{ movement_id: string; tag_id: string }>)) tagIdsByMovement.set(link.movement_id, [...(tagIdsByMovement.get(link.movement_id) ?? []), link.tag_id]);
  const customerById = new Map(customerRows.map((item) => [item.id, item.full_name]));
  const appointmentById = new Map(allAppointmentRows.map((item) => [item.id, item]));
  const receiptRows = receiptRowsRaw.map((receipt) => ({
    ...receipt,
    customer_id: appointmentById.get(receipt.appointment_id)?.customer_id ?? "",
    customer_name: customerById.get(appointmentById.get(receipt.appointment_id)?.customer_id ?? "") ?? "Cliente",
    financial_account_name: accountById.get(receipt.financial_account_id)?.name ?? "Conta financeira",
    reference: receipt.notes,
  }));
  const movementRows: BarberCashMovement[] = movementRowsRaw.map((movement) => ({ ...movement, tag_ids: tagIdsByMovement.get(movement.id) ?? [], financial_account_name: accountById.get(movement.financial_account_id)?.name ?? "Conta financeira" }));
  const openSessionIds = new Set(rows(sessions.data as BarberCashSession[]).filter((session) => session.status === "OPEN").map((session) => session.id));
  const currentReceiptRows = receiptRows.filter((receipt) => receipt.status === "PENDING_RECONCILIATION" && openSessionIds.has(receipt.cash_session_id));
  const currentMovementRows = movementRows.filter((movement) => movement.status === "PENDING_RECONCILIATION" && openSessionIds.has(movement.cash_session_id));
  const accountBalances: BarberAccountBalance[] = activeAccountRows.map((account) => ({
    ...account,
    balance_cents: currentReceiptRows.filter((receipt) => receipt.financial_account_id === account.id).reduce((sum, receipt) => sum + receipt.amount_cents, 0)
      + currentMovementRows.filter((movement) => movement.financial_account_id === account.id).reduce((sum, movement) => sum + (movement.kind === "REVENUE" ? movement.amount_cents : -movement.amount_cents), 0),
  }));
  const closureBySession = new Map(rows(closures.data as Array<{ id: number; cash_session_id: string }>).map((closure) => [closure.cash_session_id, closure.id]));
  const sessionRows = rows(sessions.data as BarberCashSession[]).map((session) => ({
    ...session,
    closure_id: closureBySession.get(session.id) ?? null,
  }));
  return {
    context,
    sessions: sessionRows,
    receipts: receiptRows,
    movements: movementRows,
    accounts: activeAccountRows,
    chartAccounts: rows(chartAccounts.data as BarberCashChartAccount[]),
    costCenters: rows(costCenters.data as BarberCashCostCenter[]),
    tags: rows(tags.data as BarberCashTag[]),
    suppliers: supplierRows,
    accountBalances,
    appointments: allAppointmentRows,
    customers: customerRows,
    outstandingByAppointment: new Map(rows(financial.data as { appointment_id: string; outstanding_cents: number }[]).map((item) => [item.appointment_id, item.outstanding_cents])),
  };
}

export async function loadBarberProjects(slug?: string | null) {
  const context = await getBarberAppContext(slug);
  const supabase = await getSupabaseServerClient();
  if (!context || !context.projects_access_enabled || !supabase) return null;
  const result = await supabase.rpc("get_my_barber_project_context", { p_organization_slug: context.organization_slug });
  if (result.error) throw new Error(result.error.message);
  return { context, projects: rows(result.data as BarberProject[]) };
}

export async function loadBarberProject(slug: string | null | undefined, projectId: string) {
  const context = await getBarberAppContext(slug);
  const supabase = await getSupabaseServerClient();
  if (!context || !context.projects_access_enabled || !supabase) return null;
  const [project, boards, engagements, links, comments, services] = await Promise.all([
    supabase.from("projects").select("id,name,description,status,starts_on,ends_on").eq("id", projectId).eq("organization_id", context.organization_id).maybeSingle(),
    supabase.from("project_kanban_boards").select("id,project_id,name,position,system_key").eq("organization_id", context.organization_id).eq("project_id", projectId).eq("active", true).order("position"),
    supabase.from("project_engagements").select("id,project_id,customer_id,kanban_board_id,status,event_description,event_due_on,customer:customers(full_name)").eq("organization_id", context.organization_id).eq("project_id", projectId).order("created_at"),
    supabase.from("project_engagement_links").select("id,engagement_id,label,url,created_by,created_at").eq("organization_id", context.organization_id).eq("project_id", projectId).order("created_at"),
    supabase.from("project_engagement_comments").select("id,engagement_id,body,author_name,created_at").eq("organization_id", context.organization_id).eq("project_id", projectId).order("created_at", { ascending: false }),
    supabase.from("project_engagement_internal_services").select("id,engagement_id,internal_card_id,service_name,barber_id,commission_cents,delivery_on,status,review_requested_at,review_requested_by").eq("organization_id", context.organization_id).eq("project_id", projectId).eq("barber_id", context.barber_id).order("created_at"),
  ]);
  if (project.error || !project.data) return null;
  for (const item of [boards, engagements, links, comments, services]) if (item.error) throw new Error(item.error.message);
  const engagementRows = rows(engagements.data as Array<Omit<BarberProjectEngagement, "customer"> & { customer: { full_name: string } | Array<{ full_name: string }> | null }>).map((item) => ({
    ...item,
    customer: Array.isArray(item.customer) ? item.customer[0] ?? null : item.customer,
  }));
  return { context, project: project.data, boards: rows(boards.data as BarberProjectBoard[]), engagements: engagementRows, links: rows(links.data as BarberProjectLink[]), comments: rows(comments.data as Array<{ id: string; engagement_id: string; body: string; author_name: string; created_at: string }>), internalServices: rows(services.data as Array<{ id: string; engagement_id: string | null; internal_card_id: string | null; service_name: string; barber_id: string; commission_cents: number; delivery_on: string | null; status: string; review_requested_at: string | null; review_requested_by: string | null }>) };
}
