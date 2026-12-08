import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  resolve(process.cwd(), "supabase/migrations/20261208221650_client_booking_available_dates.sql"),
  "utf8",
);

describe("disponibilidade de dias no agendamento do cliente", () => {
  it("reutiliza as RPCs que já filtram escala, serviço e reservas", () => {
    expect(migration).toMatch(/public\.get_available_slots\(/iu);
    expect(migration).toMatch(/public\.get_available_slots_for_date\(/iu);
    expect(migration).toMatch(/public\.get_customer_subscription_bundle_slots\(/iu);
    expect(migration).toMatch(/get_available_slots_before_service_scope_queue[\s\S]*?barber_schedule_allows_services/iu);
    expect(migration).toMatch(/cardinality\(p_local_dates\)\s*>\s*16/iu);
  });

  it("valida a titularidade antes de consultar sessões de planos", () => {
    expect(migration).toMatch(/auth\.uid\(\)\s+is\s+null[\s\S]*?public\.is_organization_customer\(/iu);
    expect(migration).toMatch(/set search_path\s*=\s*''/iu);
    expect(migration).toMatch(/grant execute[\s\S]*?to anon, authenticated/iu);
  });
});
