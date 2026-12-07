import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { loadContractsData } from "@/lib/contracts-server";
import { ContractsManager } from "@/components/connected-manager/contracts-manager";

export const metadata: Metadata = { title: "Contratos" };

export default async function ContractsPage({ searchParams }: { searchParams: Promise<{ planId?: string }> }) {
  const { planId } = await searchParams;
  const data = await loadContractsData(planId);
  if (!data) redirect("/entrar?next=/gestor/contratos");
  if (data.billingStatus === "CANCELED_RETENTION" || data.billingStatus === "CLOSED") redirect("/regularizacao");
  return <ContractsManager {...data} />;
}
