import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const migration = readFileSync("supabase/migrations/20261207220000_contract_templates.sql", "utf8");
let db: PGlite;

function functionSql(name: string) {
  const start = migration.indexOf(`create function public.${name}`);
  if (start < 0) throw new Error(`${name} not found`);
  const end = migration.indexOf("end $$;", start);
  if (end < 0) throw new Error(`${name} not closed`);
  return migration.slice(start, end + "end $$;".length);
}

beforeEach(async () => {
  db = new PGlite();
  await db.exec(functionSql("contract_missing_variables"));
  await db.exec(functionSql("contract_render_items"));
});
afterEach(async () => { await db.close(); });

describe("contract rendering", () => {
  it("marks missing client data while preserving supplied values", async () => {
    const result = await db.query<{ missing: string[]; body: string }>(`
      select public.contract_missing_variables(
        '[{"kind":"PARTY","text":"{{customer_name}} · {{customer_cpf}}"},
          {"kind":"TEXT","text":"E-mail: {{customer_email}}"}]'::jsonb,
        '{"customer_name":"Ana","customer_email":"ana@example.com"}'::jsonb) missing,
      public.contract_render_items(
        '[{"kind":"PARTY","text":"{{customer_name}} · {{customer_cpf}}"}]'::jsonb,
        '{"customer_name":"Ana"}'::jsonb,'{}'::jsonb) body`);
    expect(result.rows[0].missing).toEqual(["customer_cpf"]);
    expect(result.rows[0].body).toContain("Ana");
    expect(result.rows[0].body).toContain("[INFORMAR customer_cpf]");
  });

  it("numbers clauses and restarts paragraph numbering", async () => {
    const result = await db.query<{ body: string }>(`
      select public.contract_render_items(
        '[{"kind":"CLAUSE","text":"Objeto"},{"kind":"PARAGRAPH","text":"A"},
          {"kind":"CLAUSE","text":"Pagamento"},{"kind":"PARAGRAPH","text":"B"}]'::jsonb,
        '{}'::jsonb,'{"clause_format":"NUMBER","paragraph_format":"DECIMAL"}'::jsonb) body`);
    expect(result.rows[0].body).toBe("1. Objeto\n\n1.1 A\n\n2. Pagamento\n\n2.1 B");
  });
});
