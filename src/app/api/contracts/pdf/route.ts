import { PDFDocument, StandardFonts, rgb, type PDFFont } from "pdf-lib";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import { getAccessContext } from "@/lib/auth/context";
import type { ContractItem, ContractSettings } from "@/lib/contract-model";

export const runtime = "nodejs";

function printable(text: string) {
  return text.replaceAll("\u2011", "-").replaceAll("\u2013", "-").replaceAll("\u2014", "-").replaceAll("\u2022", "-").replaceAll("\u00a0", " ");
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
  let acceptedAt: string | null = null;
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
    const last = ids.length ? await supabase.from("subscription_contract_documents").select("rendered_text,items,settings,subscription_id")
      .eq("organization_id", context.organizationId).in("template_version_id", ids).order("created_at", { ascending: false }).limit(1).maybeSingle() : null;
    body = last?.data?.rendered_text ?? (version.data.items as ContractItem[]).map((item) => item.text).join("\n\n");
    items = (last?.data?.items ?? version.data.items) as ContractItem[];
    settings = (last?.data?.settings ?? version.data.settings) as ContractSettings;
    organizationId = context.organizationId;
  } else {
    const { data: subscription, error } = await supabase.from("customer_subscriptions")
      .select("id,organization_id,contract_body_snapshot,contract_accepted_at").eq("id", subscriptionId!).single();
    if (error || !subscription) return new Response("Contrato não encontrado", { status: 404 });
    const doc = await supabase.from("subscription_contract_documents").select("rendered_text,items,settings")
      .eq("subscription_id", subscription.id).eq("organization_id", subscription.organization_id).maybeSingle();
    body = doc.data?.rendered_text ?? subscription.contract_body_snapshot ?? "";
    items = (doc.data?.items ?? []) as ContractItem[];
    settings = (doc.data?.settings ?? {}) as ContractSettings;
    organizationId = subscription.organization_id;
    acceptedAt = subscription.contract_accepted_at;
  }
  if (!body) return new Response("Contrato não disponível", { status: 404 });
  const org = await supabase.from("organizations").select("name,logo_path,timezone").eq("id", organizationId).single();
  if (!org.data) return new Response("Empresa não encontrada", { status: 404 });
  const pdf = await PDFDocument.create();
  const storage = supabase.storage;
  const normal = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const pageWidth = 595.28; const pageHeight = 841.89;
  const left = 50; const right = 50; const bottom = 57;
  let page = pdf.addPage([pageWidth, pageHeight]);
  let y = pageHeight - 55;
  function newPage() { page = pdf.addPage([pageWidth, pageHeight]); y = pageHeight - 55; }
  function draw(text: string, isBold = false, size = 10.5, gap = 12) {
    const font = isBold ? bold : normal;
    for (const line of splitLines(text, font, size, pageWidth - left - right)) {
      if (y < bottom + 18) newPage();
      page.drawText(line, { x: left, y, size, font, color: rgb(.14,.16,.15) });
      y -= gap;
    }
    y -= 8;
  }
  async function embedImage(path: string, bucket: string, maxWidth: number, maxHeight: number) {
    const image = await storage.from(bucket).download(path);
    if (image.error || !image.data) return false;
    const bytes = new Uint8Array(await image.data.arrayBuffer());
    const embedded = path.toLowerCase().endsWith(".png") ? await pdf.embedPng(bytes) : path.toLowerCase().match(/\.jpe?g$/u) ? await pdf.embedJpg(bytes) : null;
    if (!embedded) return false;
    const scale = Math.min(maxWidth / embedded.width, maxHeight / embedded.height, 1);
    const width = embedded.width * scale; const height = embedded.height * scale;
    if (y - height < bottom) newPage();
    page.drawImage(embedded, { x: left, y: y - height, width, height });
    y -= height + 10;
    return true;
  }
  if (settings.header !== false) {
    if (settings.show_logo !== false && org.data.logo_path) {
      try { await embedImage(org.data.logo_path, "organization-logos", 75, 50); } catch { /* Text header remains. */ }
    }
    if (settings.show_name !== false) draw(org.data.name, true, 14, 18);
    page.drawLine({ start: { x: left, y }, end: { x: pageWidth - right, y }, thickness: .5, color: rgb(.55,.55,.55) });
    y -= 20;
  }
  const paragraphs = body.split(/\n\n+/u);
  for (let i = 0; i < paragraphs.length; i++) {
    const item = items[i];
    if (item?.kind === "IMAGE" && item.asset_path) {
      try { if (await embedImage(item.asset_path, "contract-assets", pageWidth - left - right, 300)) continue; } catch { /* Show text label. */ }
    }
    draw(paragraphs[i], item?.kind === "TITLE" || item?.kind === "PARTY" || item?.kind === "NUMBER", item?.kind === "TITLE" ? 12 : 10.5);
  }
  if (acceptedAt) draw(`Aceito em ${new Intl.DateTimeFormat("pt-BR", { dateStyle: "long", timeStyle: "short", timeZone: org.data.timezone }).format(new Date(acceptedAt))}.`, true);
  const pages = pdf.getPages();
  pages.forEach((sheet, index) => {
    const footer = settings.footer?.trim();
    if (footer) sheet.drawText(splitLines(footer, normal, 8, pageWidth - left - right)[0]?.slice(0, 120) ?? "", { x: left, y: 35, size: 8, font: normal });
    sheet.drawText(`${index + 1}/${pages.length}`, { x: pageWidth - right - 25, y: 35, size: 8, font: normal });
  });
  const bytes = await pdf.save();
  return new Response(Buffer.from(bytes), { headers: {
    "content-type": "application/pdf", "content-disposition": "inline; filename=contrato.pdf",
    "cache-control": "private, no-store", "x-content-type-options": "nosniff",
  } });
}
