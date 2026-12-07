export function normalizeExternalLink(value: unknown): string | null {
  const input = typeof value === "string" ? value.trim() : "";
  if (!input) return null;
  if (input.length > 2048) throw new Error("O link externo deve ter no máximo 2.048 caracteres.");

  try {
    const url = new URL(input);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
      throw new Error("Use um link externo HTTP ou HTTPS válido.");
    }
    return url.toString();
  } catch {
    throw new Error("Informe um link externo válido começando com https:// ou http://.");
  }
}

export function safeExternalLink(value: string | null | undefined): string | null {
  try {
    return normalizeExternalLink(value);
  } catch {
    return null;
  }
}
