import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BACKEND_ROOT = path.resolve(__dirname, "..", "..");
export const MIGRATIONS_DIR = path.join(BACKEND_ROOT, "supabase", "migrations");

export function getMigrationFiles() {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => ({
      name,
      fullPath: path.join(MIGRATIONS_DIR, name),
      sql: fs.readFileSync(path.join(MIGRATIONS_DIR, name), "utf8"),
    }));
}

const SUPABASE_RUNTIME_BOOTSTRAP = `
  create schema if not exists extensions;
  create schema if not exists auth;

  do $$ begin
    create role anon nologin noinherit nobypassrls;
  exception when duplicate_object then null; end $$;

  do $$ begin
    create role authenticated nologin noinherit nobypassrls;
  exception when duplicate_object then null; end $$;

  do $$ begin
    create role service_role nologin noinherit bypassrls;
  exception when duplicate_object then null; end $$;

  create table if not exists auth.users (
    id uuid primary key,
    email text,
    is_anonymous boolean not null default false,
    created_at timestamptz not null default now()
  );

  create or replace function auth.uid() returns uuid
  language sql stable as $$
    select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
  $$;

  grant usage on schema public to anon, authenticated, service_role;
  grant usage on schema extensions to anon, authenticated, service_role;
  grant usage on schema auth to anon, authenticated, service_role;
  grant execute on function auth.uid() to anon, authenticated, service_role;
`;

/**
 * Crea una instancia PostgreSQL real en memoria (PGlite + pgcrypto)
 * y ejecuta verbatim todas las migraciones oficiales de Supabase.
 */
export async function createTestDb() {
  const db = new PGlite({
    extensions: { pgcrypto },
  });
  await db.waitReady;

  await db.exec(SUPABASE_RUNTIME_BOOTSTRAP);

  const migrations = getMigrationFiles();
  for (const mig of migrations) {
    await db.exec(mig.sql);
  }

  // Asegurar que `extensions` funciones (digest, gen_random_bytes) sean accesibles
  await db.exec(
    `grant execute on all functions in schema extensions to anon, authenticated, service_role;`,
  );

  async function createAuthUser({
    email = null,
    isAnonymous = false,
    id = crypto.randomUUID(),
  } = {}) {
    await db.query(
      `insert into auth.users (id, email, is_anonymous) values ($1, $2, $3)`,
      [id, email, isAnonymous],
    );
    return { id, email, isAnonymous };
  }

  async function assignRole(userId, role, standId = null) {
    await db.query(
      `insert into public.staff_roles (user_id, role, stand_id) values ($1, $2, $3)
        on conflict (user_id) do update set role = excluded.role, stand_id = excluded.stand_id`,
      [userId, role, standId],
    );
  }

  /**
   * Ejecuta un bloque dentro de una transacción con SET LOCAL ROLE y auth.uid()
   * replicando exactamente el comportamiento de PostgREST en Supabase.
   */
  async function asRole(role, userId, callback) {
    const validRoles = new Set(["anon", "authenticated", "service_role"]);
    if (!validRoles.has(role)) {
      throw new Error(`Rol inválido para test: ${role}`);
    }
    return db.transaction(async (tx) => {
      await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [
        userId ? String(userId) : "",
      ]);
      await tx.exec(`set local role ${role}`);
      return callback(tx);
    });
  }

  /**
   * Invoca un RPC de public.<fnName> como un rol + userId específicos.
   */
  async function rpc(role, userId, fnName, argsSql = "", params = []) {
    return asRole(role, userId, async (tx) => {
      const res = await tx.query(
        `select public.${fnName}(${argsSql}) as payload`,
        params,
      );
      return res.rows[0]?.payload;
    });
  }

  /**
   * Crea un usuario 'org' y N stands activos con sus respectivos usuarios 'stand'.
   */
  async function seedOrgAndStands(standCount = 16) {
    const orgUser = await createAuthUser({
      email: "organizacion@tokyostreet.com.ar",
    });
    await assignRole(orgUser.id, "org", null);

    const stands = [];
    for (let i = 1; i <= standCount; i += 1) {
      const padded = String(i).padStart(2, "0");
      const { rows } = await db.query(
        `insert into public.stands (number, name, category, status, access_password)
          values ($1, $2, $3, 'active', $4)
          returning id, number, name, category, status, access_password`,
        [
          i,
          `Stand Oficial ${padded}`,
          i % 2 === 0 ? "Manga" : "Cosplay",
          `TS3-PASS${padded}`,
        ],
      );
      const stand = rows[0];
      const standUser = await createAuthUser({
        email: `stand${padded}@tokyostreet.com.ar`,
      });
      await assignRole(standUser.id, "stand", stand.id);
      stands.push({ ...stand, user: standUser });
    }

    return { orgUser, stands };
  }

  return {
    db,
    createAuthUser,
    assignRole,
    asRole,
    rpc,
    seedOrgAndStands,
    close: () => db.close(),
  };
}
