"use client";

import Link from "next/link";
import { useMemo, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { CircleDollarSign, Pencil, Plus, Undo2 } from "lucide-react";
import { PageHeader } from "@/components/ui";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { centsFromInput } from "@/components/connected-manager/format";
import { ActionMessage, EmptyState, Field } from "@/components/connected-manager/shared";
import managerStyles from "@/components/connected-manager/connected-manager.module.css";
import type {
  BarberAccountBalance,
  BarberAppContext,
  BarberAppointment,
  BarberCashChartAccount,
  BarberCashCostCenter,
  BarberCashMovement,
  BarberCashReceipt,
  BarberCashSession,
  BarberCashSupplier,
  BarberCashTag,
  BarberCustomer,
  BarberFinancialAccount,
} from "./types";
import styles from "./barber.module.css";

const money = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const paymentMethods = [
  ["CASH", "Dinheiro"], ["PIX", "PIX"], ["CARD", "Cartão"],
  ["BOLETO", "Boleto"], ["TRANSFER", "Transferência"], ["OTHER", "Outro"],
] as const;
type FinanceView = "overview" | "balance" | "cash" | "closures";
type CashRow = {
  id: string;
  sessionId: string;
  source: "receipt" | "manual";
  kind: "REVENUE" | "EXPENSE";
  counterparty: string;
  description: string;
  date: string;
  competenceDate: string;
  amountCents: number;
  accountName: string;
  status: string;
  receipt?: BarberCashReceipt;
  movement?: BarberCashMovement;
};

function dateKey(value: string, timezone: string) {
  if (!value.includes("T")) return value;
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(new Date(value));
}

function dateLabel(value: string, timezone: string) {
  const date = value.includes("T") ? new Date(value) : new Date(`${value}T12:00:00`);
  return new Intl.DateTimeFormat("pt-BR", { timeZone: timezone }).format(date);
}

function dateTimeLabel(value: string, timezone: string) {
  return new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short", timeZone: timezone }).format(new Date(value));
}

function today(timezone: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(new Date());
}

function serviceDate(value: string | null | undefined) {
  return value?.match(/\d{4}-\d{2}-\d{2}/u)?.[0] ?? null;
}

function safeText(value: FormDataEntryValue | null) {
  return String(value ?? "").trim();
}

export function BarberFinanceSubnav({ active, slug }: { active: FinanceView; slug: string }) {
  const query = `?barbearia=${encodeURIComponent(slug)}`;
  const cashHref = `/barbeiro/caixa${query}`;
  const links: Array<{ key: FinanceView; label: string; href: string }> = [
    { key: "overview", label: "Visão geral", href: `/barbeiro/financeiro${query}` },
    { key: "balance", label: "Saldo", href: `${cashHref}&aba=saldo` },
    { key: "cash", label: "Caixa", href: `${cashHref}&aba=caixa` },
    { key: "closures", label: "Fechamentos", href: `${cashHref}&aba=fechamentos` },
  ];
  return <nav className={managerStyles.tabs} aria-label="Seções do caixa">{links.map((item) => <Link key={item.key} href={item.href} className={`${managerStyles.tab} ${active === item.key ? managerStyles.tabActive : ""}`} aria-current={active === item.key ? "page" : undefined}>{item.label}</Link>)}</nav>;
}

type BarberCashProps = {
  context: BarberAppContext;
  sessions: BarberCashSession[];
  receipts: BarberCashReceipt[];
  movements: BarberCashMovement[];
  accounts: BarberFinancialAccount[];
  accountBalances: BarberAccountBalance[];
  chartAccounts: BarberCashChartAccount[];
  costCenters: BarberCashCostCenter[];
  tags: BarberCashTag[];
  suppliers: BarberCashSupplier[];
  appointments: BarberAppointment[];
  customers: BarberCustomer[];
  outstandingByAppointment: Map<string, number>;
  activeView?: FinanceView;
};

export function BarberCash({ context, sessions, receipts, movements, accounts, accountBalances, chartAccounts, costCenters, tags, suppliers, appointments, customers, activeView = "cash" }: BarberCashProps) {
  const router = useRouter();
  const [message, setMessage] = useState("");
  const [showNew, setShowNew] = useState(false);
  const [editingMovement, setEditingMovement] = useState<BarberCashMovement | null>(null);
  const [editingReceipt, setEditingReceipt] = useState<BarberCashReceipt | null>(null);
  const [pendingReverse, setPendingReverse] = useState<{ receipt?: BarberCashReceipt; movement?: BarberCashMovement } | null>(null);
  const [selectedClosure, setSelectedClosure] = useState<BarberCashSession | null>(null);
  const customerById = useMemo(() => new Map(customers.map((item) => [item.id, item.full_name])), [customers]);
  const appointmentById = useMemo(() => new Map(appointments.map((item) => [item.id, item])), [appointments]);
  const openSession = sessions.find((session) => session.status === "OPEN") ?? null;
  const openSessionIds = useMemo(() => new Set(sessions.filter((session) => session.status === "OPEN").map((session) => session.id)), [sessions]);
  const periodReceipts = receipts.filter((receipt) => openSessionIds.has(receipt.cash_session_id));
  const periodMovements = movements.filter((movement) => openSessionIds.has(movement.cash_session_id));
  const activeReceipts = receipts.filter((receipt) => receipt.status === "PENDING_RECONCILIATION" && openSessionIds.has(receipt.cash_session_id));
  const activeMovements = movements.filter((movement) => movement.status === "PENDING_RECONCILIATION" && openSessionIds.has(movement.cash_session_id));
  const closedSessions = sessions.filter((session) => session.status === "RECONCILED" && session.reconciled_at);
  const cashRows = useMemo<CashRow[]>(() => [
    ...periodReceipts.map((receipt) => {
      const appointment = appointmentById.get(receipt.appointment_id);
      return {
        id: receipt.id, sessionId: receipt.cash_session_id, source: "receipt" as const, kind: "REVENUE" as const,
        counterparty: customerById.get(receipt.customer_id) ?? receipt.customer_name ?? "Cliente",
        description: receipt.reference || `Recebimento de atendimento · ${receipt.payment_method}`,
        date: receipt.created_at, competenceDate: serviceDate(appointment?.service_period) ?? dateKey(receipt.created_at, context.timezone),
        amountCents: receipt.amount_cents, accountName: receipt.financial_account_name, status: receipt.status, receipt,
      };
    }),
    ...periodMovements.map((movement) => ({
      id: movement.id, sessionId: movement.cash_session_id, source: "manual" as const, kind: movement.kind,
      counterparty: movement.counterparty_name_snapshot ?? "—", description: movement.description,
      date: movement.created_at, competenceDate: movement.issue_date,
      amountCents: movement.kind === "EXPENSE" ? -movement.amount_cents : movement.amount_cents,
      accountName: movement.financial_account_name, status: movement.status, movement,
    })),
  ].sort((left, right) => right.date.localeCompare(left.date)), [appointmentById, context.timezone, customerById, periodMovements, periodReceipts]);
  const totalReceived = activeReceipts.reduce((sum, receipt) => sum + receipt.amount_cents, 0)
    + activeMovements.filter((movement) => movement.kind === "REVENUE").reduce((sum, movement) => sum + movement.amount_cents, 0);
  const dailyBalance = cashRows.filter((row) => row.status === "PENDING_RECONCILIATION" && dateKey(row.source === "receipt" ? row.date : row.competenceDate, context.timezone) === today(context.timezone)).reduce((sum, row) => sum + row.amountCents, 0);

  async function reverseMovement(reason: string) {
    if (!pendingReverse?.movement) return;
    const movement = pendingReverse.movement;
    const supabase = getSupabaseBrowserClient();
    const { error } = await supabase!.rpc("reverse_barber_cash_movement", { p_movement_id: movement.id, p_reason: reason, p_idempotency_key: `barber:cash-movement-reversal:${movement.id}:${crypto.randomUUID()}` });
    if (error) { setMessage(error.message); return; }
    setMessage("Estorno registrado no histórico do Caixa.");
    setPendingReverse(null);
    router.refresh();
  }

  async function reverseReceipt(reason: string) {
    if (!pendingReverse?.receipt) return;
    const receipt = pendingReverse.receipt;
    const supabase = getSupabaseBrowserClient();
    const { error } = await supabase!.rpc("reverse_barber_cash_receipt", { p_receipt_id: receipt.id, p_reason: reason, p_idempotency_key: `barber:cash-receipt-reversal:${receipt.id}:${crypto.randomUUID()}` });
    if (error) { setMessage(error.message); return; }
    setMessage("Estorno registrado e saldo do atendimento reaberto.");
    setPendingReverse(null);
    router.refresh();
  }

  async function adjustReceipt(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editingReceipt) return;
    const data = new FormData(event.currentTarget);
    let amount: number;
    try { amount = centsFromInput(safeText(data.get("amount"))); }
    catch { setMessage("Informe um valor válido."); return; }
    const reason = safeText(data.get("reason"));
    if (amount <= 0 || !reason) { setMessage("Informe um valor maior que zero e o motivo da correção."); return; }
    const supabase = getSupabaseBrowserClient();
    const { error } = await supabase!.rpc("adjust_barber_cash_receipt", { p_receipt_id: editingReceipt.id, p_new_amount_cents: amount, p_reason: reason, p_idempotency_key: `barber:cash-receipt-adjust:${editingReceipt.id}:${crypto.randomUUID()}` });
    if (error) { setMessage(error.message); return; }
    setMessage("Correção registrada no histórico do Caixa.");
    setEditingReceipt(null);
    router.refresh();
  }

  const closures = selectedClosure ? cashRowsForSession(selectedClosure.id, receipts, movements, appointments, customers, context.timezone) : [];
  const pageTitle = activeView === "overview" ? "Caixa do profissional" : activeView === "balance" ? "Saldo" : activeView === "closures" ? "Fechamentos" : "Caixa";

  return <div className={managerStyles.stack}>
    <PageHeader title={pageTitle} actions={<button className={managerStyles.button} type="button" onClick={() => setShowNew(true)}><Plus size={16} /> Novo lançamento</button>} />
    <BarberFinanceSubnav active={activeView} slug={context.organization_slug} />
    <ActionMessage message={message} />

    {activeView === "overview" && <section className={managerStyles.stats}>
      <article className={`${managerStyles.stat} ${managerStyles.statSuccess}`}><span>Total recebido</span><strong>{money.format(totalReceived / 100)}</strong><small>Receitas desde o último fechamento</small></article>
      <article className={`${managerStyles.stat} ${managerStyles.statInfo}`}><span>Caixa hoje</span><strong>{money.format(dailyBalance / 100)}</strong><small>{openSession ? "Saldo líquido dos lançamentos de hoje" : "Abre no primeiro lançamento"}</small></article>
    </section>}

    {activeView === "balance" && <section className={managerStyles.accountBalances} aria-label="Saldo do caixa por conta">
      {accountBalances.length === 0 ? <div className={managerStyles.formWide}><EmptyState title="Nenhuma conta liberada">Peça ao gestor para liberar contas financeiras para lançamentos do seu caixa.</EmptyState></div> : accountBalances.map((account) => <article className={managerStyles.accountBalance} key={account.id}><span>{account.name}</span><strong>{money.format(account.balance_cents / 100)}</strong><small>{account.kind === "CASH" ? "Caixa físico" : "Conta bancária"}</small></article>)}
    </section>}

    {activeView === "cash" && <section className={`${managerStyles.panel} ${styles.cashPanel}`}>
      <div className={styles.cashPanelHeader}><div><h2>Movimentações do período</h2><p>{openSession ? `Aberto desde ${dateLabel(openSession.business_date, context.timezone)} · receitas e despesas até o próximo fechamento` : "O caixa abre no primeiro lançamento do profissional."}</p></div></div>
      {cashRows.length === 0 ? <EmptyState title="Sem movimentações">Crie um lançamento para iniciar o seu caixa.</EmptyState> : <MovementTable rows={cashRows} timezone={context.timezone} onEdit={(row) => row.source === "manual" ? setEditingMovement(row.movement ?? null) : setEditingReceipt(row.receipt ?? null)} onReverse={(row) => setPendingReverse(row.source === "manual" ? { movement: row.movement } : { receipt: row.receipt })} />}
    </section>}

    {activeView === "closures" && <section className={managerStyles.panel}>
      <div className={styles.cashPanelHeader}><div><h2>Fechamentos</h2><p>Períodos encerrados pelo gestor. Toque em um fechamento para ver os saldos e lançamentos.</p></div></div>
      {closedSessions.length === 0 ? <EmptyState title="Nenhum fechamento">Os fechamentos do seu caixa aparecerão aqui após a conferência do gestor.</EmptyState> : <div className={styles.cashClosures}>
        {closedSessions.map((closure) => <button type="button" className={styles.cashClosure} key={closure.id} onClick={() => setSelectedClosure(closure)}>
          <span><strong>#{closure.closure_id ?? closure.id.slice(0, 8)}</strong><small>{dateTimeLabel(closure.reconciled_at!, context.timezone)} · {closure.reconciled_by_name ?? "Gestor"}</small></span>
          <span><small>Saldo inicial</small><strong>{money.format(0)}</strong></span>
          <span><small>Saldo no fechamento</small><strong>{money.format((closure.reconciled_cents ?? 0) / 100)}</strong></span>
        </button>)}
      </div>}
    </section>}

    {(showNew || editingMovement) && <MovementEditor context={context} accounts={accounts} chartAccounts={chartAccounts} costCenters={costCenters} tags={tags} customers={customers} suppliers={suppliers} movement={editingMovement} onClose={() => { setShowNew(false); setEditingMovement(null); }} onSaved={(text) => { setMessage(text); setShowNew(false); setEditingMovement(null); router.refresh(); }} onError={setMessage} />}
    {editingReceipt && <div className={styles.cashModalLayer} role="presentation"><button className={styles.cashModalBackdrop} type="button" aria-label="Fechar correção" onClick={() => setEditingReceipt(null)} /><form className={`${styles.cashDialog} ${managerStyles.form}`} role="dialog" aria-modal="true" aria-labelledby="receipt-edit-title" onSubmit={adjustReceipt}>
      <div className={styles.cashDialogHeader}><h2 id="receipt-edit-title">Editar recebimento</h2><button type="button" className={managerStyles.button} onClick={() => setEditingReceipt(null)}>Fechar</button></div>
      <Field label="Novo valor recebido (R$)"><input name="amount" inputMode="decimal" required defaultValue={(editingReceipt.amount_cents / 100).toFixed(2).replace(".", ",")} /></Field>
      <Field label="Motivo da correção" wide><input name="reason" required maxLength={240} /></Field>
      <div className={`${managerStyles.toolbarGroup} ${managerStyles.formWide}`}><button className={managerStyles.button}>Salvar correção</button><button className={`${managerStyles.button} ${managerStyles.buttonSoft}`} type="button" onClick={() => setEditingReceipt(null)}>Cancelar</button></div>
    </form></div>}
    {pendingReverse && <ReverseDialog title="Estornar lançamento" description="O saldo do período será atualizado e o estorno ficará registrado no histórico." onClose={() => setPendingReverse(null)} onConfirm={(reason) => pendingReverse.movement ? void reverseMovement(reason) : void reverseReceipt(reason)} />}
    {selectedClosure && <div className={styles.cashModalLayer} role="presentation"><button className={styles.cashModalBackdrop} type="button" aria-label="Fechar detalhes" onClick={() => setSelectedClosure(null)} /><section className={styles.cashDialog} role="dialog" aria-modal="true" aria-labelledby="closure-title">
      <div className={styles.cashDialogHeader}><h2 id="closure-title">Fechamento #{selectedClosure.closure_id ?? selectedClosure.id.slice(0, 8)}</h2><button type="button" className={managerStyles.button} onClick={() => setSelectedClosure(null)}>Fechar</button></div>
      <div className={styles.cashClosureTotals}><p><span>Saldo inicial</span><strong>{money.format(0)}</strong></p><p><span>Saldo no fechamento</span><strong>{money.format((selectedClosure.reconciled_cents ?? 0) / 100)}</strong></p><p><span>Saldo esperado</span><strong>{money.format(selectedClosure.expected_cents / 100)}</strong></p><p><span>Diferença</span><strong>{money.format((selectedClosure.variance_cents ?? 0) / 100)}</strong></p></div>
      <p className={managerStyles.muted}>{dateTimeLabel(selectedClosure.reconciled_at!, context.timezone)} · {selectedClosure.reconciled_by_name ?? "Gestor"}</p>
      {closures.length ? <MovementTable rows={closures} timezone={context.timezone} /> : <EmptyState title="Sem lançamentos neste período">O gestor fechou o caixa sem movimentos detalhados associados.</EmptyState>}
    </section></div>}
  </div>;
}

function cashRowsForSession(sessionId: string, receipts: BarberCashReceipt[], movements: BarberCashMovement[], appointments: BarberAppointment[], customers: BarberCustomer[], timezone: string): CashRow[] {
  const customerById = new Map(customers.map((item) => [item.id, item.full_name]));
  const appointmentById = new Map(appointments.map((item) => [item.id, item]));
  return [
    ...receipts.filter((receipt) => receipt.cash_session_id === sessionId && receipt.status === "RECONCILED").map((receipt) => ({
      id: receipt.id, sessionId, source: "receipt" as const, kind: "REVENUE" as const,
      counterparty: customerById.get(receipt.customer_id) ?? receipt.customer_name ?? "Cliente",
      description: receipt.reference || `Recebimento de atendimento · ${receipt.payment_method}`,
      date: receipt.created_at, competenceDate: appointmentById.get(receipt.appointment_id)?.service_period?.slice(0, 10) ?? dateKey(receipt.created_at, timezone),
      amountCents: receipt.amount_cents, accountName: receipt.financial_account_name, status: receipt.status, receipt,
    })),
    ...movements.filter((movement) => movement.cash_session_id === sessionId && movement.status === "RECONCILED").map((movement) => ({
      id: movement.id, sessionId, source: "manual" as const, kind: movement.kind,
      counterparty: movement.counterparty_name_snapshot ?? "—", description: movement.description,
      date: movement.created_at, competenceDate: movement.issue_date,
      amountCents: movement.kind === "EXPENSE" ? -movement.amount_cents : movement.amount_cents,
      accountName: movement.financial_account_name, status: movement.status, movement,
    })),
  ].sort((left, right) => right.date.localeCompare(left.date));
}

function MovementTable({ rows, timezone, onEdit, onReverse }: { rows: CashRow[]; timezone: string; onEdit?: (row: CashRow) => void; onReverse?: (row: CashRow) => void }) {
  return <div className={styles.cashMovementsTableWrap} role="region" aria-label="Tabela de movimentações. Deslize horizontalmente para ver todas as colunas." tabIndex={0}>
    <table className={styles.cashMovementsTable}>
      <caption className={styles.cashTableCaption}>Receitas e despesas do caixa individual</caption>
      <thead><tr><th>Cliente/Fornecedor</th><th>Data</th><th>Data Com.</th><th>Valor</th><th>Conta</th><th>Ações</th></tr></thead>
      <tbody>{rows.map((row) => <tr key={`${row.source}-${row.id}`}>
        <td><strong>{row.counterparty}</strong><small>{row.description}</small></td>
        <td>{dateLabel(row.date, timezone)}</td><td>{dateLabel(row.competenceDate, timezone)}</td>
        <td className={row.amountCents < 0 ? styles.cashExpense : styles.cashRevenue}>{money.format(row.amountCents / 100)}</td>
        <td>{row.accountName}</td>
        <td>{onEdit && onReverse && row.status === "PENDING_RECONCILIATION" ? <span className={styles.cashRowActions}>
          <button type="button" className={`${managerStyles.button} ${managerStyles.buttonSoft} ${managerStyles.buttonSmall}`} onClick={() => onEdit(row)}><Pencil size={14} /> Editar</button>
          <button type="button" className={`${managerStyles.button} ${managerStyles.buttonDanger} ${managerStyles.buttonSmall}`} onClick={() => onReverse(row)}><Undo2 size={14} /> Estornar</button>
        </span> : <span className={styles.cashStatus}>{row.status === "RECONCILED" ? "Conciliado" : row.status === "REVERSED" ? "Estornado" : "—"}</span>}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}

function MovementEditor({ context, accounts, chartAccounts, costCenters, tags, customers, suppliers, movement, onClose, onSaved, onError }: {
  context: BarberAppContext;
  accounts: BarberFinancialAccount[];
  chartAccounts: BarberCashChartAccount[];
  costCenters: BarberCashCostCenter[];
  tags: BarberCashTag[];
  customers: BarberCustomer[];
  suppliers: BarberCashSupplier[];
  movement: BarberCashMovement | null;
  onClose: () => void;
  onSaved: (message: string) => void;
  onError: (message: string) => void;
}) {
  const [kind, setKind] = useState<"REVENUE" | "EXPENSE">(movement?.kind ?? "REVENUE");
  const [counterpartyKind, setCounterpartyKind] = useState<"" | "CUSTOMER" | "SUPPLIER">(movement?.counterparty_kind ?? "");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    let amount: number;
    try { amount = centsFromInput(safeText(data.get("amount"))); }
    catch { onError("Informe um valor válido."); return; }
    if (amount <= 0) { onError("Informe um valor maior que zero."); return; }
    const supabase = getSupabaseBrowserClient();
    const { error } = await supabase!.rpc("save_barber_cash_movement", {
      p_organization_id: context.organization_id,
      p_movement_id: movement?.id ?? null,
      p_kind: kind,
      p_description: safeText(data.get("description")),
      p_issue_date: safeText(data.get("issue_date")),
      p_due_date: safeText(data.get("due_date")),
      p_total_cents: amount,
      p_chart_account_id: safeText(data.get("chart_account_id")),
      p_cost_center_id: safeText(data.get("cost_center_id")) || null,
      p_counterparty_kind: counterpartyKind || null,
      p_customer_id: counterpartyKind === "CUSTOMER" ? safeText(data.get("customer_id")) || null : null,
      p_supplier_id: counterpartyKind === "SUPPLIER" ? safeText(data.get("supplier_id")) || null : null,
      p_document_number: safeText(data.get("document_number")) || null,
      p_tag_ids: data.getAll("tag_ids").map(String),
      p_financial_account_id: safeText(data.get("account_id")),
      p_payment_method: safeText(data.get("payment_method")),
      p_reference: safeText(data.get("reference")) || null,
      p_idempotency_key: `barber:cash-movement:${movement?.id ?? "new"}:${crypto.randomUUID()}`,
    });
    if (error) { onError(error.message); return; }
    onSaved(movement ? "Lançamento atualizado no seu Caixa." : "Lançamento registrado no seu Caixa, aguardando conciliação do gestor.");
  }
  return <div className={styles.cashModalLayer} role="presentation"><button className={styles.cashModalBackdrop} type="button" aria-label="Fechar lançamento" onClick={onClose} /><form className={`${styles.cashDialog} ${managerStyles.form}`} role="dialog" aria-modal="true" aria-labelledby="cash-entry-title" onSubmit={submit}>
    <div className={styles.cashDialogHeader}><h2 id="cash-entry-title">{movement ? "Editar lançamento" : "Novo lançamento"}</h2><button type="button" className={managerStyles.button} onClick={onClose}>Fechar</button></div>
    <Field label="Tipo"><select name="kind" value={kind} onChange={(event) => setKind(event.target.value as "REVENUE" | "EXPENSE")}><option value="REVENUE">Receita</option><option value="EXPENSE">Despesa</option></select></Field>
    <Field label="Descrição"><input name="description" required maxLength={500} defaultValue={movement?.description ?? ""} /></Field>
    <Field label="Valor (R$)"><input name="amount" inputMode="decimal" required defaultValue={movement ? (movement.amount_cents / 100).toFixed(2).replace(".", ",") : ""} /></Field>
    <Field label="Data do lançamento"><input name="issue_date" type="date" required defaultValue={movement?.issue_date ?? today(context.timezone)} /></Field>
    <Field label="Vencimento"><input name="due_date" type="date" required defaultValue={movement?.due_date ?? today(context.timezone)} /></Field>
    <Field label="Plano de conta"><select name="chart_account_id" required defaultValue={movement?.chart_account_id ?? ""}><option value="">Selecione</option>{chartAccounts.filter((item) => item.kind === kind).map((item) => <option value={item.id} key={item.id}>{item.code ? `${item.code} · ` : ""}{item.name}</option>)}</select></Field>
    <Field label="Banco ou caixa"><select name="account_id" required defaultValue={movement?.financial_account_id ?? ""}><option value="">Selecione</option>{accounts.map((account) => <option value={account.id} key={account.id}>{account.name}</option>)}</select></Field>
    <Field label="Centro de custo"><select name="cost_center_id" defaultValue={movement?.cost_center_id ?? ""}><option value="">Não informar</option>{costCenters.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}</select></Field>
    <Field label="Número do documento"><input name="document_number" defaultValue={movement?.document_number ?? ""} /></Field>
    <Field label="Contraparte"><select aria-label="Tipo de contraparte" value={counterpartyKind} onChange={(event) => setCounterpartyKind(event.target.value as "" | "CUSTOMER" | "SUPPLIER")}><option value="">Não informar</option><option value="CUSTOMER">Cliente</option><option value="SUPPLIER">Fornecedor</option></select></Field>
    {counterpartyKind === "CUSTOMER" && <Field label="Cliente"><select name="customer_id" required defaultValue={movement?.customer_id ?? ""}><option value="">Selecione</option>{customers.filter((item) => item.active !== false).map((item) => <option value={item.id} key={item.id}>{item.full_name}</option>)}</select></Field>}
    {counterpartyKind === "SUPPLIER" && <Field label="Fornecedor"><select name="supplier_id" required defaultValue={movement?.supplier_id ?? ""}><option value="">Selecione</option>{suppliers.filter((item) => item.active).map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}</select></Field>}
    <Field label="Tags" wide><select name="tag_ids" multiple defaultValue={movement?.tag_ids ?? []} size={Math.min(Math.max(tags.length, 3), 5)}>{tags.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>
    <Field label="Forma de pagamento"><select name="payment_method" defaultValue={movement?.payment_method ?? "CASH"}>{paymentMethods.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></Field>
    <Field label="Observações"><input name="reference" placeholder="PIX, NSU ou comprovante" defaultValue={movement?.reference ?? ""} /></Field>
    <div className={`${managerStyles.toolbarGroup} ${managerStyles.formWide}`}><button className={managerStyles.button}><CircleDollarSign size={16} /> {movement ? "Salvar" : "Lançar no Caixa"}</button><button className={`${managerStyles.button} ${managerStyles.buttonSoft}`} type="button" onClick={onClose}>Cancelar</button></div>
  </form></div>;
}

function ReverseDialog({ title, description, onClose, onConfirm }: { title: string; description: string; onClose: () => void; onConfirm: (reason: string) => void }) {
  const [reason, setReason] = useState("");
  return <div className={styles.cashModalLayer} role="presentation"><button className={styles.cashModalBackdrop} type="button" aria-label="Fechar confirmação" onClick={onClose} /><form className={`${styles.cashDialog} ${managerStyles.form}`} role="dialog" aria-modal="true" aria-labelledby="reverse-title" onSubmit={(event) => { event.preventDefault(); onConfirm(reason.trim()); }}>
    <div className={styles.cashDialogHeader}><h2 id="reverse-title">{title}</h2><button type="button" className={managerStyles.button} onClick={onClose}>Fechar</button></div>
    <p className={`${managerStyles.formWide} ${managerStyles.muted}`}>{description}</p>
    <Field label="Motivo do estorno" wide><textarea value={reason} onChange={(event) => setReason(event.target.value)} required maxLength={240} /></Field>
    <div className={`${managerStyles.toolbarGroup} ${managerStyles.formWide}`}><button className={`${managerStyles.button} ${managerStyles.buttonDanger}`}>Confirmar estorno</button><button className={`${managerStyles.button} ${managerStyles.buttonSoft}`} type="button" onClick={onClose}>Cancelar</button></div>
  </form></div>;
}
