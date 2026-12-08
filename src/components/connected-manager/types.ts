export type BillingStatus =
  | "PROVISIONING"
  | "TRIALING"
  | "ACTIVE"
  | "GRACE"
  | "BLOCKED"
  | "CANCELED_RETENTION"
  | "CLOSED";

export type AppointmentStatus =
  | "HELD"
  | "PENDING_PAYMENT"
  | "CONFIRMED"
  | "IN_SERVICE"
  | "COMPLETED"
  | "CANCELED"
  | "NO_SHOW"
  | "EXPIRED";

export type AppointmentWhatsAppResponseStatus =
  | "PENDING"
  | "CONFIRMED_BY_WHATSAPP"
  | "CANCELED_BY_WHATSAPP"
  | "RESCHEDULE_REQUESTED_BY_WHATSAPP"
  | "CONTACT_REQUESTED_BY_WHATSAPP"
  | "CONFIRMED_MANUALLY";

export interface ManagerScope {
  organizationId: string;
  billingStatus: BillingStatus | null;
}

export interface OrganizationRecord {
  queue_public_id?: string | null;
  booking_public_id?: string | null;
  public_contact_phone_e164?: string | null;
  business_email?: string | null;
  cnpj?: string | null;
  logo_path?: string | null;
  id: string;
  name: string;
  slug: string;
  timezone: string;
  currency: string;
  deposit_bps: number;
  cancellation_lead_minutes: number;
  slot_interval_minutes: number;
  hold_duration_minutes: number;
  commission_frequency: "DAILY" | "WEEKLY" | "MONTHLY";
  whatsapp_phone_number_id: string | null;
}

export interface LocationRecord {
  id: string;
  organization_id: string;
  name: string;
  address: Record<string, unknown>;
  active: boolean;
}

export interface AgendaEnvironmentRecord {
  id: string;
  organization_id: string;
  location_id: string;
  name: string;
  sort_order: number;
  max_simultaneous_appointments: number;
  active: boolean;
}

export interface ProfessionalFunctionRecord {
  id: string;
  organization_id: string;
  name: string;
  created_at: string;
}

export interface AgendaEnvironmentAssignmentIssueRecord {
  id: string;
  organization_id: string;
  location_id: string;
  work_interval_id: string | null;
  appointment_id: string | null;
  reason: string;
  details: Record<string, unknown>;
  resolved_at: string | null;
  created_at: string;
}

export interface CustomerRecord {
  id: string;
  organization_id: string;
  auth_user_id: string | null;
  full_name: string;
  phone_e164: string | null;
  email: string | null;
  birth_date: string | null;
  cpf_cnpj?: string | null;
  notes: string | null;
  active: boolean;
  inactivation_reason: string | null;
  inactivated_at: string | null;
  created_at: string;
  whatsapp_transactional_opted_out?: boolean;
  dependents?: CustomerDependentRecord[];
}

export interface CustomerDependentRecord {
  id: string;
  organization_id: string;
  customer_id: string;
  full_name: string;
  birth_date: string;
  relationship: "CHILD" | "SPOUSE" | "EMPLOYEE" | "PARENT" | "OTHER";
  active: boolean;
}

export interface BarberRecord {
  id: string;
  organization_id: string;
  location_id: string;
  display_name: string;
  bio: string | null;
  avatar_url: string | null;
  professional_function_id?: string | null;
  auth_user_id?: string | null;
  is_manager?: boolean;
  commission_payment_frequency?: "PER_SERVICE" | "WEEKLY" | "BIWEEKLY" | "MONTHLY";
  commission_payment_weekday?: number | null;
  commission_payment_first_day?: number | null;
  commission_payment_second_day?: number | null;
  whatsapp_e164: string | null;
  login_email?: string | null;
  app_access_enabled?: boolean;
  agenda_access_scope?: "OWN" | "FULL";
  cash_access_enabled?: boolean;
  projects_access_enabled?: boolean;
  allow_parallel_environment_appointments?: boolean;
  active: boolean;
}

export interface ServiceRecord {
  id: string;
  organization_id: string;
  name: string;
  description: string | null;
  external_link?: string | null;
  price_cents: number;
  duration_minutes: number;
  offers?: ServiceOfferRecord[];
  active: boolean;
  sort_order: number;
  audiences: readonly import("@/lib/catalog-audiences").CatalogAudience[];
  accepts_subscription?: boolean;
  accepts_online_payment?: boolean;
  availability?: "CLIENT" | "HIDDEN" | "INTERNAL";
}

export interface ServiceOfferRecord {
  id: string;
  name?: string;
  price_cents: number;
  duration_minutes: number;
  description: string | null;
}

export interface PackageRecord {
  id: string;
  organization_id: string;
  name: string;
  description: string | null;
  price_cents: number;
  duration_minutes?: number | null;
  active: boolean;
  sort_order: number;
  audiences: readonly import("@/lib/catalog-audiences").CatalogAudience[];
  accepts_subscription?: boolean;
  accepts_online_payment?: boolean;
}

export interface PackageItemRecord {
  id: string;
  organization_id: string;
  package_id: string;
  service_id: string;
  quantity: number;
  position: number;
  active: boolean;
}

export interface BarberServiceRecord {
  organization_id: string;
  barber_id: string;
  service_id: string;
  active: boolean;
}

export interface WorkIntervalRecord {
  id: string;
  organization_id: string;
  barber_id: string;
  weekday: number;
  starts_at: string;
  ends_at: string;
  active: boolean;
  environment_id?: string | null;
  service_ids?: string[] | null;
}

export interface AvailabilityExceptionRecord {
  id: string;
  organization_id: string;
  barber_id: string;
  kind: "UNAVAILABLE" | "AVAILABLE_OVERRIDE";
  service_period: string;
  reason: string | null;
  environment_id?: string | null;
}

export interface CommissionRuleRecord {
  id: string;
  organization_id: string;
  barber_id: string | null;
  service_id: string | null;
  package_id?: string | null;
  subscription_plan_id?: string | null;
  mode: "PERCENT" | "FIXED";
  percentage_bps: number | null;
  fixed_cents: number | null;
  effective_period: string;
  active: boolean;
}

export interface AppointmentRecord {
  id: string;
  organization_id: string;
  customer_id: string;
  barber_id: string;
  environment_id?: string | null;
  status: AppointmentStatus;
  whatsapp_response_status?: AppointmentWhatsAppResponseStatus | null;
  cancellation_outcome?: "ON_TIME" | "AFTER_DEADLINE" | null;
  cancellation_actor_name?: string | null;
  cancelled_at?: string | null;
  source: string;
  service_period: string;
  payment_mode: string;
  currency: string;
  total_cents_snapshot: number;
  cancellation_lead_minutes_snapshot?: number;
  notes: string | null;
  schedule_override_reason: string | null;
  subscription_session_id?: string | null;
  subscription_bundle_session_id?: string | null;
  created_at: string;
}

export interface AppointmentItemRecord {
  id: string;
  organization_id: string;
  appointment_id: string;
  service_id?: string | null;
  service_name_snapshot: string;
  quantity?: number;
  list_price_cents_snapshot?: number;
  position: number;
}

export interface AppointmentAuxiliaryRecord {
  id: string;
  appointment_id: string;
  assistant_barber_id: string;
}

export interface AppointmentAuxiliaryCommissionRuleRecord {
  auxiliary_id: string;
  appointment_item_id: string;
  commission_mode: "FIXED" | "PERCENT";
  fixed_cents: number | null;
  percentage_bps: number | null;
}

export interface FinancialSummaryRecord {
  appointment_id: string;
  captured_cents: number;
  refunded_cents: number;
  net_paid_cents: number;
  outstanding_cents: number;
  financial_status: string;
}

export interface AppointmentStatusEventRecord {
  id: number;
  organization_id: string;
  appointment_id: string;
  reason: string | null;
  created_at: string;
}

export interface CommissionLedgerRecord {
  id: string;
  source_entry_id: string | null;
  barber_id: string;
  appointment_id: string;
  kind: "EARNED" | "REVERSAL" | "ADJUSTMENT";
  amount_cents: number;
  reason: string | null;
  earned_at: string;
}

export interface CommissionPayoutRecord {
  id: string;
  barber_id: string;
  period_start: string;
  period_end: string;
  amount_cents: number;
  status: "OPEN" | "PAID" | "CANCELED";
  paid_at: string | null;
  created_at: string;
}

export interface CommissionPayoutSettlementRecord {
  id: string;
  organization_id: string;
  payout_id: string;
  barber_id: string;
  financial_account_id: string;
  amount_cents: number;
  paid_on: string;
  document_number: string | null;
  tags: string | null;
  payment_method: string;
  reference: string | null;
  created_by?: string | null;
}

export interface CommissionPayoutSettlementReversalRecord {
  id: string;
  organization_id: string;
  settlement_id: string;
  amount_cents: number;
  reversed_on: string;
  reason: string;
  created_by?: string | null;
}

export interface MerchantAccountRecord {
  status: "PENDING" | "CONNECTED" | "REAUTH_REQUIRED" | "DISCONNECTED";
  external_account_id: string | null;
  connected_at: string | null;
  token_expires_at: string | null;
}

export interface RefundJobRecord {
  id: string;
  appointment_id: string;
  amount_cents: number;
  status: "PENDING" | "PROCESSING" | "SUCCEEDED" | "FAILED" | "SEND_UNKNOWN" | "CANCELED";
  attempts: number;
  next_attempt_at: string;
  last_error: string | null;
  created_at: string;
}

export interface OutboxRecord {
  id: string;
  appointment_id: string | null;
  template_key: string;
  recipient_e164: string;
  status: "PENDING" | "PROCESSING" | "SENDING" | "SENT" | "SEND_UNKNOWN" | "FAILED" | "CANCELED";
  attempts: number;
  next_attempt_at: string;
  last_error: string | null;
  created_at: string;
}

export interface SubscriptionRecord {
  status: BillingStatus;
  trial_ends_at: string | null;
  current_period_ends_at: string | null;
  grace_ends_at: string | null;
  retention_ends_at: string | null;
}

export type FinanceSection = "overview" | "cash" | "commissions" | "payables" | "receivables" | "accounts" | "suppliers" | "catalogs" | "reports";

export type FinancialFactBasis = "FORECAST" | "ACCRUAL" | "CASH" | "BUDGET";
export type FinancialReportType = "DASHBOARD" | "PAYABLES" | "RECEIVABLES" | "CUSTOMERS" | "COMMISSIONS" | "FORECAST" | "CASH_FLOW" | "INCOME_STATEMENT" | "BUDGET" | "CLOSURES" | "PROJECTS";

export interface FinancialReportingFactRecord {
  organization_id: string;
  basis: FinancialFactBasis;
  source_type: string;
  source_id: string;
  fact_date: string;
  competence_date: string | null;
  due_date: string | null;
  settlement_date: string | null;
  location_id: string | null;
  customer_id: string | null;
  barber_id: string | null;
  service_id: string | null;
  service_name_snapshot: string | null;
  chart_account_id: string | null;
  cost_center_id: string | null;
  financial_account_id: string | null;
  dre_group: "GROSS_REVENUE" | "REVENUE_DEDUCTIONS" | "SERVICE_COST" | "OPERATING_EXPENSE" | "FINANCIAL_RESULT" | "OTHER_RESULT" | "INCOME_TAX" | null;
  cash_flow_activity: "OPERATING" | "INVESTING" | "FINANCING" | "REVENUE_OPERATIONAL" | "REVENUE_NON_OPERATIONAL" | "REVENUE_DEDUCTIONS" | "OPERATIONAL_COSTS" | "ADMINISTRATIVE_EXPENSES" | "PERSONNEL_EXPENSES" | "COMMERCIAL_EXPENSES" | "FINANCIAL_EXPENSES" | "TAX_EXPENSES" | "NON_OPERATIONAL_EXPENSES" | null;
  signed_cents: number;
  status: string;
  tag_names?: string[];
}

export interface FinancialBudgetVersionRecord {
  id: string;
  organization_id: string;
  budget_id: string;
  version_number: number;
  status: "DRAFT" | "APPROVED" | "SUPERSEDED";
  approved_at: string | null;
}

export interface FinancialAccountRecord {
  id: string;
  organization_id: string;
  kind: "BANK" | "CASH";
  name: string;
  bank_code: string | null;
  branch: string | null;
  account_number: string | null;
  description: string | null;
  opening_balance_cents: number;
  active: boolean;
}

export interface FinancialCommissionDetailRecord {
  organization_id: string;
  appointment_id: string | null;
  appointment_item_id: string | null;
  customer_id: string | null;
  customer_name: string | null;
  barber_id: string;
  service_id: string | null;
  service_name: string;
  location_id: string | null;
  service_date: string;
  received_on: string | null;
  service_value_paid_cents: number;
  financial_account_names: string | null;
  commission_cents: number;
  paid_commission_cents: number;
  payable_commission_cents: number;
  project_session_id?: string | null;
  project_engagement_id?: string | null;
  project_id?: string | null;
  is_project?: boolean;
  source_type?: "APPOINTMENT" | "PROJECT_INTERNAL" | "SUBSCRIPTION_SESSION" | "SUBSCRIPTION_BUNDLE_SESSION";
  internal_service_id?: string | null;
  subscription_session_number?: number | null;
}

export interface OrganizationAudienceRecord {
  organization_id: string;
  audience_key: string;
  name: string;
  active: boolean;
  sort_order: number;
  is_default: boolean;
  created_at: string;
}

export interface BarberPackageRecord {
  organization_id: string;
  barber_id: string;
  package_id: string;
  active: boolean;
}

export interface BarberSubscriptionPlanRecord {
  organization_id: string;
  barber_id: string;
  plan_id: string;
  active: boolean;
}

export interface FinancialAccountBalanceRecord {
  financial_account_id: string;
  balance_cents: number;
}

export interface SupplierRecord {
  id: string;
  organization_id: string;
  person_kind: "INDIVIDUAL" | "COMPANY";
  name: string;
  document: string | null;
  phone_e164: string | null;
  email: string | null;
  address: Record<string, unknown>;
  notes: string | null;
  active: boolean;
}

export interface ChartAccountRecord {
  id: string;
  organization_id: string;
  parent_id: string | null;
  code: string | null;
  name: string;
  kind: "REVENUE" | "EXPENSE";
  dre_group?: "GROSS_REVENUE" | "REVENUE_DEDUCTIONS" | "SERVICE_COST" | "OPERATING_EXPENSE" | "FINANCIAL_RESULT" | "OTHER_RESULT" | "INCOME_TAX" | null;
  cash_flow_activity?: "OPERATING" | "INVESTING" | "FINANCING" | "REVENUE_OPERATIONAL" | "REVENUE_NON_OPERATIONAL" | "REVENUE_DEDUCTIONS" | "OPERATIONAL_COSTS" | "ADMINISTRATIVE_EXPENSES" | "PERSONNEL_EXPENSES" | "COMMERCIAL_EXPENSES" | "FINANCIAL_EXPENSES" | "TAX_EXPENSES" | "NON_OPERATIONAL_EXPENSES" | null;
  active: boolean;
}

export interface CostCenterRecord {
  id: string;
  organization_id: string;
  name: string;
  active: boolean;
}

export interface FinancialTagRecord {
  id: string;
  organization_id: string;
  name: string;
  color: string | null;
  active: boolean;
}

export interface FinancialEntryRecord {
  id: string;
  organization_id: string;
  kind: "REVENUE" | "EXPENSE";
  source?: "MANUAL" | "APPOINTMENT" | "SUBSCRIPTION" | "PROJECT";
  description: string;
  issue_date: string;
  due_date: string;
  total_cents: number;
  settled_cents: number;
  remaining_cents: number;
  status: "OPEN" | "PARTIAL" | "SETTLED" | "OVERDUE" | "CANCELED";
  chart_account_id: string;
  cost_center_id: string | null;
  preferred_financial_account_id: string | null;
  counterparty_kind: "CUSTOMER" | "SUPPLIER" | null;
  customer_id: string | null;
  supplier_id: string | null;
  document_number: string | null;
  canceled_at: string | null;
  cancellation_reason: string | null;
}

export interface FinancialEntryTagRecord {
  entry_id: string;
  tag_id: string;
}

export interface FinancialSettlementRecord {
  id: string;
  entry_id: string;
  financial_account_id: string;
  created_by?: string | null;
  kind: "SETTLEMENT" | "REVERSAL";
  source_settlement_id?: string | null;
  amount_cents: number;
  settled_on: string;
  payment_method: string;
  reference: string | null;
}

export interface AppointmentCashActivityRecord {
  payment_transaction_id: string;
  payment_order_id?: string | null;
  organization_id: string;
  appointment_id: string;
  customer_id: string;
  payment_mode: string;
  provider: "MERCADO_PAGO" | "MANUAL";
  kind: "CAPTURE" | "REFUND" | "REVERSAL" | "ADJUSTMENT";
  amount_cents: number;
  signed_cents: number;
  occurred_at: string;
  financial_account_id: string | null;
  needs_reconciliation: boolean;
  conciliation_at?: string | null;
  reconciliation_id?: number | null;
  reconciliation_label?: string | null;
  created_by?: string | null;
  display_description: string;
  financial_status: string;
  cash_remaining_cents?: number;
  can_manage_cash_receipt?: boolean;
}

export interface BarberCashReceiptRecord {
  id: string;
  cash_session_id: string;
  appointment_id: string;
  financial_account_id: string;
  amount_cents: number;
  payment_method: string;
  status: "PENDING_RECONCILIATION" | "RECONCILED" | "REVERSED";
  created_at: string;
  payment_transaction_id?: string | null;
  created_by?: string | null;
}

export interface BarberCashMovementRecord {
  id: string;
  organization_id: string;
  cash_session_id: string;
  barber_id: string;
  kind: "REVENUE" | "EXPENSE";
  description: string;
  issue_date: string;
  due_date: string;
  amount_cents: number;
  financial_account_id: string;
  counterparty_name_snapshot: string | null;
  status: "PENDING_RECONCILIATION" | "RECONCILED" | "REVERSED";
  created_at: string;
  financial_entry_id?: string | null;
  created_by?: string | null;
  reconciliation_id?: number | null;
}

export interface BarberCashClosureReportRecord {
  id: number;
  cash_session_id: string;
  barber_id: string;
  barber_name: string;
  reconciled_on: string;
  reconciled_at: string;
  reconciled_by_name: string;
  reconciled_cents: number;
  launches: Array<{
    id: string;
    customer_name: string;
    transaction_date: string;
    amount_cents: number;
    financial_account_name: string;
    payment_method: string;
  }>;
}

export interface AppointmentReceivableRecord {
  appointment_id: string;
  organization_id: string;
  customer_id: string;
  customer_name: string;
  description: string;
  amount_cents: number;
  issue_date: string;
  due_date: string;
  document_number: string;
  outstanding_cents: number;
  net_paid_cents?: number;
}

export interface PaymentAccountMappingRecord {
  id: string;
  organization_id: string;
  provider: "MERCADO_PAGO" | "MANUAL";
  payment_mode: "DEPOSIT" | "FULL" | "COUNTER" | "SUBSCRIPTION";
  financial_account_id: string;
}
