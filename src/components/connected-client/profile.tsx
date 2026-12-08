"use client";

import { Check, ChevronRight, Download, LoaderCircle, LogOut, MessageCircle, Pencil, Save, Search, ShieldCheck, Trash2, UserRound, UserPlus, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  getCustomerPrivacy,
  getMyCustomerContractAddress,
  listCustomerDependents,
  createCustomerDependent,
  updateCustomerDependent,
  deleteCustomerDependent,
  recordWhatsappConsent,
  saveMyCustomerContractAddress,
  submitPrivacyRequest,
  toClientError,
  upsertMyClientAccount,
} from "@/components/connected-client/api";
import { useConnectedClient } from "@/components/connected-client/context";
import { formatInstant, initials, locationLabel } from "@/components/connected-client/format";
import { AuthPrompt, ConnectedClientGate } from "@/components/connected-client/state";
import type { CustomerContractAddress, CustomerDependent, PrivacyRequest } from "@/components/connected-client/types";
import styles from "@/components/connected-client/connected-client.module.css";
import { formatBirthDateInput, normalizeBirthDateInput, parseBirthDateInput } from "@/lib/birth-date";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { cpfCnpjDigits, formatCpfCnpj, isCpfCnpjValid } from "@/lib/cpf-cnpj";
import { clientVocabulary } from "@/components/connected-client/vocabulary";
import { normalizePhoneE164 } from "@/lib/phone";
import { notifyClientAccountSaved } from "@/components/connected-client/account-events";

export function ConnectedProfile() {
  return <ConnectedClientGate><ProfileContent /></ConnectedClientGate>;
}

function ProfileContent() {
  const { context, user, account, customer, organizations, authLoading, reloadCustomer, selectTenant, signOut, identity, entry } = useConnectedClient();
  const vocabulary = clientVocabulary(identity, entry?.product_key);
  const profileIdentity = user ? `${user.id}:${account?.auth_user_id ?? "new"}` : "";
  const supabase = useMemo(() => getSupabaseBrowserClient(), []);
  const [fullName, setFullName] = useState("");
  const [phone, setPhone] = useState("");
  const [birthDate, setBirthDate] = useState("");
  const [whatsappGranted, setWhatsappGranted] = useState(false);
  const [marketingGranted, setMarketingGranted] = useState(false);
  const [requests, setRequests] = useState<PrivacyRequest[]>([]);
  const [loadingPrivacy, setLoadingPrivacy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [initializedIdentity, setInitializedIdentity] = useState("");
  const [confirmDeletion, setConfirmDeletion] = useState(false);
  const [searchSlug, setSearchSlug] = useState("");
  const [cpfCnpj, setCpfCnpj] = useState("");
  const [personalOpen, setPersonalOpen] = useState(false);
  const [dependents, setDependents] = useState<CustomerDependent[]>([]);
  const [dependentsOpen, setDependentsOpen] = useState(false);
  const [establishmentsOpen, setEstablishmentsOpen] = useState(false);
  const [communicationOpen, setCommunicationOpen] = useState(false);
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const [dependentDraft, setDependentDraft] = useState<{ id?: string; fullName: string; birthDate: string; relationship: CustomerDependent["relationship"] }>({ fullName: "", birthDate: "", relationship: "CHILD" });
  const [profileTab, setProfileTab] = useState<"personal" | "address">("personal");
  const [contractAddressModule, setContractAddressModule] = useState<{ key: string; enabled: boolean }>({ key: "", enabled: false });
  const [loadedAddressKey, setLoadedAddressKey] = useState("");
  const [contractAddress, setContractAddress] = useState<CustomerContractAddress>({ street: "", number: "", complement: "", district: "", city: "", state: "", postal_code: "" });
  const profileAddressKey = context && customer ? `${context.organization.id}:${customer.id}` : "";
  const contractAddressEnabled = Boolean(profileAddressKey && contractAddressModule.key === profileAddressKey && contractAddressModule.enabled);
  const contractAddressLoading = Boolean(profileAddressKey && loadedAddressKey !== profileAddressKey);

  useEffect(() => {
    if (!user) return;
    if (initializedIdentity === profileIdentity) return;
    queueMicrotask(() => {
      setFullName(account?.full_name ?? String(user.user_metadata?.full_name ?? user.user_metadata?.name ?? ""));
      setPhone(account?.phone_e164 ?? "");
      setBirthDate(formatBirthDateInput(account?.birth_date));
      setCpfCnpj(account?.cpf_cnpj ?? "");
      setInitializedIdentity(profileIdentity);
    });
  }, [account, initializedIdentity, profileIdentity, user]);

  const loadDependents = useCallback(async () => {
    if (!supabase || !context || !customer) return setDependents([]);
    try { setDependents(await listCustomerDependents(supabase, context.organization.id, customer.id)); }
    catch (cause: unknown) { setError(toClientError(cause, "Não foi possível carregar dependentes.")); }
  }, [context, customer, supabase]);

  useEffect(() => { queueMicrotask(() => { void loadDependents(); }); }, [loadDependents]);

  useEffect(() => {
    if (!supabase || !context || !customer) {
      return;
    }
    let active = true;
    void getMyCustomerContractAddress(supabase, context.organization.id).then((result) => {
      if (!active) return;
      const key = `${context.organization.id}:${customer.id}`;
      setContractAddressModule({ key, enabled: result.enabled });
      setContractAddress(result.address);
      setLoadedAddressKey(key);
      if (!result.enabled) setProfileTab("personal");
    }).catch((cause: unknown) => {
      if (!active) return;
      setContractAddress({ street: "", number: "", complement: "", district: "", city: "", state: "", postal_code: "" });
      const key = `${context.organization.id}:${customer.id}`;
      setContractAddressModule({ key, enabled: false });
      setLoadedAddressKey(key);
      setError(toClientError(cause, "Não foi possível carregar o endereço."));
    });
    return () => { active = false; };
  }, [context, customer, supabase]);

  const loadPrivacy = useCallback(async () => {
    if (!supabase || !context || !customer) {
      setRequests([]);
      setWhatsappGranted(false);
      setMarketingGranted(false);
      return;
    }
    setLoadingPrivacy(true);
    try {
      const result = await getCustomerPrivacy(supabase, context.organization.id, customer.id);
      setWhatsappGranted(result.whatsappGranted);
      setMarketingGranted(result.marketingGranted);
      setRequests(result.requests);
    } catch (cause: unknown) {
      setError(toClientError(cause, "Não foi possível carregar privacidade."));
    } finally {
      setLoadingPrivacy(false);
    }
  }, [context, customer, supabase]);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => { if (active) void loadPrivacy(); });
    return () => { active = false; };
  }, [loadPrivacy]);

  if (!context) return null;
  if (authLoading) return <div className={styles.state} role="status"><LoaderCircle className={styles.spin} /> Validando sessão…</div>;
  if (!user) return <AuthPrompt description="Entre para gerenciar seus dados, consentimentos e direitos LGPD." />;
  if (initializedIdentity !== profileIdentity) return <div className={styles.state} role="status"><LoaderCircle className={styles.spin} /> Carregando dados do perfil…</div>;
  const organizationId = context.organization.id;

  async function saveProfile() {
    if (!supabase || !account) return;
    const phoneE164 = normalizePhoneE164(phone) ?? (phone.trim() ? null : account.phone_e164);
    const parsedBirthDate = birthDate ? parseBirthDateInput(birthDate) : null;
    if (fullName.trim().length < 2) {
      setError("Informe nome completo.");
      return;
    }
    if (!phoneE164 || !/^\+[1-9][0-9]{7,14}$/u.test(phoneE164)) {
      setError("Telefone deve estar em E.164. Exemplo: +5511999999999.");
      return;
    }
    if (birthDate && !parsedBirthDate) {
      setError("Informe a data de nascimento no formato DD/MM/AAAA.");
      return;
    }
    if (!isCpfCnpjValid(cpfCnpj)) { setError("CPF/CNPJ deve ter 11 ou 14 dígitos."); return; }
    setBusy(true);
    setError("");
    try {
      await upsertMyClientAccount(supabase, {
        fullName: fullName.trim(),
        phoneE164,
        birthDate: parsedBirthDate,
        termsPolicyVersion: account.terms_policy_version,
        cpfCnpj: cpfCnpjDigits(cpfCnpj) || null,
      });
      setFullName(fullName.trim());
      setPhone(phoneE164);
      notifyClientAccountSaved();
      await reloadCustomer();
      setNotice("Perfil atualizado.");
    } catch (cause: unknown) {
      setError(toClientError(cause, "Não foi possível salvar perfil."));
    } finally {
      setBusy(false);
    }
  }

  async function saveContractAddress() {
    if (!supabase || !context || !customer || !contractAddressEnabled) return;
    setBusy(true); setError("");
    try {
      const saved = await saveMyCustomerContractAddress(supabase, {
        organizationId: context.organization.id, customerId: customer.id, address: contractAddress,
      });
      setContractAddress(saved);
      setNotice("Endereço atualizado.");
    } catch (cause: unknown) {
      setError(toClientError(cause, "Não foi possível salvar endereço."));
    } finally {
      setBusy(false);
    }
  }

  function dependentAge(value: string) {
    if (!value) return "—";
    const birth = new Date(`${value}T12:00:00`); const today = new Date();
    let age = today.getFullYear() - birth.getFullYear();
    if (today < new Date(today.getFullYear(), birth.getMonth(), birth.getDate())) age -= 1;
    return `${Math.max(0, age)} ${Math.max(0, age) === 1 ? "ano" : "anos"}`;
  }
  async function saveDependent() {
    if (!supabase || !context || !customer || !dependentDraft.fullName.trim() || !dependentDraft.birthDate) return;
    setBusy(true); setError("");
    try {
      const input = { organizationId: context.organization.id, customerId: customer.id, fullName: dependentDraft.fullName.trim(), birthDate: dependentDraft.birthDate, relationship: dependentDraft.relationship };
      if (dependentDraft.id) await updateCustomerDependent(supabase, { ...input, dependentId: dependentDraft.id }); else await createCustomerDependent(supabase, input);
      setDependentDraft({ fullName: "", birthDate: "", relationship: "CHILD" }); await loadDependents(); setNotice("Dependente salvo.");
    } catch (cause: unknown) { setError(toClientError(cause, "Não foi possível salvar dependente.")); }
    finally { setBusy(false); }
  }
  async function removeDependent(id: string) {
    if (!supabase || !context) return; setBusy(true); setError("");
    try { await deleteCustomerDependent(supabase, context.organization.id, id); await loadDependents(); setNotice("Dependente removido."); }
    catch (cause: unknown) { setError(toClientError(cause, "Não foi possível excluir dependente.")); }
    finally { setBusy(false); }
  }

  async function updateWhatsapp(next: boolean, marketing = false) {
    if (!supabase || !customer) {
      setError("Salve dados pessoais antes de alterar consentimento.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await recordWhatsappConsent(supabase, { organizationId, customerId: customer.id, granted: next, kind: marketing ? "MARKETING" : "WHATSAPP_TRANSACTIONAL" });
      if (marketing) setMarketingGranted(next); else setWhatsappGranted(next);
      setNotice(next ? "Preferência de comunicação ativada." : "Preferência de comunicação desativada.");
      await loadPrivacy();
    } catch (cause: unknown) {
      setError(toClientError(cause, "Não foi possível atualizar consentimento."));
    } finally {
      setBusy(false);
    }
  }

  async function requestPrivacy(kind: PrivacyRequest["kind"]) {
    if (!supabase || !customer) {
      setError("Salve dados pessoais antes de abrir solicitação.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await submitPrivacyRequest(supabase, { organizationId, customerId: customer.id, kind });
      setNotice(kind === "EXPORT" ? "Pedido de exportação aberto." : "Pedido de exclusão aberto. Dados não são apagados imediatamente.");
      setConfirmDeletion(false);
      await loadPrivacy();
    } catch (cause: unknown) {
      setError(toClientError(cause, "Não foi possível abrir solicitação."));
    } finally {
      setBusy(false);
    }
  }

  const exportPending = requests.some((request) => request.kind === "EXPORT" && ["OPEN", "IN_PROGRESS"].includes(request.status));
  const deletionPending = requests.some((request) => request.kind === "DELETION" && ["OPEN", "IN_PROGRESS"].includes(request.status));
  const logoUrl = (path: string | null | undefined) => path
    ? supabase?.storage.from("organization-logos").getPublicUrl(path).data.publicUrl ?? null
    : null;
  return (
    <div className={styles.profile}>
      <header className={styles.pageHeading}><h1>Perfil e privacidade</h1><p>Gerencie seus dados e preferências de comunicação {vocabulary.inOrganization}.</p></header>
      {notice && <div className={styles.notice} role="status"><Check size={17} /><span>{notice}</span><button type="button" onClick={() => setNotice("")} aria-label="Fechar aviso"><X size={15} /></button></div>}
      {error && <div className={styles.errorBox} role="alert"><strong>Ação não concluída</strong><span>{error}</span></div>}
      <div className={styles.profileGrid}>
        <div className={styles.profileMain}>
          <section className={`${styles.panel} ${styles.collapsiblePanel}`}>
            <button type="button" className={styles.sectionToggle} onClick={() => setPersonalOpen((value) => !value)} aria-expanded={personalOpen} aria-controls="client-personal-data"><span className={styles.sectionIcon}><UserRound size={18} /></span><span><strong>Dados pessoais</strong></span><ChevronRight size={17} className={personalOpen ? styles.sectionToggleOpen : ""} /></button>
            {personalOpen && <div id="client-personal-data" className={styles.collapsibleContent}>
              <div className={styles.profileTabs} role="tablist" aria-label="Cadastro do cliente">
                <button type="button" role="tab" aria-selected={profileTab === "personal"} className={profileTab === "personal" ? styles.profileTabSelected : ""} onClick={() => setProfileTab("personal")}>Dados pessoais</button>
                {contractAddressEnabled && <button type="button" role="tab" aria-selected={profileTab === "address"} className={profileTab === "address" ? styles.profileTabSelected : ""} onClick={() => setProfileTab("address")}>Endereço</button>}
              </div>
              {profileTab === "personal" ? <>
                <div className={styles.formGrid}><label>Nome completo<input value={fullName} onChange={(event) => setFullName(event.target.value)} autoComplete="name" /></label><label>CPF/CNPJ<input value={cpfCnpj} onChange={(event) => setCpfCnpj(formatCpfCnpj(event.target.value))} placeholder="CPF ou CNPJ" inputMode="numeric" /></label><label>Telefone/Whatsapp<input value={phone} onChange={(event) => setPhone(event.target.value)} placeholder="+5511999999999" inputMode="tel" autoComplete="tel" /></label><label>E-mail <small>gerenciado pela autenticação</small><input type="email" value={user.email ?? ""} disabled autoComplete="email" /></label><label>Data de nascimento <small>opcional · DD/MM/AAAA</small><input type="text" value={birthDate} onChange={(event) => setBirthDate(normalizeBirthDateInput(event.target.value))} placeholder="DD/MM/AAAA" inputMode="numeric" autoComplete="bday" maxLength={10} /></label></div>
                <button type="button" className={`${styles.primaryButton} ${styles.profileSaveButton}`} disabled={busy} onClick={() => void saveProfile()}><Save size={16} /> {busy ? "Salvando…" : "Salvar dados"}</button>
                <section className={`${styles.dependentsPanel} ${styles.collapsiblePanel} ${styles.profileSubcard}`}>
                <button type="button" className={styles.sectionToggle} onClick={() => setDependentsOpen((value) => !value)} aria-expanded={dependentsOpen} aria-controls="client-dependents"><span className={styles.sectionIcon}><UserPlus size={18} /></span><span><strong>Dependentes</strong></span><ChevronRight size={17} className={dependentsOpen ? styles.sectionToggleOpen : ""} /></button>
                {dependentsOpen && <div id="client-dependents" className={styles.dependentsContent}>
                  <div className={styles.dependentsForm}>
                    <label>Nome<input value={dependentDraft.fullName} onChange={(event) => setDependentDraft((d) => ({ ...d, fullName: event.target.value }))} placeholder="Nome completo" /></label>
                    <label>Data de nascimento<input aria-label="Data de nascimento do dependente" type="date" value={dependentDraft.birthDate} onChange={(event) => setDependentDraft((d) => ({ ...d, birthDate: event.target.value }))} /></label>
                    <span className={styles.dependentAge}><small>Idade calculada</small><strong>{dependentDraft.birthDate ? `${dependentAge(dependentDraft.birthDate)} anos` : "—"}</strong></span>
                    <label>Parentesco<select value={dependentDraft.relationship} onChange={(event) => setDependentDraft((d) => ({ ...d, relationship: event.target.value as CustomerDependent["relationship"] }))}><option value="CHILD">Filho(a)</option><option value="SPOUSE">Cônjuge</option><option value="EMPLOYEE">Funcionário</option><option value="PARENT">Pai/Mãe</option><option value="OTHER">Outros</option></select></label>
                    <button type="button" className={styles.primaryButton} disabled={busy || dependents.length >= 8 && !dependentDraft.id} onClick={() => void saveDependent()}><Save size={16} /> {dependentDraft.id ? "Salvar alteração" : "Adicionar dependente"}</button>
                  </div>
                  {dependents.length > 0 ? <div className={styles.dependentsTable} role="table" aria-label="Dependentes cadastrados">
                    <div className={styles.dependentsTableHead} role="row"><span>Nome</span><span>Nascimento</span><span>Idade</span><span>Parentesco</span><span className="sr-only">Ações</span></div>
                    {dependents.map((item) => <div className={styles.dependentsTableRow} role="row" key={item.id}><span><strong>{item.full_name}</strong></span><span>{item.birth_date}</span><span>{dependentAge(item.birth_date)} anos</span><span>{({ CHILD: "Filho(a)", SPOUSE: "Cônjuge", EMPLOYEE: "Funcionário", PARENT: "Pai/Mãe", OTHER: "Outros" } as Record<string, string>)[item.relationship]}</span><span className={styles.dependentActions}><button type="button" className={styles.iconButtonSmall} aria-label={`Editar ${item.full_name}`} onClick={() => setDependentDraft({ id: item.id, fullName: item.full_name, birthDate: item.birth_date, relationship: item.relationship })}><Pencil size={15} /></button><button type="button" className={`${styles.iconButtonSmall} ${styles.iconButtonDanger}`} aria-label={`Excluir ${item.full_name}`} onClick={() => void removeDependent(item.id)}><Trash2 size={15} /></button></span></div>)}
                  </div> : <div className={styles.dependentsEmpty}><UserPlus size={19} /><span><strong>Nenhum dependente cadastrado</strong><small>Adicione alguém que poderá ser atendido no lugar do cliente.</small></span></div>}
                </div>}
                </section>
              </> : <section role="tabpanel" className={styles.profileAddressPanel}>
                {contractAddressLoading ? <p role="status">Carregando endereço…</p> : <>
                  <div className={styles.formGrid}>
                    <label>Rua<input value={contractAddress.street} onChange={(event) => setContractAddress((address) => ({ ...address, street: event.target.value }))} maxLength={160} autoComplete="street-address" /></label>
                    <label>Número<input value={contractAddress.number} onChange={(event) => setContractAddress((address) => ({ ...address, number: event.target.value }))} maxLength={40} /></label>
                    <label>Complemento<input value={contractAddress.complement} onChange={(event) => setContractAddress((address) => ({ ...address, complement: event.target.value }))} maxLength={120} /></label>
                    <label>Bairro<input value={contractAddress.district} onChange={(event) => setContractAddress((address) => ({ ...address, district: event.target.value }))} maxLength={120} /></label>
                    <label>Cidade<input value={contractAddress.city} onChange={(event) => setContractAddress((address) => ({ ...address, city: event.target.value }))} maxLength={120} /></label>
                    <label>Estado/UF<input value={contractAddress.state} onChange={(event) => setContractAddress((address) => ({ ...address, state: event.target.value.toUpperCase().slice(0, 2) }))} maxLength={2} autoComplete="address-level1" /></label>
                    <label>CEP<input value={contractAddress.postal_code} onChange={(event) => setContractAddress((address) => ({ ...address, postal_code: event.target.value }))} maxLength={20} autoComplete="postal-code" /></label>
                  </div>
                  <button type="button" className={`${styles.primaryButton} ${styles.profileSaveButton}`} disabled={busy} onClick={() => void saveContractAddress()}><Save size={16} /> {busy ? "Salvando…" : "Salvar endereço"}</button>
                </>}
              </section>}
            </div>}
          </section>
          <section className={`${styles.panel} ${styles.collapsiblePanel}`}>
            <button type="button" className={`${styles.sectionToggle} ${styles.establishmentsToggle}`} onClick={() => setEstablishmentsOpen((value) => !value)} aria-expanded={establishmentsOpen} aria-controls="client-establishments"><span className={styles.sectionIcon}><Search size={18} /></span><span><strong>Meus estabelecimentos</strong></span><ChevronRight size={17} className={establishmentsOpen ? styles.sectionToggleOpen : ""} /><span className="brand__mark" aria-hidden="true"><span>D</span></span></button>
            {establishmentsOpen && <div id="client-establishments" className={styles.collapsibleContent}>
            <form className={styles.formGrid} onSubmit={(event) => { event.preventDefault(); if (searchSlug.trim()) selectTenant(searchSlug); }}>
              <label>Conectar a outro estabelecimento<input value={searchSlug} onChange={(event) => setSearchSlug(event.target.value)} placeholder="slug-do-estabelecimento" autoComplete="off" /></label>
              <button type="submit" className={styles.primaryButton}>Pesquisar Estabelecimento</button>
            </form>
            <div className={styles.organizationList}>
              {organizations.map((item) => <article className={styles.organizationCard} key={item.organization_id}>
                {logoUrl(item.logo_path) ? <img src={logoUrl(item.logo_path)!} alt="" /> : <span className={styles.organizationLogoFallback}>{initials(item.organization_name)}</span>}
                <div><strong>{item.organization_name}</strong><small>{({ "los-barberos": "Los Barberos", "le-gras": "Le Gras", "pro-stetic": "ProStetic", "music-pro": "MusicPro", ateliepro: "AteliePro" } as Record<string, string>)[item.product_key ?? ""] ?? "Produto indisponível"}</small><small>{item.location?.name ?? "Unidade"}</small><small>{locationLabel(item.location?.address)}</small>{item.public_contact_phone_e164 && <small>WhatsApp: {item.public_contact_phone_e164}</small>}</div>
                <button type="button" className={styles.secondaryButton} disabled={item.organization_slug === context.organization.slug} onClick={() => selectTenant(item.organization_slug)}>{item.organization_slug === context.organization.slug ? "Conectado" : "Conectar"}</button>
              </article>)}
              {!organizations.length && <p className={styles.empty}>Nenhum estabelecimento conectado ainda.</p>}
            </div>
            </div>}
          </section>
          <section className={`${styles.panel} ${styles.collapsiblePanel}`}>
            <button type="button" className={styles.sectionToggle} onClick={() => setCommunicationOpen((value) => !value)} aria-expanded={communicationOpen} aria-controls="client-communication"><span className={styles.sectionIcon}><MessageCircle size={18} /></span><span><strong>Comunicação</strong></span><ChevronRight size={17} className={communicationOpen ? styles.sectionToggleOpen : ""} /></button>
            {communicationOpen && <div id="client-communication" className={styles.collapsibleContent}>
            <div className={styles.consent}><div><strong>WhatsApp transacional</strong><p>Confirmação, lembrete e alteração de horário. Opt-out imediato.</p></div><label className={styles.switch}><input type="checkbox" checked={whatsappGranted} disabled={busy || loadingPrivacy || !customer} onChange={(event) => void updateWhatsapp(event.target.checked)} /><span /></label></div>
            <div className={styles.consent}><div><strong>Marketing e mensagens personalizadas</strong><p>Felicitações, retorno após atendimento e promoções. Pode desativar a qualquer momento.</p></div><label className={styles.switch}><input aria-label="Marketing e mensagens personalizadas" type="checkbox" checked={marketingGranted} disabled={busy || loadingPrivacy || !customer} onChange={(event) => void updateWhatsapp(event.target.checked, true)} /><span /></label></div>
            <p className={styles.privacyNote}><ShieldCheck size={16} /> Preferências independentes. Desativar marketing mantém seus avisos de reserva.</p>
            </div>}
          </section>
          <section className={`${styles.panel} ${styles.collapsiblePanel}`}>
            <button type="button" className={styles.sectionToggle} onClick={() => setPrivacyOpen((value) => !value)} aria-expanded={privacyOpen} aria-controls="client-privacy"><span className={styles.sectionIcon}><ShieldCheck size={18} /></span><span><strong>Direitos LGPD</strong></span><ChevronRight size={17} className={privacyOpen ? styles.sectionToggleOpen : ""} /></button>
            {privacyOpen && <div id="client-privacy" className={styles.collapsibleContent}>
            <div className={styles.privacyActions}><button type="button" className={styles.secondaryButton} disabled={busy || !customer || exportPending} onClick={() => void requestPrivacy("EXPORT")}><Download size={16} /> {exportPending ? "Exportação em andamento" : "Solicitar exportação"}</button><button type="button" className={styles.dangerOutline} disabled={busy || !customer || deletionPending} onClick={() => setConfirmDeletion(true)}><Trash2 size={16} /> {deletionPending ? "Exclusão em análise" : "Solicitar exclusão"}</button></div>
            {loadingPrivacy ? <p className={styles.loadingLine}><LoaderCircle className={styles.spin} /> Carregando solicitações…</p> : requests.length > 0 && <div className={styles.requestList}><h3>Solicitações</h3>{requests.map((request) => <article key={request.id}><span>{request.kind}</span><strong>{request.status.replaceAll("_", " ")}</strong><small>{formatInstant(request.requested_at, context.organization.timezone)}</small></article>)}</div>}
            </div>}
          </section>
          <button type="button" className={styles.signOut} onClick={() => void signOut()}><LogOut size={16} /> Sair</button>
        </div>
      </div>
      {confirmDeletion && <div className={styles.modalLayer}><button type="button" className={styles.backdrop} onClick={() => setConfirmDeletion(false)} aria-label="Fechar confirmação" /><section className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="delete-request-title"><button type="button" className={styles.modalClose} onClick={() => setConfirmDeletion(false)} aria-label="Fechar"><X /></button><Trash2 className={styles.warning} /><h2 id="delete-request-title">Solicitar exclusão?</h2><p>Isso abre pedido LGPD. Retenção legal e compromissos ativos serão avaliados; exclusão não ocorre neste clique.</p><footer><button type="button" className={styles.secondaryButton} onClick={() => setConfirmDeletion(false)}>Voltar</button><button type="button" className={styles.dangerButton} disabled={busy} onClick={() => void requestPrivacy("DELETION")}>Abrir solicitação</button></footer></section></div>}
    </div>
  );
}
