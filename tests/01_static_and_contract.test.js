import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BACKEND_ROOT, getMigrationFiles } from "./helpers/pgTestHarness.js";

const EXPECTED_TABLES = [
  "event_settings",
  "stands",
  "staff_roles",
  "participants",
  "qr_tokens",
  "numeric_codes",
  "stamps",
  "winners",
  "attempts",
  "audit_log",
  "site_visits",
];

const INTERNAL_HELPERS = [
  "is_org",
  "my_stand_id",
  "_require_org",
  "_require_stand",
  "_audit",
  "_gen_ticket_code",
  "_mask_dni",
  "_token_status",
  "_progress",
  "_credit_stamp",
];

const PUBLIC_AND_ROLE_RPCS = [
  "track_site_visit",
  "get_public_status",
  "recover_session",
  "register_participant",
  "get_my_passport",
  "participant_generate_code",
  "redeem_qr",
  "stand_generate_qr",
  "stand_check_token",
  "stand_credit_by_code",
  "stand_get_summary",
  "org_get_dashboard",
  "org_list_stands",
  "org_upsert_stand",
  "org_import_stands",
  "org_set_stand_status",
  "org_list_tokens",
  "org_revoke_token",
  "org_list_winners",
  "org_verify_ticket",
  "org_mark_delivered",
  "org_update_settings",
];

describe("01 — Auditoría estática SQL, Seguridad y Contrato Front ↔ Back", () => {
  const migrations = getMigrationFiles();
  const allSql = migrations.map((m) => m.sql).join("\n\n");
  const rlsSql =
    migrations.find((m) => m.name.includes("security_rls"))?.sql || "";

  it("existen las 5 migraciones oficiales ordenadas y sin archivos seed con datos falsos", () => {
    expect(migrations.map((m) => m.name)).toEqual([
      "20261109000001_schema_base.sql",
      "20261109000002_participant_functions.sql",
      "20261109000003_stand_functions.sql",
      "20261109000004_org_functions.sql",
      "20261109000005_security_rls.sql",
    ]);

    expect(fs.existsSync(path.join(BACKEND_ROOT, "supabase", "seed.sql"))).toBe(
      false,
    );
  });

  it("las 11 tablas tienen ENABLE y FORCE ROW LEVEL SECURITY + revocación a anon/authenticated", () => {
    for (const table of EXPECTED_TABLES) {
      expect(allSql).toMatch(
        new RegExp(`create table if not exists public\\.${table}\\b`, "i"),
      );
      expect(rlsSql).toMatch(
        new RegExp(
          `alter table public\\.${table} enable row level security;`,
          "i",
        ),
      );
      expect(rlsSql).toMatch(
        new RegExp(
          `alter table public\\.${table} force row level security;`,
          "i",
        ),
      );
    }

    expect(rlsSql).toMatch(
      /revoke all on all tables in schema public from anon, authenticated;/i,
    );
    expect(rlsSql).toMatch(
      /revoke all on all sequences in schema public from anon, authenticated;/i,
    );
  });

  it("service_role posee permisos explícitos para la Edge Function (anti-regresión 403)", () => {
    expect(rlsSql).toMatch(/grant usage on schema public to service_role;/i);
    expect(rlsSql).toMatch(
      /grant all on all tables in schema public to service_role;/i,
    );
    expect(rlsSql).toMatch(
      /grant all on all sequences in schema public to service_role;/i,
    );
    expect(rlsSql).toMatch(
      /grant execute on all functions in schema public to service_role;/i,
    );
  });

  it("toda función SECURITY DEFINER declara set search_path explícito (anti search_path hijacking)", () => {
    const fnBlocks = allSql.match(
      /create or replace function\s+public\.[a-z0-9_]+\([\s\S]*?\)\s+returns[\s\S]*?as\s+\$\$/gi,
    );
    expect(fnBlocks?.length).toBe(
      INTERNAL_HELPERS.length + PUBLIC_AND_ROLE_RPCS.length,
    );

    for (const header of fnBlocks) {
      if (/security definer/i.test(header)) {
        expect(header, `Falta set search_path en:\n${header}`).toMatch(
          /set search_path\s*=\s*public(\s*,\s*extensions)?/i,
        );
      }
    }
  });

  it("los 10 helpers internos están revocados y los 22 RPCs tienen GRANT EXECUTE explícito", () => {
    for (const helper of INTERNAL_HELPERS) {
      expect(rlsSql).toMatch(
        new RegExp(
          `revoke execute on function public\\.${helper}\\([^)]*\\) from anon, authenticated;`,
          "i",
        ),
      );
    }

    for (const rpc of PUBLIC_AND_ROLE_RPCS) {
      expect(allSql).toMatch(
        new RegExp(`create or replace function public\\.${rpc}\\(`, "i"),
      );
      expect(rlsSql).toMatch(
        new RegExp(`grant execute on function public\\.${rpc}\\b`, "i"),
      );
    }
  });

  it("stands.access_password nunca se expone en RPCs públicas, de participante ni de stand", () => {
    const participantSql =
      migrations.find((m) => m.name.includes("participant_functions"))?.sql ||
      "";
    const standSql =
      migrations.find((m) => m.name.includes("stand_functions"))?.sql || "";

    expect(participantSql).not.toMatch(/access_password/i);
    expect(standSql).not.toMatch(/access_password/i);
    expect(rlsSql).toMatch(/create policy "stands_read_org_only"/i);
  });

  it("contrato Front ↔ Back: cada RPC invocado desde Frontend/src/services existe en SQL con GRANT", () => {
    const frontendServicesDir = path.resolve(
      BACKEND_ROOT,
      "..",
      "Frontend",
      "src",
      "services",
    );
    if (!fs.existsSync(frontendServicesDir)) return;

    const serviceFiles = fs
      .readdirSync(frontendServicesDir)
      .filter((f) => f.endsWith(".js"));

    const calledRpcs = new Set();
    for (const file of serviceFiles) {
      const content = fs.readFileSync(
        path.join(frontendServicesDir, file),
        "utf8",
      );
      for (const match of content.matchAll(
        /(?:\.rpc|callStaffRpc)\(\s*["']([a-z0-9_]+)["']/g,
      )) {
        calledRpcs.add(match[1]);
      }
    }

    expect(calledRpcs.size).toBeGreaterThanOrEqual(20);
    for (const rpcName of calledRpcs) {
      expect(
        PUBLIC_AND_ROLE_RPCS,
        `El Frontend invoca la RPC '${rpcName}' pero no está declarada en la lista oficial`,
      ).toContain(rpcName);
      expect(
        rlsSql,
        `Falta GRANT EXECUTE para la RPC '${rpcName}' llamada desde el Frontend`,
      ).toMatch(
        new RegExp(`grant execute on function public\\.${rpcName}\\b`, "i"),
      );
    }
  });

  it("config.toml habilita sesiones anónimas y no hay secretos reales ni service_role hardcodeados", () => {
    const configToml = fs.readFileSync(
      path.join(BACKEND_ROOT, "supabase", "config.toml"),
      "utf8",
    );
    expect(configToml).toMatch(/enable_anonymous_sign_ins\s*=\s*true/);

    const edgeFn = fs.readFileSync(
      path.join(
        BACKEND_ROOT,
        "supabase",
        "functions",
        "admin-create-stand-users",
        "index.ts",
      ),
      "utf8",
    );
    const trackedSources = allSql + "\n" + edgeFn + "\n" + configToml;
    expect(trackedSources).not.toMatch(/sb_secret_[A-Za-z0-9_-]{10,}/);
    expect(trackedSources).not.toMatch(
      /eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9\./,
    );

    const gitignore = fs.readFileSync(
      path.join(BACKEND_ROOT, ".gitignore"),
      "utf8",
    );
    expect(gitignore).toMatch(/^\.env$/m);
    expect(gitignore).toMatch(/^node_modules\/$/m);
  });
});
