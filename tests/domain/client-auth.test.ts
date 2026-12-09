import { describe, expect, it } from "vitest";
import { clientAuthDestination, clientOAuthCompletionDestination, clientSignupSchema } from "@/lib/client-auth";

describe("clientAuthDestination", () => {
  it.each([
    ["/cliente", "/cliente/reservas?barbearia=barbearia-real"],
    ["/cliente/agendar", "/cliente/agendar?barbearia=barbearia-real"],
    ["/cliente/reservas", "/cliente/reservas?barbearia=barbearia-real"],
    ["/cliente/perfil", "/cliente/perfil?barbearia=barbearia-real"],
  ])("keeps allowed client path %s with normalized tenant context", (next, expected) => {
    expect(clientAuthDestination({ next, slug: " Barbearia-Real " })).toBe(expected);
  });

  it.each([
    ["https://evil.example", "/cliente/reservas?barbearia=barbearia-real"],
    ["//evil.example", "/cliente/reservas?barbearia=barbearia-real"],
    ["/cliente\\evil", "/cliente/reservas?barbearia=barbearia-real"],
    ["/cliente%5Cevil", "/cliente/reservas?barbearia=barbearia-real"],
    ["/cliente/%2e%2e/gestor", "/cliente/reservas?barbearia=barbearia-real"],
    ["/cliente?barbearia=other", "/cliente/reservas?barbearia=barbearia-real"],
    ["/cliente?barbearia=barbearia-real&barbearia=other", "/cliente/reservas?barbearia=barbearia-real"],
    ["/cliente#unsafe", "/cliente/reservas?barbearia=barbearia-real"],
    ["/cliente/redefinir-senha", "/cliente/reservas?barbearia=barbearia-real"],
    ["/gestor", "/cliente/reservas?barbearia=barbearia-real"],
  ])("rejects unsafe or non-allowlisted next %s", (next, expected) => {
    expect(clientAuthDestination({ next, slug: "barbearia-real" })).toBe(expected);
  });

  it("opens Reservations when client login has an establishment but no explicit destination", () => {
    expect(clientAuthDestination({ slug: "barbearia-real" })).toBe(
      "/cliente/reservas?barbearia=barbearia-real",
    );
  });

  it("opens Home when client login has no establishment", () => {
    expect(clientAuthDestination({})).toBe("/cliente/inicio");
  });

  it("preserves a valid public booking link through client authentication", () => {
    expect(clientAuthDestination({
      booking: "00000000-0000-4000-8000-000000000001",
    })).toBe("/cliente?booking=00000000-0000-4000-8000-000000000001");
  });

  it("preserves both supplied identifiers for server-side conflict validation", () => {
    expect(clientAuthDestination({
      next: "/cliente",
      slug: "estudiogras",
      booking: "4039018f-5f6c-4359-ac66-ab17a04ba161",
    })).toBe("/cliente?barbearia=estudiogras&booking=4039018f-5f6c-4359-ac66-ab17a04ba161");
  });

  it("preserves a public booking link through Google completion", () => {
    expect(clientOAuthCompletionDestination({
      booking: "00000000-0000-4000-8000-000000000001",
    })).toBe("/cliente/entrar?oauth=complete&next=%2Fcliente%3Fbooking%3D00000000-0000-4000-8000-000000000001");
  });

  it("drops invalid tenant context", () => {
    expect(clientAuthDestination({ next: "/cliente/agendar", slug: "barbearia/evil" })).toBe(
      "/cliente/agendar",
    );
  });

  it("preserves only validated walk-in booking context after authentication", () => {
    expect(clientAuthDestination({
      next: "/cliente/agendar?barbeiro=00000000-0000-4000-8000-000000000002&horario=2026-08-11T13%3A15%3A00.000Z&admin=true",
      slug: "barbearia-real",
    })).toBe(
      "/cliente/agendar?barbearia=barbearia-real&barbeiro=00000000-0000-4000-8000-000000000002&horario=2026-08-11T13%3A15%3A00.000Z",
    );
  });

  it("preserves subscription session context through client authentication", () => {
    expect(clientAuthDestination({
      next: "/cliente/agendar?subscriptionSession=00000000-0000-4000-8000-000000000003&subscriptionBundleSession=00000000-0000-4000-8000-000000000004&barbeiro=00000000-0000-4000-8000-000000000002&horario=2026-08-11T13%3A15%3A00.000Z",
      slug: "barbearia-real",
    })).toBe(
      "/cliente/agendar?barbearia=barbearia-real&barbeiro=00000000-0000-4000-8000-000000000002&horario=2026-08-11T13%3A15%3A00.000Z&subscriptionSession=00000000-0000-4000-8000-000000000003&subscriptionBundleSession=00000000-0000-4000-8000-000000000004",
    );
  });

  it("routes Google first access through required client completion", () => {
    expect(clientOAuthCompletionDestination({
      next: "/cliente/reservas",
      slug: " Barbearia-Real ",
    })).toBe(
      "/cliente/entrar?oauth=complete&next=%2Fcliente%2Freservas&barbearia=barbearia-real",
    );
  });

  it("preserves validated booking context through Google completion", () => {
    expect(clientOAuthCompletionDestination({
      next: "/cliente/agendar?barbeiro=00000000-0000-4000-8000-000000000002&horario=2026-08-11T13%3A15%3A00.000Z&admin=true",
      slug: "barbearia-real",
    })).toBe(
      "/cliente/entrar?oauth=complete&next=%2Fcliente%2Fagendar%3Fbarbeiro%3D00000000-0000-4000-8000-000000000002%26horario%3D2026-08-11T13%253A15%253A00.000Z&barbearia=barbearia-real",
    );
  });
});

describe("clientSignupSchema", () => {
  it("normalizes valid client signup fields", () => {
    const result = clientSignupSchema.safeParse({
      fullName: "  Ana Souza  ",
      phoneE164: "+5511999999999",
      email: " ANA@EXAMPLE.COM ",
      password: "Senha#123",
      birthDate: "1990-02-10",
      acceptedTerms: true,
    });

    expect(result).toMatchObject({
      success: true,
      data: {
        fullName: "Ana Souza",
        phoneE164: "+5511999999999",
        email: "ana@example.com",
        birthDate: "1990-02-10",
        acceptedTerms: true,
      },
    });
  });

  it.each([
    ["fullName", " A "],
    ["fullName", "A".repeat(161)],
    ["phoneE164", "5511999999999"],
    ["phoneE164", "+5512345"],
    ["email", "ana-at-example.com"],
    ["password", "Senha123"],
    ["birthDate", "1990-02-30"],
    ["acceptedTerms", false],
  ])("rejects invalid signup %s", (field, value) => {
    const result = clientSignupSchema.safeParse({
      fullName: "Ana Souza",
      phoneE164: "+5511999999999",
      email: "ana@example.com",
      password: "Senha#123",
      birthDate: "1990-02-10",
      acceptedTerms: true,
      [field]: value,
    });

    expect(result.success).toBe(false);
  });
});
