"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, FileDown, Pencil, Plus, Save, Settings2, X } from "lucide-react";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { contractVariables, defaultContractSettings, type ContractAcceptanceMode, type ContractItem, type ContractItemKind, type ContractSettings } from "@/lib/contract-model";
import type { ContractTemplateRow, loadContractsData } from "@/lib/contracts-server";
import styles from "./contracts-manager.module.css";

type Props = NonNullable<Awaited<ReturnType<typeof loadContractsData>>>;
type Draft = { id: string | null; name: string; mode: ContractAcceptanceMode; settings: ContractSettings; items: ContractItem[] };
const emptyDraft = (): Draft => ({
  id: null, name: "", mode: "CLICK", settings: { ...defaultContractSettings },
  items: [
    { id: crypto.randomUUID(), kind: "TITLE", text: "CONTRATO DE PRESTAÇÃO DE SERVIÇOS" },
    { id: crypto.randomUUID(), kind: "NUMBER", text: "Contrato nº {{contract_number}}" },
    { id: crypto.randomUUID(), kind: "PARTY", text: "CONTRATANTE: {{customer_name}}" },
    { id: crypto.randomUUID(), kind: "PARTY", text: "CONTRATADA: {{organization_name}}" },
  ],
});
const itemLabels: Record<ContractItemKind, string> = {
  TITLE: "Título", NUMBER: "Numeração", PARTY: "Parte", CLAUSE: "Cláusula", PARAGRAPH: "Parágrafo",
  TEXT: "Texto", DATE: "Data", SIGNATURE: "Assinaturas", IMAGE: "Imagem",
};
const addKinds: ContractItemKind[] = ["CLAUSE", "PARAGRAPH", "TEXT", "DATE", "IMAGE", "SIGNATURE"];

export function ContractsManager(props: Props) {
  const router = useRouter();
  const [filter, setFilter] = useState<"ACTIVE" | "INACTIVE">("ACTIVE");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [variableFor, setVariableFor] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [linkedId, setLinkedId] = useState(props.plan?.contract_template_id ?? null);
  const versions = new Map(props.versions.map((version) => [version.id, version]));
  const visible = props.templates.filter((template) => template.active === (filter === "ACTIVE"));

  function edit(template: ContractTemplateRow) {
    const version = template.current_version_id ? versions.get(template.current_version_id) : null;
    setDraft({ id: template.id, name: template.name, mode: version?.acceptance_mode ?? "CLICK",
      settings: { ...defaultContractSettings, ...version?.settings }, items: version?.items?.map((item) => ({ ...item, id: item.id || crypto.randomUUID() })) ?? [] });
    setMessage("");
  }
  function updateItem(id: string, patch: Partial<ContractItem>) {
    setDraft((current) => current && ({ ...current, items: current.items.map((item) => item.id === id ? { ...item, ...patch } : item) }));
  }
  function addItem(kind: ContractItemKind, afterId?: string) {
    const item: ContractItem = { id: crypto.randomUUID(), kind, text: kind === "DATE" ? "{{contract_date}}" : kind === "SIGNATURE" ? "Assinatura do contratante: {{customer_name}}" : "" };
    setDraft((current) => {
      if (!current) return null;
      const items = [...current.items];
      items.splice(afterId ? items.findIndex((entry) => entry.id === afterId) + 1 : items.length, 0, item);
      return { ...current, items };
    });
  }
  function moveItem(id: string, offset: number) {
    setDraft((current) => {
      if (!current) return null;
      const items = [...current.items];
      const index = items.findIndex((item) => item.id === id);
      const target = index + offset;
      if (index < 0 || target < 0 || target >= items.length) return current;
      [items[index], items[target]] = [items[target], items[index]];
      return { ...current, items };
    });
  }
  async function uploadImage(itemId: string, file: File) {
    if (!["image/jpeg", "image/png"].includes(file.type) || file.size > 10 * 1024 * 1024) { setMessage("Use imagem JPG ou PNG de até 10 MB."); return; }
    const client = getSupabaseBrowserClient();
    if (!client) return;
    const ext = file.type === "image/png" ? "png" : "jpg";
    const path = `${props.organizationId}/${crypto.randomUUID()}.${ext}`;
    setBusy(true);
    const { error } = await client.storage.from("contract-assets").upload(path, file, { upsert: false, contentType: file.type });
    setBusy(false);
    if (error) setMessage(error.message);
    else updateItem(itemId, { asset_path: path, text: file.name });
  }
  async function save() {
    if (!draft || busy) return;
    const client = getSupabaseBrowserClient();
    if (!client) return;
    setBusy(true); setMessage("");
    const result = await client.rpc("save_contract_template", {
      p_organization_id: props.organizationId, p_template_id: draft.id, p_name: draft.name.trim(),
      p_acceptance_mode: draft.mode, p_settings: draft.settings, p_items: draft.items,
    });
    setBusy(false);
    if (result.error) { setMessage(result.error.message); return; }
    setDraft(null);
    setMessage("Modelo salvo. Novas ofertas usarão esta versão.");
    router.refresh();
  }
  async function select(templateId: string) {
    if (!props.plan || busy) return;
    const client = getSupabaseBrowserClient();
    if (!client) return;
    setBusy(true);
    const { error } = await client.rpc("set_subscription_plan_contract_template", {
      p_organization_id: props.organizationId, p_plan_id: props.plan.id, p_template_id: templateId,
    });
    setBusy(false);
    if (error) setMessage(error.message);
    else { setLinkedId(templateId); setMessage("Modelo vinculado ao plano. Ofertas anteriores permanecem com seu contrato original."); router.refresh(); }
  }
  async function toggle(template: ContractTemplateRow) {
    if (busy) return;
    if (template.active && !window.confirm(`Inativar “${template.name}”? Planos vinculados usarão o contrato padrão nas novas ofertas.`)) return;
    const client = getSupabaseBrowserClient();
    if (!client) return;
    setBusy(true);
    const { error } = await client.rpc("set_contract_template_active", {
      p_organization_id: props.organizationId, p_template_id: template.id, p_active: !template.active,
    });
    setBusy(false);
    if (error) setMessage(error.message);
    else { setMessage(template.active ? "Modelo inativado." : "Modelo reativado."); router.refresh(); }
  }
  if (!props.enabled) return <main className={styles.page}>
    <Link href="/gestor/catalogo/planos" className={styles.back}><ArrowLeft size={18} /> Planos de assinatura</Link>
    <h1>Contratos</h1><p>Ative o módulo Contratos em Configurações → Módulos para criar e vincular modelos.</p>
    <Link className={styles.primary} href="/gestor/configuracoes/modulos">Abrir módulos</Link>
  </main>;
  return <main className={styles.page}>
    <div className={styles.topbar}><Link href="/gestor/catalogo/planos" className={styles.back}><ArrowLeft size={18} /> Planos de assinatura</Link><h1>Contratos</h1></div>
    {props.plan && <p>Selecione modelo para o plano <strong>{props.plan.name}</strong>.</p>}
    {message && <p className={styles.message} role="status">{message}</p>}
    {!draft ? <>
      <div className={styles.toolbar}><label>Modelos <select value={filter} onChange={(event) => setFilter(event.target.value as typeof filter)}><option value="ACTIVE">Ativos</option><option value="INACTIVE">Inativos</option></select></label><button type="button" className={styles.primary} onClick={() => setDraft(emptyDraft())}><Plus size={17} /> Novo modelo</button></div>
      <div className={styles.list}>{visible.length ? visible.map((template) => <article className={styles.template} key={template.id}>
        <div><strong>{template.name}</strong><small>Versão {versions.get(template.current_version_id ?? "")?.version ?? "—"} · Aceite {versions.get(template.current_version_id ?? "")?.acceptance_mode === "SELFIE" ? "com foto do rosto" : versions.get(template.current_version_id ?? "")?.acceptance_mode === "PHOTO_ID" ? "com documento" : "por clique"}</small></div>
        <div className={styles.actions}>{props.plan && template.active && <button type="button" className={linkedId === template.id ? styles.selected : styles.primary} onClick={() => void select(template.id)} disabled={busy}>{linkedId === template.id ? "Selecionado" : "Selecionar"}</button>}
          <button type="button" aria-label={`Editar ${template.name}`} title="Editar" onClick={() => edit(template)}><Pencil size={17} /></button>
          <button type="button" aria-label={`${template.active ? "Inativar" : "Reativar"} ${template.name}`} title={template.active ? "Inativar" : "Reativar"} onClick={() => void toggle(template)} disabled={busy}>{template.active ? "⊘" : "↺"}</button>
        </div>
      </article>) : <p>Nenhum modelo {filter === "ACTIVE" ? "ativo" : "inativo"}.</p>}</div>
    </> : <>
      <div className={styles.editorTop}><button type="button" onClick={() => setDraft(null)}><ArrowLeft size={17} /> Modelos</button>
        <button type="button" onClick={() => { if (draft.id) window.open(`/api/contracts/pdf?templateId=${encodeURIComponent(draft.id)}`, "_blank", "noopener,noreferrer"); else setMessage("Salve o modelo para visualizar o PDF."); }}><FileDown size={17} /> Visualizar em PDF</button>
        <button type="button" onClick={() => setSettingsOpen(true)}><Settings2 size={17} /> Configurações</button>
        <button type="button" className={styles.primary} onClick={() => void save()} disabled={busy}><Save size={17} /> {busy ? "Salvando…" : "Salvar modelo"}</button>
      </div>
      <div className={styles.editorName}><label>Nome do modelo<input value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} maxLength={120} placeholder="Ex.: Prestação de serviços" /></label>
        <label>Forma de aceite<select value={draft.mode} onChange={(event) => setDraft({ ...draft, mode: event.target.value as ContractAcceptanceMode })}><option value="CLICK">Clique no botão</option><option value="SELFIE">Foto do rosto</option><option value="PHOTO_ID">Documento com foto</option></select></label></div>
      <p>Use variáveis entre chaves para preencher cada contrato. O texto jurídico e a gramática ficam sob controle do gestor.</p>
      <div className={styles.editorGrid}><div className={styles.items}><div className={styles.itemHeading}><span>Tipo de item</span><span>Texto</span></div>
        {draft.items.map((item, index) => <div className={styles.item} key={item.id}>
          <div className={styles.itemControls}><strong>{itemLabels[item.kind]}</strong><div className={styles.itemButtons}>
            <select aria-label={`Adicionar item após ${itemLabels[item.kind]}`} value="" onChange={(event) => { addItem(event.target.value as ContractItemKind, item.id); event.target.value = ""; }}><option value="">＋</option>{addKinds.map((kind) => <option key={kind} value={kind}>{itemLabels[kind]}</option>)}</select>
            <button type="button" aria-label="Mover para cima" disabled={index === 0} onClick={() => moveItem(item.id, -1)}>↑</button><button type="button" aria-label="Mover para baixo" disabled={index === draft.items.length - 1} onClick={() => moveItem(item.id, 1)}>↓</button>
            <button type="button" aria-label="Remover item" onClick={() => setDraft({ ...draft, items: draft.items.filter((entry) => entry.id !== item.id) })}><X size={15} /></button>
          </div></div>
          <div>{item.kind === "IMAGE" && <label className={styles.imageUpload}>Imagem <input type="file" accept="image/jpeg,image/png" onChange={(event) => { const file = event.target.files?.[0]; if (file) void uploadImage(item.id, file); }} />{item.asset_path && <small>Imagem anexada</small>}</label>}
            <textarea value={item.text} onChange={(event) => updateItem(item.id, { text: event.target.value })} rows={Math.max(2, Math.min(7, Math.ceil(item.text.length / 110)))} placeholder="Texto do item" />
            <button type="button" className={styles.variableButton} onClick={() => setVariableFor(variableFor === item.id ? null : item.id)}>Inserir variável</button>
            {variableFor === item.id && <div className={styles.variableList}>{contractVariables.map(([key, label]) => <button key={key} type="button" onClick={() => { updateItem(item.id, { text: `${item.text}${item.text.endsWith(" ") || !item.text ? "" : " "}{{${key}}}` }); setVariableFor(null); }} title={key}>{label}</button>)}</div>}
          </div>
        </div>)}
        <div className={styles.addRow}>{addKinds.map((kind) => <button key={kind} type="button" onClick={() => addItem(kind)}><Plus size={15} /> {itemLabels[kind]}</button>)}</div>
      </div><aside className={styles.help}><h3>Variáveis disponíveis</h3>{contractVariables.map(([key, label]) => <p key={key}><strong>{label}</strong><code>{`{{${key}}}`}</code></p>)}<small>CPF/CNPJ, nascimento, telefone e e-mail podem ser solicitados ao cliente se faltarem.</small></aside></div>
      {settingsOpen && <div className={styles.overlay}><section className={styles.settings} role="dialog" aria-modal="true" aria-label="Configurações do contrato"><div className={styles.settingsHeader}><h2>Configurações</h2><button type="button" aria-label="Fechar" onClick={() => setSettingsOpen(false)}><X /></button></div>
        <label>Formato da cláusula<select value={draft.settings.clause_format} onChange={(event) => setDraft({ ...draft, settings: { ...draft.settings, clause_format: event.target.value as ContractSettings["clause_format"] } })}><option value="NUMBER">1.</option><option value="CLAUSULA">CLÁUSULA 1ª</option></select></label>
        <label>Formato do parágrafo<select value={draft.settings.paragraph_format} onChange={(event) => setDraft({ ...draft, settings: { ...draft.settings, paragraph_format: event.target.value as ContractSettings["paragraph_format"] } })}><option value="SECTION">§ 1º</option><option value="DECIMAL">1.1</option><option value="WORD">PARÁGRAFO 1º</option></select></label>
        {(["header", "show_logo", "show_name"] as const).map((key) => <label className={styles.check} key={key}><input type="checkbox" checked={draft.settings[key]} onChange={(event) => setDraft({ ...draft, settings: { ...draft.settings, [key]: event.target.checked } })} />{key === "header" ? "Cabeçalho" : key === "show_logo" ? "Logo no cabeçalho" : "Nome da empresa no cabeçalho"}</label>)}
        <label>Informações do rodapé<textarea value={draft.settings.footer} onChange={(event) => setDraft({ ...draft, settings: { ...draft.settings, footer: event.target.value } })} rows={3} maxLength={1000} /></label>
        <button className={styles.primary} type="button" onClick={() => setSettingsOpen(false)}>Confirmar</button>
      </section></div>}
    </>}
  </main>;
}
