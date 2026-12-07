import "server-only";
import { getAccessContext } from "@/lib/auth/context";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import type { ContractAcceptanceMode, ContractItem, ContractSettings } from "@/lib/contract-model";

export type ContractTemplateRow = {
  id: string;
  organization_id: string;
  name: string;
  active: boolean;
  current_version_id: string | null;
};
export type ContractVersionRow = {
  id: string;
  template_id: string;
  version: number;
  acceptance_mode: ContractAcceptanceMode;
  settings: ContractSettings;
  items: ContractItem[];
};

export async function loadContractsData(planId?: string) {
  const [context, supabase] = await Promise.all([getAccessContext(), getSupabaseServerClient()]);
  if (!context || context.role !== "OWNER" || !context.organizationId || !supabase) return null;
  const organizationId = context.organizationId;
  const [entitlement, templates, versions, plan] = await Promise.all([
    supabase.from("organization_module_entitlements").select("enabled").eq("organization_id", organizationId).eq("module_key", "contracts").maybeSingle(),
    supabase.from("contract_templates").select("id,organization_id,name,active,current_version_id").eq("organization_id", organizationId).order("updated_at", { ascending: false }),
    supabase.from("contract_template_versions").select("id,template_id,version,acceptance_mode,settings,items").eq("organization_id", organizationId).order("version", { ascending: false }),
    planId ? supabase.from("subscription_plans").select("id,name,contract_template_id").eq("organization_id", organizationId).eq("id", planId).maybeSingle() : Promise.resolve({ data: null, error: null }),
  ]);
  for (const result of [entitlement, templates, versions, plan]) {
    if (result.error) throw new Error(result.error.message);
  }
  return {
    organizationId,
    billingStatus: context.billingStatus,
    enabled: Boolean(entitlement.data?.enabled),
    templates: (templates.data ?? []) as ContractTemplateRow[],
    versions: (versions.data ?? []) as ContractVersionRow[],
    plan: plan.data as { id: string; name: string; contract_template_id: string | null } | null,
  };
}
