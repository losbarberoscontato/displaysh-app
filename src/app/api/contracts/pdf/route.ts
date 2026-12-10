import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFImage, type PDFPage } from "pdf-lib";
import sharp from "sharp";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import { getAccessContext } from "@/lib/auth/context";
import type { ContractItem, ContractSettings } from "@/lib/contract-model";

export const runtime = "nodejs";

type ContractValues = Record<string, string | null | undefined>;
type RenderedItem = { kind: ContractItem["kind"]; text: string; asset_path?: string };

function printable(text: string) {
  return text.replaceAll("\u00a0", " ").replaceAll("\u2011", "-");
}

function splitLines(text: string, font: PDFFont, size: number, width: number) {
  const lines: string[] = [];
  const safe = Array.from(printable(text), (character) => {
    try { font.encodeText(character); return character; } catch { return "?"; }
  }).join("");
  for (const paragraph of safe.split("\n")) {
    const words = paragraph.split(/\s+/u);
    let line = "";
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (line && font.widthOfTextAtSize(candidate, size) > width) { lines.push(line); line = word; }
      else line = candidate;
    }
    lines.push(line);
  }
  return lines;
}

function renderItems(items: ContractItem[], values: ContractValues, settings: Partial<ContractSettings>): RenderedItem[] {
  let clauseNumber = 0;
  let paragraphNumber = 0;
  return items.map((item) => {
    let text = item.text.replace(/\{\{([a-z_]+)\}\}/gu, (_match, key: string) => values[key] || `[INFORMAR ${key}]`);
    if (item.kind === "CLAUSE") {
      clauseNumber += 1;
      paragraphNumber = 0;
      text = `${settings.clause_format === "CLAUSULA" ? `CLÁUSULA ${clauseNumber}ª — ` : `${clauseNumber}. `}${text}`;
    } else if (item.kind === "PARAGRAPH") {
      paragraphNumber += 1;
      const prefix = settings.paragraph_format === "DECIMAL" ? `${clauseNumber}.${paragraphNumber} `
        : settings.paragraph_format === "WORD" ? `PARÁGRAFO ${paragraphNumber}º — `
          : `§ ${paragraphNumber}º — `;
      text = `${prefix}${text}`;
    } else if (item.kind === "IMAGE") text = `[Imagem: ${text}]`;
    return { kind: item.kind, text, ...(item.asset_path ? { asset_path: item.asset_path } : {}) };
  });
}

function isContractData(value: unknown): value is {
  organization_id: string; organization_name: string; logo_path: string | null; timezone: string;
  contract_number: number | string | null; body: string; template_name: string; items: ContractItem[]; settings: Partial<ContractSettings>;
  values: ContractValues; accepted_at: string | null;
} {
  return Boolean(value && typeof value === "object" && "organization_id" in value && "body" in value);
}

export async function GET(request: Request) {
  const supabase = await getSupabaseServerClient();
  if (!supabase) return new Response("Indisponível", { status: 503 });
  const { data: auth } = await supabase.auth.getUser();
  if (!auth.user) return new Response("Acesso negado", { status: 401 });

  const url = new URL(request.url);
  const templateId = url.searchParams.get("templateId");
  const subscriptionId = url.searchParams.get("subscriptionId");
  if (!templateId && !subscriptionId) return new Response("Contrato não informado", { status: 400 });

  let body = "";
  let organizationId = "";
  let items: ContractItem[] = [];
  let settings: Partial<ContractSettings> = {};
  let values: ContractValues = {};
  let contractNumber: string | null = null;
  let acceptedAt: string | null = null;
  let organizationData: { name: string; logo_path: string | null; timezone: string } | null = null;
  if (templateId) {
    const context = await getAccessContext();
    if (context?.role !== "OWNER" || !context.organizationId) return new Response("Acesso negado", { status: 403 });
    const { data: template, error } = await supabase.from("contract_templates")
      .select("id,organization_id,name,current_version_id").eq("id", templateId).eq("organization_id", context.organizationId).single();
    if (error || !template?.current_version_id) return new Response("Modelo não encontrado", { status: 404 });
    const version = await supabase.from("contract_template_versions").select("id,items,settings")
      .eq("id", template.current_version_id).eq("organization_id", context.organizationId).single();
    if (version.error || !version.data) return new Response("Modelo não encontrado", { status: 404 });
    const versionIds = await supabase.from("contract_template_versions").select("id").eq("template_id", templateId).eq("organization_id", context.organizationId);
    const ids = (versionIds.data ?? []).map((row) => row.id);
    const last = ids.length ? await supabase.from("subscription_contract_documents")
      .select("rendered_text,items,settings,values_snapshot")
      .eq("organization_id", context.organizationId).in("template_version_id", ids)
      .order("created_at", { ascending: false }).limit(1).maybeSingle() : null;
    items = version.data.items as ContractItem[];
    settings = version.data.settings as ContractSettings;
    values = (last?.data?.values_snapshot ?? {}) as ContractValues;
    contractNumber = values.contract_number?.trim() || null;
    body = renderItems(items, values, settings).map((item) => item.text).join("\n\n");
    organizationId = context.organizationId;
  } else {
    const { data, error } = await supabase.rpc("get_subscription_contract_pdf_data", { p_subscription_id: subscriptionId! });
    if (error || !isContractData(data)) return new Response(error?.code === "42501" ? "Acesso negado" : "Contrato não encontrado", { status: error?.code === "42501" ? 403 : 404 });
    body = data.body;
    organizationId = data.organization_id;
    items = data.items ?? [];
    settings = data.settings ?? {};
    values = data.values ?? {};
    contractNumber = data.contract_number == null ? values.contract_number?.trim() || null : String(data.contract_number);
    acceptedAt = data.accepted_at;
    organizationData = { name: data.organization_name, logo_path: data.logo_path, timezone: data.timezone };
  }
  if (!body) return new Response("Contrato não disponível", { status: 404 });

  if (!organizationData) {
    const org = await supabase.from("organizations").select("name,logo_path,timezone").eq("id", organizationId).single();
    if (!org.data) return new Response("Empresa não encontrada", { status: 404 });
    organizationData = org.data;
  }
  const orgData = organizationData;

  const pdf = await PDFDocument.create();
  const storage = supabase.storage;
  const normal = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const pageWidth = 595.28;
  const pageHeight = 841.89;
  const left = 52;
  const right = 52;
  const bottom = 64;
  const contentWidth = pageWidth - left - right;
  let embeddedLogo: PDFImage | null = null;
  if (settings.header !== false && settings.show_logo !== false && orgData.logo_path) {
    try {
      const logo = await storage.from("organization-logos").download(orgData.logo_path);
      if (!logo.error && logo.data) {
        const bytes = new Uint8Array(await logo.data.arrayBuffer());
        const contentType = logo.data.type.toLowerCase();
        if (contentType === "image/png" || orgData.logo_path.toLowerCase().endsWith(".png")) embeddedLogo = await pdf.embedPng(bytes);
        else if (contentType === "image/webp") embeddedLogo = await pdf.embedPng(await sharp(bytes).png().toBuffer());
        else embeddedLogo = await pdf.embedJpg(bytes);
      }
    } catch { embeddedLogo = null; }
  }

  let page: PDFPage = pdf.addPage([pageWidth, pageHeight]);
  let y = pageHeight - 56;
  function drawHeader(target: PDFPage) {
    if (settings.header === false) { y = pageHeight - 55; return; }
    if (embeddedLogo) {
      const scale = Math.min(48 / embeddedLogo.width, 48 / embeddedLogo.height, 1);
      const width = embeddedLogo.width * scale;
      const height = embeddedLogo.height * scale;
      target.drawImage(embeddedLogo, { x: left, y: pageHeight - 74 - height / 2, width, height });
    }
    if (settings.show_name !== false) {
      const textLeft = embeddedLogo ? left + 62 : left;
      const textWidth = pageWidth - right - textLeft;
      const organizationNameWidth = bold.widthOfTextAtSize(orgData.name, 14);
      const subtitle = `Contrato Nº ${contractNumber ?? "—"}`;
      const subtitleWidth = normal.widthOfTextAtSize(subtitle, 9);
      target.drawText(orgData.name, {
        x: textLeft + Math.max(0, (textWidth - organizationNameWidth) / 2),
        y: pageHeight - 64,
        size: 14,
        font: bold,
        color: rgb(.13, .20, .18),
      });
      target.drawText(subtitle, {
        x: textLeft + Math.max(0, (textWidth - subtitleWidth) / 2),
        y: pageHeight - 82,
        size: 9,
        font: normal,
        color: rgb(.40, .45, .42),
      });
    }
    target.drawLine({ start: { x: left, y: pageHeight - 101 }, end: { x: pageWidth - right, y: pageHeight - 101 }, thickness: .8, color: rgb(.76, .78, .75) });
    y = pageHeight - 126;
  }
  drawHeader(page);
  function newPage() {
    page = pdf.addPage([pageWidth, pageHeight]);
    drawHeader(page);
  }
  function drawBlock(text: string, options: { bold?: boolean; size?: number; gap?: number; centered?: boolean } = {}) {
    const font = options.bold ? bold : normal;
    const size = options.size ?? 10.5;
    const lineHeight = size * 1.48;
    for (const line of splitLines(text, font, size, contentWidth)) {
      if (y < bottom + lineHeight) newPage();
      const lineWidth = font.widthOfTextAtSize(line, size);
      const x = options.centered ? left + Math.max(0, (contentWidth - lineWidth) / 2) : left;
      page.drawText(line, { x, y, size, font, color: rgb(.13, .15, .14) });
      y -= lineHeight;
    }
    y -= options.gap ?? 7;
  }
  async function drawContractImage(path: string) {
    try {
      const image = await storage.from("contract-assets").download(path);
      if (image.error || !image.data) return false;
      const bytes = new Uint8Array(await image.data.arrayBuffer());
      const embedded = path.toLowerCase().endsWith(".png") ? await pdf.embedPng(bytes) : await pdf.embedJpg(bytes);
      const scale = Math.min(contentWidth / embedded.width, 230 / embedded.height, 1);
      const width = embedded.width * scale;
      const height = embedded.height * scale;
      if (y - height < bottom) newPage();
      page.drawImage(embedded, { x: left + (contentWidth - width) / 2, y: y - height, width, height });
      y -= height + 10;
      return true;
    } catch { return false; }
  }

  const renderedItems = items.length ? renderItems(items, values, settings) : body.split(/\n\n+/u).map((text) => ({ kind: "TEXT" as const, text }));
  for (const item of renderedItems) {
    if (item.kind === "IMAGE" && item.asset_path && await drawContractImage(item.asset_path)) continue;
    if (item.kind === "TITLE") drawBlock(item.text, { bold: true, size: 15, gap: 5, centered: true });
    else if (item.kind === "NUMBER") drawBlock(item.text, { bold: true, size: 10, gap: 13, centered: true });
    else if (item.kind === "PARTY") drawBlock(item.text, { bold: true, size: 10.3, gap: 5 });
    else if (item.kind === "CLAUSE") drawBlock(item.text, { bold: true, size: 10.3, gap: 6 });
    else if (item.kind === "PARAGRAPH") drawBlock(item.text, { size: 10.3, gap: 5 });
    else if (item.kind === "SIGNATURE") {
      drawBlock(item.text, { size: 10, gap: 5 });
      if (y < bottom + 70) newPage();
      y -= 20;
      page.drawLine({ start: { x: left + 12, y }, end: { x: left + contentWidth - 12, y }, thickness: .7, color: rgb(.42, .44, .42) });
      y -= 16;
    } else drawBlock(item.text, { size: 10.3, gap: 6 });
  }
  if (acceptedAt) drawBlock(`Aceito em ${new Intl.DateTimeFormat("pt-BR", { dateStyle: "long", timeStyle: "short", timeZone: orgData.timezone }).format(new Date(acceptedAt))}.`, { bold: true, size: 9.5, gap: 0 });

  const pages = pdf.getPages();
  pages.forEach((sheet, index) => {
    const footer = settings.footer?.trim();
    if (footer) {
      const footerLine = splitLines(footer, normal, 8, contentWidth)[0]?.slice(0, 130) ?? "";
      sheet.drawText(footerLine, { x: left, y: 34, size: 8, font: normal, color: rgb(.38, .41, .39) });
    }
    sheet.drawText(`${index + 1} / ${pages.length}`, { x: pageWidth - right - 34, y: 34, size: 8, font: normal, color: rgb(.38, .41, .39) });
  });
  const bytes = await pdf.save();
  return new Response(Buffer.from(bytes), { headers: {
    "content-type": "application/pdf", "content-disposition": "inline; filename=contrato.pdf",
    "cache-control": "private, no-store", "x-content-type-options": "nosniff",
  } });
}
