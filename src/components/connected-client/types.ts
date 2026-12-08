import type { User } from "@supabase/supabase-js";
import type { CatalogAudience, CatalogAudienceOption } from "@/lib/catalog-audiences";
import type { ProductKey } from "@/lib/product-routes";
import type { ProductIdentityConfig } from "@/lib/product-identity";

export type ClientEntryContext = {
  organization_id: string;
  organization_slug: string;
  organization_name: string;
  logo_path: string | null;
  product_key: ProductKey | null;
};

export type PublicOrganization = {
  id: string;
  name: string;
  slug: string;
  timezone: string;
  currency: string;
  deposit_bps: number;
  cancellation_lead_minutes: number;
  accepting_bookings: boolean;
  booking_public_id?: string | null;
  logo_path?: string | null;
  public_contact_phone_e164?: string | null;
};

export type PublicLocation = {
  id: string;
  name: string;
  address: Record<string, unknown>;
};

export type PublicService = {
  id: string;
  name: string;
  description: string | null;
  external_link?: string | null;
  price_cents: number;
  duration_minutes: number;
  offers?: Array<{ id: string; name?: string; price_cents: number; duration_minutes: number; description: string | null }>;
  audiences: readonly CatalogAudience[];
};

export type PublicPackageItem = {
  service_id: string;
  name: string;
  quantity: number;
  duration_minutes: number;
};

export type PublicPackage = {
  id: string;
  name: string;
  description: string | null;
  price_cents: number;
  duration_minutes?: number | null;
  audiences: readonly CatalogAudience[];
  items: PublicPackageItem[];
};

export type PublicBarber = {
  id: string;
  name: string;
  bio: string | null;
  avatar_url: string | null;
  service_ids?: string[];
  package_ids?: string[];
  subscription_plan_ids?: string[];
};

export type PublicBookingContext = {
  organization: PublicOrganization;
  location: PublicLocation | null;
  services: PublicService[];
  packages: PublicPackage[];
  audiences?: readonly CatalogAudienceOption[];
  barbers: PublicBarber[];
};

export type Customer = {
  id: string;
  organization_id: string;
  auth_user_id: string;
  full_name: string;
  phone_e164: string | null;
  email: string | null;
  birth_date: string | null;
  cpf_cnpj: string | null;
  created_at?: string;
};

export type CustomerContractAddress = {
  street: string;
  number: string;
  complement: string;
  district: string;
  city: string;
  state: string;
  postal_code: string;
};

export type CustomerDependent = {
  id: string;
  organization_id: string;
  customer_id: string;
  full_name: string;
  birth_date: string;
  relationship: "CHILD" | "SPOUSE" | "EMPLOYEE" | "PARENT" | "OTHER";
  active: boolean;
};

export type ClientAccount = {
  auth_user_id: string;
  full_name: string;
  phone_e164: string;
  phone_verified_at: string | null;
  birth_date: string | null;
  cpf_cnpj: string | null;
  terms_policy_version: string;
  terms_accepted_at: string;
  created_at?: string;
  updated_at?: string;
};

export type ClientOrganization = {
  organization_id: string;
  organization_slug: string;
  organization_name: string;
  product_key?: ProductKey | null;
  customer_id: string;
  booking_public_id?: string | null;
  logo_path?: string | null;
  public_contact_phone_e164?: string | null;
  is_last?: boolean;
  location?: { name: string; address: Record<string, unknown> } | null;
};

export type ClientLinkResult = {
  status: "LINKED" | "CLAIM_REQUIRED" | "REVIEW_REQUIRED";
  organization_id: string;
  organization_slug: string;
  customer_id?: string;
};

export type ClientClaimResult = {
  status: "LINKED" | "REVIEW_REQUIRED";
  organization_id: string;
  customer_id: string;
};

export type ClientLinkStatus =
  | "IDLE"
  | "LOADING"
  | "UNLINKED"
  | "PROFILE_REQUIRED"
  | "LINKING"
  | ClientLinkResult["status"]
  | "ERROR";

export type CatalogChoice = {
  id: string;
  kind: "SERVICE" | "PACKAGE";
  name: string;
  description: string | null;
  priceCents: number;
  durationMinutes: number;
  audiences: readonly CatalogAudience[];
  offers?: Array<{ id: string; name?: string; priceCents: number; durationMinutes: number; description: string | null }>;
  offerId?: string;
  externalLink?: string | null;
};

export type BookingSelection =
  | { type: "SERVICE"; service_id: string; quantity: number; offer_id?: string }
  | { type: "PACKAGE"; package_id: string; quantity: number };

export type AvailableSlot = {
  starts_at: string;
  ends_at: string;
};

export type AvailableDateOption = AvailableSlot & {
  barber_id: string;
  barber_name: string;
};

export type Availability = {
  duration_minutes: number | null;
  occupied_minutes?: number | null;
  total_cents: number | null;
  slots: AvailableSlot[];
};

export type DateAvailability = {
  duration_minutes: number | null;
  total_cents: number | null;
  options: AvailableDateOption[];
};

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

export type FinancialStatus =
  | "UNPAID"
  | "PARTIAL"
  | "PAID"
  | "REFUND_PENDING"
  | "PARTIALLY_REFUNDED"
  | "REFUNDED";

export type AppointmentItem = {
  id: string;
  appointment_id: string;
  selection_key: string;
  source: "SERVICE" | "PACKAGE";
  service_id: string;
  package_id: string | null;
  service_name_snapshot: string;
  quantity: number;
  charged_price_cents_snapshot: number;
  list_price_cents_snapshot: number;
  duration_minutes_snapshot: number;
  position: number;
};

export type CustomerAppointment = {
  id: string;
  organization_id: string;
  customer_id: string;
  barber_id: string;
  status: AppointmentStatus;
  whatsapp_response_status: AppointmentWhatsAppResponseStatus;
  cancellation_outcome?: "ON_TIME" | "AFTER_DEADLINE" | null;
  cancellation_actor_name?: string | null;
  cancelled_at?: string | null;
  subscription_session_id?: string | null;
  subscription_scheduling_mode?: "FIXED" | "FREE" | null;
  subscription_plan_id?: string | null;
  subscription_reschedule_original_starts_at?: string | null;
  subscription_has_overdue_installment?: boolean;
  service_period: string;
  payment_mode: "DEPOSIT" | "FULL" | "COUNTER" | "SUBSCRIPTION";
  currency: string;
  total_cents_snapshot: number;
  deposit_required_cents_snapshot: number;
  cancellation_lead_minutes_snapshot: number;
  created_at: string;
  pending_payment_order_id: string | null;
  items: AppointmentItem[];
  financial: {
    captured_cents: number;
    refunded_cents: number;
    net_paid_cents: number;
    outstanding_cents: number;
    financial_status: FinancialStatus;
  };
};

export type NextCustomerAppointment = {
  barber_id: string;
  status: AppointmentStatus;
  service_period: string;
  payment_mode: CustomerAppointment["payment_mode"];
  currency: string;
  total_cents_snapshot: number;
  items: Array<Pick<AppointmentItem, "service_name_snapshot" | "position">>;
};

export type PrivacyRequest = {
  id: string;
  kind: "ACCESS" | "EXPORT" | "CORRECTION" | "ANONYMIZATION" | "DELETION";
  status: "OPEN" | "IN_PROGRESS" | "COMPLETED" | "REJECTED";
  requested_at: string;
  due_at: string | null;
};

export type ConnectedClientState = {
  slug: string | null;
  entry: ClientEntryContext | null;
  identity: ProductIdentityConfig | null;
  entryLoading: boolean;
  context: PublicBookingContext | null;
  user: User | null;
  account: ClientAccount | null;
  organizations: ClientOrganization[];
  linkStatus: ClientLinkStatus;
  customer: Customer | null;
  loading: boolean;
  authLoading: boolean;
  error: string | null;
};
