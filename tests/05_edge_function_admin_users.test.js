import crypto from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb } from "./helpers/pgTestHarness.js";
import { __setMockCreateClient } from "./helpers/supabaseJsStub.js";

/**
 * Construye un cliente admin compatible con @supabase/supabase-js que opera
 * DIRECTAMENTE contra PostgreSQL real (PGlite como service_role) para tablas
 * + almacén en memoria para supabase.auth.admin (sincronizado con auth.users).
 */
function createPgliteBackedAdminClient(env, authStore) {
  function from(table) {
    return {
      select() {
        const filters = [];
        let orderCol = null;
        let orderAsc = true;
        let limitVal = null;

        const builder = {
          eq(col, val) {
            filters.push({ op: "eq", col, val });
            return builder;
          },
          in(col, vals) {
            filters.push({ op: "in", col, val: vals });
            return builder;
          },
          order(col, opts = {}) {
            orderCol = col;
            orderAsc = opts.ascending !== false;
            return builder;
          },
          limit(n) {
            limitVal = n;
            return builder;
          },
          async maybeSingle() {
            const { data, error } = await execSelect();
            return { data: data?.[0] ?? null, error };
          },
          then(resolve, reject) {
            return execSelect().then(resolve, reject);
          },
        };

        async function execSelect() {
          try {
            const params = [];
            const whereClauses = filters.map((f) => {
              if (f.op === "eq") {
                params.push(f.val);
                return `${f.col} = $${params.length}`;
              }
              params.push(f.val);
              return `${f.col} = any($${params.length})`;
            });
            let sql = `select * from public.${table}`;
            if (whereClauses.length)
              sql += ` where ${whereClauses.join(" and ")}`;
            if (orderCol)
              sql += ` order by ${orderCol} ${orderAsc ? "asc" : "desc"}`;
            if (limitVal) sql += ` limit ${Number(limitVal)}`;

            const rows = await env.asRole("service_role", null, async (tx) => {
              const res = await tx.query(sql, params);
              return res.rows;
            });
            return { data: rows, error: null };
          } catch (err) {
            return { data: null, error: { message: err.message } };
          }
        }

        return builder;
      },

      update(values) {
        return {
          async eq(col, val) {
            try {
              const keys = Object.keys(values);
              const params = keys.map((k) => values[k]);
              params.push(val);
              const sets = keys
                .map((k, idx) => `${k} = $${idx + 1}`)
                .join(", ");
              await env.asRole("service_role", null, async (tx) => {
                await tx.query(
                  `update public.${table} set ${sets} where ${col} = $${params.length}`,
                  params,
                );
              });
              return { data: null, error: null };
            } catch (err) {
              return { data: null, error: { message: err.message } };
            }
          },
        };
      },

      async upsert(row) {
        try {
          if (table === "staff_roles") {
            await env.asRole("service_role", null, async (tx) => {
              await tx.query(
                `insert into public.staff_roles (user_id, role, stand_id)
                 values ($1, $2, $3)
                 on conflict (user_id) do update set role = excluded.role, stand_id = excluded.stand_id`,
                [row.user_id, row.role, row.stand_id],
              );
            });
          }
          return { data: row, error: null };
        } catch (err) {
          return { data: null, error: { message: err.message } };
        }
      },

      async insert(row) {
        try {
          const keys = Object.keys(row);
          const params = keys.map((k) =>
            k === "detail" && row[k] != null ? JSON.stringify(row[k]) : row[k],
          );
          const placeholders = keys.map((k, i) =>
            k === "detail" ? `$${i + 1}::jsonb` : `$${i + 1}`,
          );
          await env.asRole("service_role", null, async (tx) => {
            await tx.query(
              `insert into public.${table} (${keys.join(", ")}) values (${placeholders.join(", ")})`,
              params,
            );
          });
          return { data: row, error: null };
        } catch (err) {
          return { data: null, error: { message: err.message } };
        }
      },
    };
  }

  return {
    from,
    auth: {
      async getUser(token) {
        const userId = authStore.tokens.get(token);
        if (!userId)
          return { data: { user: null }, error: { message: "Invalid JWT" } };
        const user = authStore.users.get(userId);
        return { data: { user }, error: null };
      },
      admin: {
        async listUsers() {
          return {
            data: { users: Array.from(authStore.users.values()) },
            error: null,
          };
        },
        async createUser({ email, password, user_metadata }) {
          const id = crypto.randomUUID();
          await env.createAuthUser({ id, email });
          const user = {
            id,
            email,
            password,
            ban_duration: "none",
            user_metadata,
          };
          authStore.users.set(id, user);
          return { data: { user }, error: null };
        },
        async updateUserById(id, patch) {
          const existing = authStore.users.get(id);
          if (!existing)
            return { data: null, error: { message: "User not found" } };
          const updated = { ...existing, ...patch };
          authStore.users.set(id, updated);
          return { data: { user: updated }, error: null };
        },
      },
    },
  };
}

describe("05 — Edge Function real: admin-create-stand-users (conectada a PGlite service_role)", () => {
  let env;
  let handler;
  let orgUser;
  let standUser;
  let participantUser;
  let stand1;
  let stand2;
  let stand3Disabled;
  let envVars;
  let authStore;

  beforeAll(async () => {
    env = await createTestDb();

    // Sembrar org + 2 stands activos + 1 stand deshabilitado (sin usuarios auth de stand aún)
    orgUser = await env.createAuthUser({ email: "org@tokyostreet.com.ar" });
    await env.assignRole(orgUser.id, "org", null);

    participantUser = await env.createAuthUser({ isAnonymous: true });

    const { rows: insertedStands } = await env.db.query(`
      insert into public.stands (number, name, category, status) values
        (1, 'Kitsune Store', 'Manga', 'active'),
        (2, 'Ramen House', 'Gastronomía', 'active'),
        (3, 'Stand Inactivo', 'Indumentaria', 'disabled')
      returning id, number, name, category, status
    `);
    [stand1, stand2, stand3Disabled] = insertedStands;

    // Un usuario con rol stand en un stand #99 para probar bloqueo 403
    const { rows: s99 } = await env.db.query(
      `insert into public.stands (number, name, category, status) values (99, 'Otro Stand', 'TCG', 'disabled') returning id`,
    );
    standUser = await env.createAuthUser({
      email: "stand99@tokyostreet.com.ar",
    });
    await env.assignRole(standUser.id, "stand", s99[0].id);

    authStore = {
      users: new Map([
        [orgUser.id, { id: orgUser.id, email: orgUser.email }],
        [standUser.id, { id: standUser.id, email: standUser.email }],
        [participantUser.id, { id: participantUser.id, email: null }],
      ]),
      tokens: new Map([
        ["jwt-org-valid", orgUser.id],
        ["jwt-stand-valid", standUser.id],
        ["jwt-anon-participant", participantUser.id],
      ]),
    };

    envVars = {
      SUPABASE_URL: "https://eppbynkygdbjqtrvnxyh.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
    };

    // Inyectar runtime mínimo Deno y cargar el index.ts REAL de producción
    globalThis.Deno = {
      env: {
        get: (key) => envVars[key],
      },
      serve: (fn) => {
        handler = fn;
      },
    };

    __setMockCreateClient(() => createPgliteBackedAdminClient(env, authStore));
    await import("../supabase/functions/admin-create-stand-users/index.ts");
    expect(typeof handler).toBe("function");
  });

  beforeEach(() => {
    envVars.SUPABASE_URL = "https://eppbynkygdbjqtrvnxyh.supabase.co";
    envVars.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";
  });

  afterAll(async () => {
    delete globalThis.Deno;
    await env?.close();
  });

  function callEdge({ method = "POST", token = null, body = {} } = {}) {
    const headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    return handler(
      new Request(
        "https://eppbynkygdbjqtrvnxyh.supabase.co/functions/v1/admin-create-stand-users",
        {
          method,
          headers,
          body: method === "OPTIONS" ? undefined : JSON.stringify(body),
        },
      ),
    );
  }

  it("responde 200 con cabeceras CORS en preflight OPTIONS", async () => {
    const res = await callEdge({ method: "OPTIONS" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("devuelve 500 si faltan variables de entorno, 401 sin JWT o JWT inválido, y 403 a no-org", async () => {
    envVars.SUPABASE_SERVICE_ROLE_KEY = "";
    const noEnv = await callEdge({ token: "jwt-org-valid" });
    expect(noEnv.status).toBe(500);
    expect((await noEnv.json()).error).toBe("missing_env_vars");
    envVars.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";

    const noToken = await callEdge();
    expect(noToken.status).toBe(401);
    expect((await noToken.json()).error).toBe("unauthorized");

    const badToken = await callEdge({ token: "jwt-trucho" });
    expect(badToken.status).toBe(401);
    expect((await badToken.json()).error).toBe("invalid_token");

    const standForbidden = await callEdge({ token: "jwt-stand-valid" });
    expect(standForbidden.status).toBe(403);
    expect((await standForbidden.json()).error).toBe("forbidden_org_only");

    const partForbidden = await callEdge({ token: "jwt-anon-participant" });
    expect(partForbidden.status).toBe(403);
    expect((await partForbidden.json()).error).toBe("forbidden_org_only");
  });

  it("provision_batch crea accesos solo para stands activos, guarda access_password en PostgreSQL y registra audit_log", async () => {
    const res = await callEdge({
      token: "jwt-org-valid",
      body: { action: "provision_batch", only_active: true },
    });
    expect(res.status).toBe(200);
    const json = await res.json();

    expect(json.ok).toBe(true);
    expect(json.count).toBe(2); // Stand #1 y #2 (ignora #3 y #99 disabled)
    expect(json.credentials.map((c) => c.stand_number)).toEqual([1, 2]);
    expect(json.credentials[0].email).toBe("stand01@tokyostreet.com.ar");
    expect(json.credentials[0].password).toMatch(/^TS3-[A-Z0-9]{8}$/);
    expect(json.credentials[0].status).toBe("created");

    // Verificar persistencia REAL en stands.access_password y staff_roles en PostgreSQL
    const dbStands = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_list_stands",
    );
    const dbS1 = dbStands.stands.find((s) => s.id === stand1.id);
    const dbS2 = dbStands.stands.find((s) => s.id === stand2.id);
    const dbS3 = dbStands.stands.find((s) => s.id === stand3Disabled.id);
    expect(dbS1.access_password).toBe(json.credentials[0].password);
    expect(dbS2.access_password).toBe(json.credentials[1].password);
    expect(dbS3.access_password).toBeNull();

    // Verificar entrada real en audit_log
    const audit = await env.db.query(
      `select action, detail from public.audit_log where action = 'stand_users_provisioned' order by id desc limit 1`,
    );
    expect(audit.rows[0].detail.count).toBe(2);
  });

  it("provision_batch con stand_numbers + custom_password actualiza un stand existente y sincroniza stands.access_password", async () => {
    const res = await callEdge({
      token: "jwt-org-valid",
      body: {
        action: "provision_batch",
        stand_numbers: [1],
        custom_password: "MI-CLAVE-2026",
        only_active: false,
      },
    });
    expect(res.status).toBe(200);
    const json = await res.json();

    expect(json.ok).toBe(true);
    expect(json.count).toBe(1);
    expect(json.credentials[0].status).toBe("updated");
    expect(json.credentials[0].password).toBe("MI-CLAVE-2026");

    const dbStands = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_list_stands",
    );
    expect(
      dbStands.stands.find((s) => s.id === stand1.id).access_password,
    ).toBe("MI-CLAVE-2026");
  });

  it("revoke_access banea al usuario, limpia access_password en PostgreSQL, registra auditoría y devuelve 404 si no existe", async () => {
    const notFound = await callEdge({
      token: "jwt-org-valid",
      body: { action: "revoke_access", stand_id: stand3Disabled.id },
    });
    expect(notFound.status).toBe(404);
    expect((await notFound.json()).error).toBe("stand_user_not_found");

    const revoked = await callEdge({
      token: "jwt-org-valid",
      body: { action: "revoke_access", stand_id: stand1.id },
    });
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toEqual({
      ok: true,
      stand_id: stand1.id,
      revoked: true,
    });

    // Verificar en PostgreSQL real que access_password quedó en NULL y quedó en audit_log
    const dbStands = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_list_stands",
    );
    expect(
      dbStands.stands.find((s) => s.id === stand1.id).access_password,
    ).toBeNull();

    const audit = await env.db.query(
      `select action, entity_id from public.audit_log where action = 'stand_user_revoked' order by id desc limit 1`,
    );
    expect(audit.rows[0].entity_id).toBe(String(stand1.id));

    // Re-aprovisionar Stand #1 tras haber sido revocado: lo desbanea y restaura clave
    const reprov = await callEdge({
      token: "jwt-org-valid",
      body: {
        action: "provision_batch",
        stand_numbers: [1],
        custom_password: "TS3-RESTORED1",
        only_active: false,
      },
    });
    expect(reprov.status).toBe(200);
    const reprovJson = await reprov.json();
    expect(reprovJson.credentials[0].status).toBe("updated");
    const stand1Auth = Array.from(authStore.users.values()).find(
      (u) => u.email === "stand01@tokyostreet.com.ar",
    );
    expect(stand1Auth.ban_duration).toBe("none");
    expect(stand1Auth.password).toBe("TS3-RESTORED1");
  });
});
