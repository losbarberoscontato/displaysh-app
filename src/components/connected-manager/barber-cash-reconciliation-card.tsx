"use client";

import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { ActionMessage, Panel } from "./shared";
import { BarberCashSessionReconciliation } from "./barber-cash-reconciliation";
import styles from "./connected-manager.module.css";
import type { AwaitedReturn } from "./utility-types";
import type { loadFinanceData } from "./server";

type FinanceData = AwaitedReturn<typeof loadFinanceData>;

type Props = Pick<
  FinanceData,
  | "barberCashSessions"
  | "barberCashReceipts"
  | "barberCashMovements"
  | "financialAccounts"
  | "barberNames"
> & { className?: string; children?: ReactNode };

export function BarberCashReconciliationCard({
  barberCashSessions,
  barberCashReceipts,
  barberCashMovements,
  financialAccounts,
  barberNames,
  className = "",
  children,
}: Props) {
  const router = useRouter();
  const [message, setMessage] = useState("");

  return (
    <Panel
      title="Conferência de Caixa"
      description="Caixas abertos devem ser conciliados por esta aba."
      className={className}
    >
      <ActionMessage message={message} />
      <section className={styles.list} aria-label="Caixas dos profissionais">
        <h3>Caixas dos profissionais</h3>
        <BarberCashSessionReconciliation
          sessions={barberCashSessions}
          receipts={barberCashReceipts}
          movements={barberCashMovements}
          financialAccounts={financialAccounts}
          barberNames={barberNames}
          setMessage={setMessage}
          onSaved={() => router.refresh()}
        />
      </section>
      {children}
    </Panel>
  );
}
