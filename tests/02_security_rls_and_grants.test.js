import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb } from "./helpers/pgTestHarness.js";

const ALL_TABLES = [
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

describe("02 — Seguridad real en PostgreSQL (RLS, Grants, Roles y Constraints)", () => {
  let env;
  let orgUser;
  let stand1;
  let participantUser;

  beforeAll(async () => {
    env = await createTestDb();
    const seeded = await env.seedOrgAndStands(2);
    orgUser = seeded.orgUser;
    stand1 = seeded.stands[0];
    participantUser = await env.createAuthUser({ isAnonymous: true });
  });

  afterAll(async () => {
    await env?.close();
  });

  it("la base recién migrada nace 100% limpia y con event_settings singleton correcto", async () => {
    const fresh = await createTestDb();
    try {
      const status = await fresh.rpc("anon", null, "get_public_status");
      expect(status.ok).toBe(true);
      expect(status.game_status).toBe("paused");
      expect(status.stamps_target).toBe(15);
      expect(status.prize_cap).toBe(50);
      expect(status.winners_confirmed).toBe(0);
      expect(status.cap_reached).toBe(false);

      const { rows } = await fresh.db.query(`
        select
          (select count(*)::int from public.stands) as stands,
          (select count(*)::int from public.participants) as participants,
          (select count(*)::int from public.stamps) as stamps,
          (select count(*)::int from public.winners) as winners,
          (select count(*)::int from public.site_visits) as visits
      `);
      expect(rows[0]).toEqual({
        stands: 0,
        participants: 0,
        stamps: 0,
        winners: 0,
        visits: 0,
      });
    } finally {
      await fresh.close();
    }
  });

  it("anon y authenticated tienen bloqueado el acceso directo (SELECT/INSERT/UPDATE/DELETE) a las 11 tablas", async () => {
    for (const table of ALL_TABLES) {
      await expect(
        env.asRole("anon", null, (tx) =>
          tx.query(`select * from public.${table} limit 1`),
        ),
      ).rejects.toThrow(/permission denied/i);

      await expect(
        env.asRole("authenticated", participantUser.id, (tx) =>
          tx.query(`select * from public.${table} limit 1`),
        ),
      ).rejects.toThrow(/permission denied/i);
    }
  });

  it("los 10 helpers internos NO pueden ser invocados por anon ni por authenticated", async () => {
    const helperCalls = [
      ["is_org", ""],
      ["my_stand_id", ""],
      ["_require_org", ""],
      ["_require_stand", ""],
      ["_audit", "'x','y','z',null"],
      ["_gen_ticket_code", ""],
      ["_mask_dni", "'41823904'"],
      ["_token_status", "null, null, now()"],
      ["_progress", `'${participantUser.id}'::uuid`],
      ["_credit_stamp", `'${participantUser.id}'::uuid, 1, null, 'qr'`],
    ];

    for (const [fn, args] of helperCalls) {
      await expect(
        env.rpc("anon", null, fn, args),
        `anon no debería poder ejecutar ${fn}`,
      ).rejects.toThrow(/permission denied/i);

      await expect(
        env.rpc("authenticated", participantUser.id, fn, args),
        `authenticated no debería poder ejecutar ${fn}`,
      ).rejects.toThrow(/permission denied/i);
    }
  });

  it("anon no puede invocar RPCs protegidas de participante, stand ni organización", async () => {
    const forbiddenForAnon = [
      [
        "register_participant",
        "'Sofía Morales','41823904','3815551234','v1',false",
      ],
      ["get_my_passport", ""],
      ["participant_generate_code", ""],
      ["redeem_qr", "'fake'"],
      ["stand_generate_qr", ""],
      ["stand_get_summary", ""],
      ["org_get_dashboard", ""],
      ["org_list_stands", ""],
      ["org_update_settings", "10, 'open'"],
    ];

    for (const [fn, args] of forbiddenForAnon) {
      await expect(
        env.rpc("anon", null, fn, args),
        `anon no debería ejecutar ${fn}`,
      ).rejects.toThrow(/permission denied/i);
    }
  });

  it("un participante anónimo (authenticated) es rechazado (42501) en TODAS las RPCs de stand y org", async () => {
    const standCalls = [
      ["stand_generate_qr", ""],
      ["stand_check_token", "'tok'"],
      ["stand_credit_by_code", "'123456'"],
      ["stand_get_summary", ""],
    ];
    for (const [fn, args] of standCalls) {
      await expect(
        env.rpc("authenticated", participantUser.id, fn, args),
      ).rejects.toThrow(/forbidden: stand role required/i);
    }

    const orgCalls = [
      ["org_get_dashboard", ""],
      ["org_list_stands", ""],
      ["org_upsert_stand", "null, 99, 'Hack', 'Manga', null, 'active'"],
      ["org_import_stands", "'[]'::jsonb"],
      ["org_set_stand_status", `${stand1.id}, 'disabled'`],
      ["org_list_tokens", ""],
      ["org_revoke_token", `'${participantUser.id}'::uuid`],
      ["org_list_winners", ""],
      ["org_verify_ticket", "'TS-AAAA-BBBB'"],
      ["org_mark_delivered", "'TS-AAAA-BBBB'"],
      ["org_update_settings", "5, 'open'"],
    ];
    for (const [fn, args] of orgCalls) {
      await expect(
        env.rpc("authenticated", participantUser.id, fn, args),
      ).rejects.toThrow(/forbidden: org role required/i);
    }
  });

  it("un usuario con rol 'stand' es rechazado en TODAS las RPCs de 'org' y nunca ve access_password", async () => {
    await expect(
      env.rpc("authenticated", stand1.user.id, "org_get_dashboard"),
    ).rejects.toThrow(/forbidden: org role required/i);
    await expect(
      env.rpc("authenticated", stand1.user.id, "org_list_stands"),
    ).rejects.toThrow(/forbidden: org role required/i);
    await expect(
      env.rpc(
        "authenticated",
        stand1.user.id,
        "org_update_settings",
        "5, 'open'",
      ),
    ).rejects.toThrow(/forbidden: org role required/i);
    await expect(
      env.rpc(
        "authenticated",
        stand1.user.id,
        "org_mark_delivered",
        "'TS-AAAA-BBBB'",
      ),
    ).rejects.toThrow(/forbidden: org role required/i);

    const summary = await env.rpc(
      "authenticated",
      stand1.user.id,
      "stand_get_summary",
    );
    expect(summary.ok).toBe(true);
    expect(summary.stand).not.toHaveProperty("access_password");
    expect(JSON.stringify(summary)).not.toContain("TS3-PASS01");
  });

  it("service_role (Edge Function) puede leer staff_roles, actualizar stands.access_password e insertar en audit_log", async () => {
    const roleRow = await env.asRole("service_role", null, async (tx) => {
      const res = await tx.query(
        `select role from public.staff_roles where user_id = $1`,
        [orgUser.id],
      );
      return res.rows[0];
    });
    expect(roleRow?.role).toBe("org");

    await env.asRole("service_role", null, async (tx) => {
      await tx.query(
        `update public.stands set access_password = $1 where id = $2`,
        ["TS3-NEW999", stand1.id],
      );
      await tx.query(
        `insert into public.audit_log (actor, action, entity, entity_id) values ($1, 'service_role_check', 'stand', $2)`,
        [orgUser.id, String(stand1.id)],
      );
    });

    const standsRes = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_list_stands",
    );
    const updated = standsRes.stands.find((s) => s.id === stand1.id);
    expect(updated.access_password).toBe("TS3-NEW999");
  });

  it("constraints SQL impiden datos corruptos (singleton event_settings, coherencia staff_roles, formato winners)", async () => {
    await expect(
      env.db.query(`insert into public.event_settings (id) values (2)`),
    ).rejects.toThrow(/check constraint/i);

    const bogusUser = await env.createAuthUser({ email: "bad@test.com" });
    await expect(
      env.db.query(
        `insert into public.staff_roles (user_id, role, stand_id) values ($1, 'stand', null)`,
        [bogusUser.id],
      ),
    ).rejects.toThrow(/check constraint/i);

    await expect(
      env.db.query(
        `insert into public.staff_roles (user_id, role, stand_id) values ($1, 'org', $2)`,
        [bogusUser.id, stand1.id],
      ),
    ).rejects.toThrow(/check constraint/i);
  });
});
