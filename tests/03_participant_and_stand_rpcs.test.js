import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb } from "./helpers/pgTestHarness.js";

describe("03 — RPCs de Participante (/pasaporte, /s/:token) y Feriante (/stand)", () => {
  let env;
  let orgUser;
  let stands;

  beforeAll(async () => {
    env = await createTestDb();
    const seeded = await env.seedOrgAndStands(4);
    orgUser = seeded.orgUser;
    stands = seeded.stands;
  });

  afterAll(async () => {
    await env?.close();
  });

  it("track_site_visit registra visitas válidas y sanitiza fuentes o secciones desconocidas", async () => {
    const r1 = await env.rpc("anon", null, "track_site_visit", "$1, $2, $3", [
      "visitor-1",
      "instagram",
      "entradas",
    ]);
    const r2 = await env.rpc("anon", null, "track_site_visit", "$1, $2, $3", [
      "visitor-1",
      "whatsapp",
      "pasaporte",
    ]);
    const r3 = await env.rpc("anon", null, "track_site_visit", "$1, $2, $3", [
      "visitor-2",
      "fuente_inventada",
      "ruta_rara",
    ]);

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r3.ok).toBe(true);

    const dash = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_get_dashboard",
    );
    expect(dash.analytics.total_visits).toBe(3);
    expect(dash.analytics.unique_visitors).toBe(2);
    expect(dash.analytics.by_source).toEqual({
      instagram: 1,
      whatsapp: 1,
      share: 0,
      direct: 1,
    });
    expect(dash.analytics.by_section.entradas).toBe(1);
    expect(dash.analytics.by_section.pasaporte).toBe(1);
    expect(dash.analytics.by_section.home).toBe(1);
  });

  it("register_participant valida nombre, DNI, WhatsApp, privacidad, duplicados e idempotencia", async () => {
    const u1 = await env.createAuthUser({ isAnonymous: true });
    const u2 = await env.createAuthUser({ isAnonymous: true });

    // Antes de registrarse, get_my_passport devuelve not_registered con metadatos globales
    const pre = await env.rpc("authenticated", u1.id, "get_my_passport");
    expect(pre.ok).toBe(false);
    expect(pre.error).toBe("not_registered");
    expect(pre.stamps_target).toBe(15);

    // Versión de privacidad vencida
    const badPriv = await env.rpc(
      "authenticated",
      u1.id,
      "register_participant",
      "$1,$2,$3,$4,$5",
      ["Sofía Morales", "41823904", "+54 9 381 555 1234", "v0", false],
    );
    expect(badPriv).toEqual({ ok: false, error: "privacy_outdated" });

    // Nombre sin apellido
    const badName = await env.rpc(
      "authenticated",
      u1.id,
      "register_participant",
      "$1,$2,$3,$4,$5",
      ["Sofía", "41823904", "+54 9 381 555 1234", "v1", false],
    );
    expect(badName).toEqual({ ok: false, error: "invalid_name" });

    // DNIs inválidos (repetido, secuencial, corto)
    for (const badDni of ["11111111", "12345678", "87654321", "12345"]) {
      const res = await env.rpc(
        "authenticated",
        u1.id,
        "register_participant",
        "$1,$2,$3,$4,$5",
        ["Sofía Morales", badDni, "3815551234", "v1", false],
      );
      expect(res).toEqual({ ok: false, error: "invalid_dni" });
    }

    // WhatsApp muy corto
    const badWa = await env.rpc(
      "authenticated",
      u1.id,
      "register_participant",
      "$1,$2,$3,$4,$5",
      ["Sofía Morales", "41823904", "38155", "v1", false],
    );
    expect(badWa).toEqual({ ok: false, error: "invalid_whatsapp" });

    // Registro válido
    const okReg = await env.rpc(
      "authenticated",
      u1.id,
      "register_participant",
      "$1,$2,$3,$4,$5",
      ["  Sofía   Morales ", "41.823.904", "+54 9 381 555-1234", "v1", true],
    );
    expect(okReg.ok).toBe(true);
    expect(okReg.participant_id).toBeTruthy();
    expect(okReg.stamp_count).toBe(0);

    // Idempotencia en el mismo dispositivo
    const idem = await env.rpc(
      "authenticated",
      u1.id,
      "register_participant",
      "$1,$2,$3,$4,$5",
      ["Sofía Morales", "41823904", "3815551234", "v1", false],
    );
    expect(idem.ok).toBe(true);
    expect(idem.idempotent).toBe(true);
    expect(idem.participant_id).toBe(okReg.participant_id);

    // Segundo usuario intentando mismo DNI -> dni_already_registered
    const dupDni = await env.rpc(
      "authenticated",
      u2.id,
      "register_participant",
      "$1,$2,$3,$4,$5",
      ["Otra Persona", "41823904", "3814449999", "v1", false],
    );
    expect(dupDni).toEqual({ ok: false, error: "dni_already_registered" });

    // get_my_passport enmascara el DNI correctamente
    const passport = await env.rpc("authenticated", u1.id, "get_my_passport");
    expect(passport.ok).toBe(true);
    expect(passport.participant.full_name).toBe("Sofía Morales");
    expect(passport.participant.dni_masked).toBe("***3904");
    expect(passport.participant).not.toHaveProperty("dni");
  });

  it("recover_session transfiere el pasaporte normalizando WhatsApp y aplica rate limit anti-fuerza bruta", async () => {
    const newDevice = await env.createAuthUser({ isAnonymous: true });
    const bruteUser = await env.createAuthUser({ isAnonymous: true });

    // Formato diferente pero mismos últimos 10 dígitos (3815551234)
    const recovered = await env.rpc(
      "authenticated",
      newDevice.id,
      "recover_session",
      "$1, $2",
      ["41823904", "0381-555-1234"],
    );
    expect(recovered.ok).toBe(true);

    const passport = await env.rpc(
      "authenticated",
      newDevice.id,
      "get_my_passport",
    );
    expect(passport.ok).toBe(true);
    expect(passport.participant.full_name).toBe("Sofía Morales");

    // 5 intentos fallidos + 6.º bloqueado por too_many_attempts
    for (let i = 0; i < 5; i += 1) {
      const fail = await env.rpc(
        "authenticated",
        bruteUser.id,
        "recover_session",
        "$1, $2",
        ["41823904", `381000000${i}`],
      );
      expect(fail).toEqual({ ok: false, error: "not_found" });
    }
    const blocked = await env.rpc(
      "authenticated",
      bruteUser.id,
      "recover_session",
      "$1, $2",
      ["41823904", "3815551234"],
    );
    expect(blocked).toEqual({ ok: false, error: "too_many_attempts" });

    // recover_session sin auth.uid() (rol anon) exige sesión
    await expect(
      env.rpc("anon", null, "recover_session", "$1, $2", [
        "41823904",
        "3815551234",
      ]),
    ).rejects.toThrow(/forbidden: session required/i);
  });

  it("ciclo completo de QR dinámico: pausa, anti-spam, hash SHA-256, supersede, expiración, canje, idempotencia y anti-duplicado", async () => {
    const p1 = await env.createAuthUser({ isAnonymous: true });
    const p2 = await env.createAuthUser({ isAnonymous: true });

    await env.rpc(
      "authenticated",
      p1.id,
      "register_participant",
      "$1,$2,$3,$4,$5",
      ["Lucas Vega", "39111222", "3815111222", "v1", false],
    );
    await env.rpc(
      "authenticated",
      p2.id,
      "register_participant",
      "$1,$2,$3,$4,$5",
      ["Martina Paz", "40222333", "3815222333", "v1", false],
    );

    // Con juego pausado, stand no puede generar QR ni acreditar PIN y usuario no puede generar PIN
    const pausedQr = await env.rpc(
      "authenticated",
      stands[0].user.id,
      "stand_generate_qr",
    );
    expect(pausedQr).toEqual({ ok: false, error: "game_not_open" });

    const pausedPin = await env.rpc(
      "authenticated",
      p1.id,
      "participant_generate_code",
    );
    expect(pausedPin).toEqual({ ok: false, error: "game_not_open" });

    const pausedCredit = await env.rpc(
      "authenticated",
      stands[0].user.id,
      "stand_credit_by_code",
      "$1",
      ["123456"],
    );
    expect(pausedCredit).toEqual({ ok: false, error: "game_not_open" });

    // Usuario no registrado no puede generar PIN ni canjear QR
    const unregistered = await env.createAuthUser({ isAnonymous: true });
    expect(
      await env.rpc(
        "authenticated",
        unregistered.id,
        "participant_generate_code",
      ),
    ).toEqual({ ok: false, error: "not_registered" });
    expect(
      await env.rpc("authenticated", unregistered.id, "redeem_qr", "$1", [
        "cualquier-token",
      ]),
    ).toEqual({ ok: false, error: "not_registered" });

    // Abrir juego desde Organización
    const opened = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_update_settings",
      "null, 'open'",
    );
    expect(opened.ok).toBe(true);
    expect(opened.settings.game_status).toBe("open");

    // Generar QR #1 en Stand 1
    const qr1 = await env.rpc(
      "authenticated",
      stands[0].user.id,
      "stand_generate_qr",
    );
    expect(qr1.ok).toBe(true);
    expect(qr1.token).toBeTruthy();
    expect(qr1.stand.number).toBe(1);

    // El token raw NUNCA se guarda en texto plano en qr_tokens
    const rawCheck = await env.db.query(
      `select token_hash from public.qr_tokens where stand_id = $1 order by created_at desc limit 1`,
      [stands[0].id],
    );
    expect(rawCheck.rows[0].token_hash).not.toBe(qr1.token);
    expect(rawCheck.rows[0].token_hash).toMatch(/^[a-f0-9]{64}$/);

    // Anti-spam (< 2 segundos) -> too_fast
    const tooFast = await env.rpc(
      "authenticated",
      stands[0].user.id,
      "stand_generate_qr",
    );
    expect(tooFast).toEqual({ ok: false, error: "too_fast" });

    // Simular que pasaron 5 segundos desde qr1 y generar qr2 -> qr1 queda 'superseded'
    await env.db.query(
      `update public.qr_tokens set created_at = now() - interval '5 seconds' where stand_id = $1`,
      [stands[0].id],
    );
    const qr2 = await env.rpc(
      "authenticated",
      stands[0].user.id,
      "stand_generate_qr",
    );
    expect(qr2.ok).toBe(true);
    expect(qr2.token).not.toBe(qr1.token);

    // Intentar canjear el QR viejo -> code_revoked
    const revokedRes = await env.rpc(
      "authenticated",
      p1.id,
      "redeem_qr",
      "$1",
      [qr1.token],
    );
    expect(revokedRes).toEqual({ ok: false, error: "code_revoked" });

    // QR inexistente -> invalid_code
    const invalidRes = await env.rpc(
      "authenticated",
      p1.id,
      "redeem_qr",
      "$1",
      ["token-inexistente-999"],
    );
    expect(invalidRes).toEqual({ ok: false, error: "invalid_code" });

    // stand_check_token reporta 'active' antes del canje
    const checkBefore = await env.rpc(
      "authenticated",
      stands[0].user.id,
      "stand_check_token",
      "$1",
      [qr2.token],
    );
    expect(checkBefore.ok).toBe(true);
    expect(checkBefore.status).toBe("active");

    // Canje válido por p1 -> suma sello #1
    const redeemed = await env.rpc("authenticated", p1.id, "redeem_qr", "$1", [
      qr2.token,
    ]);
    expect(redeemed.ok).toBe(true);
    expect(redeemed.stamp_number).toBe(1);
    expect(redeemed.stand.number).toBe(1);

    // stand_check_token ahora reporta 'used'
    const checkAfter = await env.rpc(
      "authenticated",
      stands[0].user.id,
      "stand_check_token",
      "$1",
      [qr2.token],
    );
    expect(checkAfter.status).toBe("used");

    // Idempotencia: p1 recarga /s/:token del QR que ya escaneó
    const idemScan = await env.rpc("authenticated", p1.id, "redeem_qr", "$1", [
      qr2.token,
    ]);
    expect(idemScan.ok).toBe(true);
    expect(idemScan.idempotent).toBe(true);
    expect(idemScan.stamp_count).toBe(1);

    // Anti-fraude: p2 intenta usar el QR ya consumido por p1 -> code_already_used
    const stolenQr = await env.rpc("authenticated", p2.id, "redeem_qr", "$1", [
      qr2.token,
    ]);
    expect(stolenQr).toEqual({ ok: false, error: "code_already_used" });

    // Anti-duplicado: Stand 1 genera qr3 y p1 intenta sellar de nuevo en Stand 1 -> already_stamped
    await env.db.query(
      `update public.qr_tokens set created_at = now() - interval '5 seconds' where stand_id = $1`,
      [stands[0].id],
    );
    const qr3 = await env.rpc(
      "authenticated",
      stands[0].user.id,
      "stand_generate_qr",
    );
    const dupStand = await env.rpc("authenticated", p1.id, "redeem_qr", "$1", [
      qr3.token,
    ]);
    expect(dupStand).toEqual({ ok: false, error: "already_stamped" });

    // QR vencido -> code_expired y stand_check_token reporta 'expired' / 'invalid_code' / 'revoked'
    await env.db.query(
      `update public.qr_tokens set expires_at = now() - interval '1 second' where stand_id = $1 and used_at is null and revoked_at is null`,
      [stands[0].id],
    );
    const expiredRes = await env.rpc(
      "authenticated",
      p2.id,
      "redeem_qr",
      "$1",
      [qr3.token],
    );
    expect(expiredRes).toEqual({ ok: false, error: "code_expired" });

    const checkExpired = await env.rpc(
      "authenticated",
      stands[0].user.id,
      "stand_check_token",
      "$1",
      [qr3.token],
    );
    expect(checkExpired.ok).toBe(true);
    expect(checkExpired.status).toBe("expired");

    const checkRevoked = await env.rpc(
      "authenticated",
      stands[0].user.id,
      "stand_check_token",
      "$1",
      [qr1.token],
    );
    expect(checkRevoked.status).toBe("revoked");

    const checkUnknown = await env.rpc(
      "authenticated",
      stands[0].user.id,
      "stand_check_token",
      "$1",
      ["token-desconocido"],
    );
    expect(checkUnknown.ok).toBe(false);
    expect(checkUnknown.error).toBe("invalid_code");
  });

  it("ciclo completo de PIN de 6 dígitos: generación, canje, stand repetido, expiración, stand desactivado y rate limit", async () => {
    const p3 = await env.createAuthUser({ isAnonymous: true });
    await env.rpc(
      "authenticated",
      p3.id,
      "register_participant",
      "$1,$2,$3,$4,$5",
      ["Camila Soto", "42333444", "3815333444", "v1", false],
    );

    // Generar PIN válido (6 dígitos, no todos iguales)
    const pin1 = await env.rpc(
      "authenticated",
      p3.id,
      "participant_generate_code",
    );
    expect(pin1.ok).toBe(true);
    expect(pin1.code).toMatch(/^[0-9]{6}$/);
    expect(pin1.code).not.toMatch(/^(\d)\1+$/);

    // Generar PIN nuevo reemplaza el anterior no usado
    const pin2 = await env.rpc(
      "authenticated",
      p3.id,
      "participant_generate_code",
    );
    expect(pin2.ok).toBe(true);
    const oldPinTry = await env.rpc(
      "authenticated",
      stands[1].user.id,
      "stand_credit_by_code",
      "$1",
      [pin1.code],
    );
    if (pin1.code !== pin2.code) {
      expect(oldPinTry).toEqual({ ok: false, error: "invalid_code" });
    }

    // Stand 2 acredita por PIN vigente
    const credited = await env.rpc(
      "authenticated",
      stands[1].user.id,
      "stand_credit_by_code",
      "$1",
      [pin2.code],
    );
    expect(credited.ok).toBe(true);
    expect(credited.stamp_number).toBe(1);

    // Reutilizar mismo PIN ya usado -> invalid_code
    const reusePin = await env.rpc(
      "authenticated",
      stands[2].user.id,
      "stand_credit_by_code",
      "$1",
      [pin2.code],
    );
    expect(reusePin).toEqual({ ok: false, error: "invalid_code" });

    // Nuevo PIN pero intentando repetir Stand 2 -> already_stamped
    const pin3 = await env.rpc(
      "authenticated",
      p3.id,
      "participant_generate_code",
    );
    const dupStandPin = await env.rpc(
      "authenticated",
      stands[1].user.id,
      "stand_credit_by_code",
      "$1",
      [pin3.code],
    );
    expect(dupStandPin).toEqual({ ok: false, error: "already_stamped" });

    // Expirar pin3 -> code_expired
    await env.db.query(
      `update public.numeric_codes set expires_at = now() - interval '1 second' where code = $1`,
      [pin3.code],
    );
    const expPin = await env.rpc(
      "authenticated",
      stands[2].user.id,
      "stand_credit_by_code",
      "$1",
      [pin3.code],
    );
    expect(expPin).toEqual({ ok: false, error: "code_expired" });

    // Stand desactivado por Org -> stand_disabled tanto en QR como en PIN
    await env.rpc(
      "authenticated",
      orgUser.id,
      "org_set_stand_status",
      "$1, 'disabled'",
      [stands[3].id],
    );
    const disQr = await env.rpc(
      "authenticated",
      stands[3].user.id,
      "stand_generate_qr",
    );
    const disPin = await env.rpc(
      "authenticated",
      stands[3].user.id,
      "stand_credit_by_code",
      "$1",
      ["123456"],
    );
    expect(disQr).toEqual({ ok: false, error: "stand_disabled" });
    expect(disPin).toEqual({ ok: false, error: "stand_disabled" });

    // Rate limit en stand_credit_by_code (10 intentos fallidos en 5 min en Stand 3)
    const pinFresh = await env.rpc(
      "authenticated",
      p3.id,
      "participant_generate_code",
    );
    for (let i = 0; i < 9; i += 1) {
      await env.rpc(
        "authenticated",
        stands[2].user.id,
        "stand_credit_by_code",
        "$1",
        [`90000${i}`],
      );
    }
    const rateBlocked = await env.rpc(
      "authenticated",
      stands[2].user.id,
      "stand_credit_by_code",
      "$1",
      [pinFresh.code],
    );
    expect(rateBlocked).toEqual({ ok: false, error: "too_many_attempts" });

    // stand_get_summary del Stand 2 refleja exactamente 1 sello y 1 persona única
    const summary2 = await env.rpc(
      "authenticated",
      stands[1].user.id,
      "stand_get_summary",
    );
    expect(summary2.ok).toBe(true);
    expect(summary2.stamps_count).toBe(1);
    expect(summary2.unique_participants).toBe(1);
    expect(summary2.recent_activity).toHaveLength(1);
    expect(summary2.recent_activity[0].method).toBe("code");
  });
});
