export type ContractItemKind = "TITLE" | "NUMBER" | "PARTY" | "CLAUSE" | "PARAGRAPH" | "TEXT" | "DATE" | "SIGNATURE" | "IMAGE";
export type ContractAcceptanceMode = "CLICK" | "SELFIE" | "PHOTO_ID";
export type ContractItem = { id: string; kind: ContractItemKind; text: string; asset_path?: string };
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
  ["organization_name", "Nome da empresa"],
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
};
