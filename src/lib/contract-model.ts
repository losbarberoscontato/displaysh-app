export type ContractItemKind = "TITLE" | "NUMBER" | "PARTY" | "CLAUSE" | "PARAGRAPH" | "TEXT" | "DATE" | "SIGNATURE" | "IMAGE";
export type ContractAcceptanceMode = "CLICK" | "SELFIE" | "PHOTO_ID";
export type ContractItem = { id: string; kind: ContractItemKind; text: string; label?: string; asset_path?: string };
export type ContractSettings = {
  clause_format: "NUMBER" | "CLAUSULA";
  paragraph_format: "SECTION" | "DECIMAL" | "WORD";
  header: boolean;
  show_logo: boolean;
  show_name: boolean;
  footer: string;
};

export const defaultContractSettings: ContractSettings = {
  clause_format: "NUMBER",
  paragraph_format: "SECTION",
  header: true,
  show_logo: true,
  show_name: true,
  footer: "",
};

export const contractVariables = [
  ["customer_name", "Nome do cliente"],
  ["customer_cpf", "CPF/CNPJ do cliente"],
  ["customer_birth_date", "Nascimento do cliente"],
  ["customer_phone", "Telefone do cliente"],
  ["customer_email", "E-mail do cliente"],
  ["customer_address_street", "Rua do cliente"],
  ["customer_address_number", "Número do endereço do cliente"],
  ["customer_address_complement", "Complemento do endereço do cliente"],
  ["customer_address_district", "Bairro do cliente"],
  ["customer_address_city", "Cidade do cliente"],
  ["customer_address_state", "Estado do cliente"],
  ["customer_address_postal_code", "CEP do cliente"],
  ["organization_name", "Nome da empresa"],
  ["organization_email", "E-mail da empresa"],
  ["organization_whatsapp", "WhatsApp da empresa"],
  ["organization_cnpj", "CNPJ da empresa"],
  ["organization_address_street", "Rua da empresa"],
  ["organization_address_number", "Número do endereço da empresa"],
  ["organization_address_complement", "Complemento do endereço da empresa"],
  ["organization_address_district", "Bairro da empresa"],
  ["organization_address_city", "Cidade da empresa"],
  ["organization_address_state", "Estado da empresa"],
  ["organization_address_postal_code", "CEP da empresa"],
  ["plan_name", "Nome do plano"],
  ["service_name", "Nome do serviço"],
  ["contract_number", "Número do contrato"],
  ["total_price", "Valor total do plano"],
  ["entry_price", "Valor da entrada"],
  ["installment_count", "Número de parcelas"],
  ["installment_price", "Valor da parcela"],
  ["total_sessions", "Total de sessões"],
  ["duration_months", "Duração em meses"],
  ["session_duration", "Duração da sessão"],
  ["scheduling_mode", "Tipo de agendamento"],
  ["first_session_date", "Data da primeira sessão"],
  ["first_due_date", "Primeiro vencimento"],
  ["contract_date", "Data do contrato"],
] as const;

export const customerContractFields: Record<string, { label: string; type: string; placeholder?: string }> = {
  customer_cpf: { label: "CPF/CNPJ", type: "text", placeholder: "Somente números" },
  customer_birth_date: { label: "Data de nascimento", type: "text", placeholder: "DD/MM/AAAA" },
  customer_phone: { label: "Telefone", type: "tel", placeholder: "+5511999999999" },
  customer_email: { label: "E-mail", type: "email" },
  customer_address_street: { label: "Rua", type: "text" },
  customer_address_number: { label: "Número", type: "text" },
  customer_address_complement: { label: "Complemento", type: "text" },
  customer_address_district: { label: "Bairro", type: "text" },
  customer_address_city: { label: "Cidade", type: "text" },
  customer_address_state: { label: "Estado", type: "text", placeholder: "UF" },
  customer_address_postal_code: { label: "CEP", type: "text" },
};

export function contractItemLabel(items: ContractItem[], index: number, settings: ContractSettings) {
  const item = items[index];
  if (!item) return "";
  if (item.kind === "TEXT") return item.label?.trim() || "Texto";
  if (item.kind === "CLAUSE") {
    const number = items.slice(0, index + 1).filter((entry) => entry.kind === "CLAUSE").length;
    return settings.clause_format === "CLAUSULA" ? `Cláusula ${number}ª` : `Cláusula ${number}.`;
  }
  if (item.kind === "PARAGRAPH") {
    const before = items.slice(0, index + 1);
    const clauseNumber = before.filter((entry) => entry.kind === "CLAUSE").length;
    const lastClauseIndex = before.map((entry) => entry.kind).lastIndexOf("CLAUSE");
    const paragraphNumber = before.slice(lastClauseIndex + 1).filter((entry) => entry.kind === "PARAGRAPH").length;
    if (settings.paragraph_format === "DECIMAL") return `Parágrafo ${clauseNumber}.${paragraphNumber}`;
    if (settings.paragraph_format === "WORD") return `Parágrafo ${paragraphNumber}º`;
    return `§ ${paragraphNumber}º`;
  }
  return ({
    TITLE: "Título", NUMBER: "Numeração", PARTY: "Parte", DATE: "Data", SIGNATURE: "Assinaturas", IMAGE: "Imagem",
    CLAUSE: "Cláusula", PARAGRAPH: "Parágrafo", TEXT: "Texto",
  } satisfies Record<ContractItemKind, string>)[item.kind];
}
