import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb } from "./helpers/pgTestHarness.js";

describe("04 — RPCs de Organización (/org), Ganadores (1 y 2+), Límite Dinámico y Autocierre", () => {
  let env;
  let orgUser;
  let stands;

  beforeAll(async () => {
    env = await createTestDb();
    // 16 stands activos para probar 15/15 + intento extra en el stand #16
    const seeded = await env.seedOrgAndStands(16);
    orgUser = seeded.orgUser;
    stands = seeded.stands;
  });

  afterAll(async () => {
    await env?.close();
  });

  async function registerNewParticipant(fullName, dni, whatsapp) {
    const user = await env.createAuthUser({ isAnonymous: true });
    const reg = await env.rpc(
      "authenticated",
      user.id,
      "register_participant",
      "$1,$2,$3,$4,$5",
      [fullName, dni, whatsapp, "v1", false],
    );
    expect(reg.ok).toBe(true);
    return { user, participantId: reg.participant_id };
  }

  async function stampViaPin(participantUser, stand) {
    const pin = await env.rpc(
      "authenticated",
      participantUser.id,
      "participant_generate_code",
    );
    expect(pin.ok).toBe(true);
    return env.rpc(
      "authenticated",
      stand.user.id,
      "stand_credit_by_code",
      "$1",
      [pin.code],
    );
  }

  it("org_upsert_stand, org_import_stands, org_set_stand_status y org_list_stands funcionan y auditan", async () => {
    // Alta individual y upsert por conflicto de número
    const created = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_upsert_stand",
      "null, $1, $2, $3, $4, 'active'",
      [17, "Kitsune Store", "Manga", "Haruka"],
    );
    expect(created.ok).toBe(true);
    expect(created.stand.number).toBe(17);
    expect(created.stand.name).toBe("Kitsune Store");

    const upsertedByNum = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_upsert_stand",
      "null, $1, $2, $3, $4, 'active'",
      [17, "Kitsune Updated", "Manga", "Haruka"],
    );
    expect(upsertedByNum.ok).toBe(true);
    expect(upsertedByNum.stand.id).toBe(created.stand.id);
    expect(upsertedByNum.stand.name).toBe("Kitsune Updated");

    // Edición por ID
    const edited = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_upsert_stand",
      "$1, $2, $3, $4, $5, 'disabled'",
      [created.stand.id, 17, "Kitsune Deluxe", "Figuras", "Haruka"],
    );
    expect(edited.ok).toBe(true);
    expect(edited.stand.name).toBe("Kitsune Deluxe");
    expect(edited.stand.status).toBe("disabled");

    // Importación CSV masiva (ignora filas inválidas, actualiza duplicados por número)
    const badPayload = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_import_stands",
      "$1::jsonb",
      [JSON.stringify({ not: "an_array" })],
    );
    expect(badPayload).toEqual({ ok: false, error: "invalid_payload" });

    const imported = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_import_stands",
      "$1::jsonb",
      [
        JSON.stringify([
          { number: 18, name: "Ramen House", category: "Gastronomía" },
          { number: 19, name: "Akiba Cards", category: "TCG" },
          { number: -1, name: "Inválido" },
          { number: 20, name: "A" }, // nombre < 2 chars ignorado
        ]),
      ],
    );
    expect(imported).toEqual({ ok: true, imported_count: 2 });

    // Deshabilitar stand #19 y verificar listado
    const listed = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_list_stands",
    );
    expect(listed.ok).toBe(true);
    expect(listed.stands).toHaveLength(19);
    const s1 = listed.stands.find((s) => s.number === 1);
    expect(s1.access_email).toBe("stand01@tokyostreet.com.ar");
    expect(s1.access_password).toBe("TS3-PASS01");

    const s19 = listed.stands.find((s) => s.number === 19);
    const toggled = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_set_stand_status",
      "$1, 'disabled'",
      [s19.id],
    );
    expect(toggled).toEqual({ ok: true, stand_id: s19.id, status: "disabled" });
  });

  it("org_list_tokens y org_revoke_token listan, filtran y anulan QRs activos al instante", async () => {
    await env.rpc(
      "authenticated",
      orgUser.id,
      "org_update_settings",
      "1, 'open'",
    );

    const qr = await env.rpc(
      "authenticated",
      stands[0].user.id,
      "stand_generate_qr",
    );
    expect(qr.ok).toBe(true);

    const activeTokens = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_list_tokens",
      "20, 0, 'active', $1",
      [stands[0].id],
    );
    expect(activeTokens.ok).toBe(true);
    expect(activeTokens.tokens).toHaveLength(1);
    expect(activeTokens.tokens[0].status).toBe("active");

    const revoked = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_revoke_token",
      "$1::uuid",
      [activeTokens.tokens[0].id],
    );
    expect(revoked.ok).toBe(true);

    const pTest = await registerNewParticipant(
      "Ana Torres",
      "38123456",
      "3815123456",
    );
    const tryRevoked = await env.rpc(
      "authenticated",
      pTest.user.id,
      "redeem_qr",
      "$1",
      [qr.token],
    );
    expect(tryRevoked).toEqual({ ok: false, error: "code_revoked" });
  });

  it("Escenario 1 Ganador (prize_cap = 1): 15/15 bloquea PIN/QR al ganador, entrega en Mesa autocierra y revoca todos los QRs/PINs", async () => {
    // Asegurar prize_cap = 1 y juego abierto
    const cfg = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_update_settings",
      "1, 'open'",
    );
    expect(cfg.ok).toBe(true);
    expect(cfg.settings.prize_cap).toBe(1);
    expect(cfg.settings.game_status).toBe("open");

    const winnerA = await registerNewParticipant(
      "Valentina Gómez",
      "41500001",
      "3815500001",
    );
    const playerB = await registerNewParticipant(
      "Mateo Díaz",
      "41500002",
      "3815500002",
    );

    // Acreditar 14 sellos vía PIN y el 15.º vía QR para probar ambos métodos reales
    for (let i = 0; i < 14; i += 1) {
      const r = await stampViaPin(winnerA.user, stands[i]);
      expect(r.ok).toBe(true);
      expect(r.stamp_number).toBe(i + 1);
      expect(r.prize_status).toBe("none");
    }

    // Dejar un PIN pendiente para winnerA antes del sello #15 (debe borrarse al completar)
    const strayPinA = await env.rpc(
      "authenticated",
      winnerA.user.id,
      "participant_generate_code",
    );
    expect(strayPinA.ok).toBe(true);

    // Sello #15 en Stand 15 vía QR
    const qr15 = await env.rpc(
      "authenticated",
      stands[14].user.id,
      "stand_generate_qr",
    );
    expect(qr15.ok).toBe(true);
    const stamp15 = await env.rpc(
      "authenticated",
      winnerA.user.id,
      "redeem_qr",
      "$1",
      [qr15.token],
    );
    expect(stamp15.ok).toBe(true);
    expect(stamp15.stamp_number).toBe(15);
    expect(stamp15.completed).toBe(true);
    expect(stamp15.prize_status).toBe("won");
    expect(stamp15.ticket.position).toBe(1);
    expect(stamp15.ticket.status).toBe("pending");
    expect(stamp15.ticket.code).toMatch(/^TS-[A-Z0-9]{4}-[A-Z0-9]{4}$/);

    // El PIN pendiente previo de winnerA fue borrado automáticamente al completar 15/15
    const pendingCodesA = await env.db.query(
      `select count(*)::int as cnt from public.numeric_codes where participant_id = $1 and used_at is null`,
      [winnerA.participantId],
    );
    expect(pendingCodesA.rows[0].cnt).toBe(0);

    // BLOQUEO POST-15/15: winnerA ya no puede pedir PIN ni escanear Stand #16
    const blockedPinA = await env.rpc(
      "authenticated",
      winnerA.user.id,
      "participant_generate_code",
    );
    expect(blockedPinA).toEqual({
      ok: false,
      error: "passport_already_complete",
    });

    const qr16 = await env.rpc(
      "authenticated",
      stands[15].user.id,
      "stand_generate_qr",
    );
    expect(qr16.ok).toBe(true);
    const blockedQrA = await env.rpc(
      "authenticated",
      winnerA.user.id,
      "redeem_qr",
      "$1",
      [qr16.token],
    );
    expect(blockedQrA).toEqual({
      ok: false,
      error: "passport_already_complete",
    });

    // playerB tiene un PIN activo y Stand 16 tiene qr16 activo ANTES del cierre por entrega
    const activePinB = await env.rpc(
      "authenticated",
      playerB.user.id,
      "participant_generate_code",
    );
    expect(activePinB.ok).toBe(true);

    // En /org: listar ganadores (DNI enmascarado) y verificar ticket (DNI completo)
    const winnersList = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_list_winners",
    );
    expect(winnersList.ok).toBe(true);
    expect(winnersList.winners).toHaveLength(1);
    expect(winnersList.winners[0].dni_masked).toBe("***0001");

    const notFoundTicket = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_verify_ticket",
      "$1",
      ["TS-ZZZZ-9999"],
    );
    expect(notFoundTicket).toEqual({ ok: false, error: "ticket_not_found" });

    const verified = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_verify_ticket",
      "$1",
      [stamp15.ticket.code],
    );
    expect(verified.ok).toBe(true);
    expect(verified.ticket.dni_full).toBe("41500001");
    expect(verified.ticket.status).toBe("pending");

    // Entregar premio #1 -> AUTOCIERRE automático + revocación masiva de QRs y PINs
    const delivered = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_mark_delivered",
      "$1",
      [stamp15.ticket.code],
    );
    expect(delivered.ok).toBe(true);
    expect(delivered.winners_confirmed).toBe(1);
    expect(delivered.prize_cap).toBe(1);
    expect(delivered.auto_closed).toBe(true);
    expect(delivered.game_status).toBe("closed");

    // Reintentar entregar el mismo ticket -> prize_cap_reached (el cupo ya está completo)
    const dupDeliver = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_mark_delivered",
      "$1",
      [stamp15.ticket.code],
    );
    expect(dupDeliver.ok).toBe(false);
    expect(dupDeliver.error).toBe("prize_cap_reached");

    // Todos los QRs activos (qr16) fueron revocados y todos los PINs pendientes (activePinB) eliminados
    const liveQrs = await env.db.query(
      `select count(*)::int as cnt from public.qr_tokens where used_at is null and revoked_at is null`,
    );
    const livePins = await env.db.query(
      `select count(*)::int as cnt from public.numeric_codes where used_at is null`,
    );
    expect(liveQrs.rows[0].cnt).toBe(0);
    expect(livePins.rows[0].cnt).toBe(0);

    // Con cupo lleno: bloqueados stand_generate_qr, stand_credit_by_code, participant_generate_code y redeem_qr
    expect(
      await env.rpc("authenticated", stands[0].user.id, "stand_generate_qr"),
    ).toEqual({ ok: false, error: "prize_cap_reached" });
    expect(
      await env.rpc(
        "authenticated",
        stands[0].user.id,
        "stand_credit_by_code",
        "$1",
        ["123456"],
      ),
    ).toEqual({ ok: false, error: "prize_cap_reached" });
    expect(
      await env.rpc(
        "authenticated",
        playerB.user.id,
        "participant_generate_code",
      ),
    ).toEqual({ ok: false, error: "prize_cap_reached" });
    expect(
      await env.rpc("authenticated", playerB.user.id, "redeem_qr", "$1", [
        qr16.token,
      ]),
    ).toEqual({ ok: false, error: "prize_cap_reached" });

    // Intentar reabrir sin subir prize_cap -> permanece 'closed'
    const tryReopen = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_update_settings",
      "null, 'open'",
    );
    expect(tryReopen.ok).toBe(true);
    expect(tryReopen.settings.game_status).toBe("closed");

    // Intentar bajar prize_cap debajo de los entregados (0 < 1) -> cap_below_issued_tickets
    const badCap = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_update_settings",
      "0, null",
    );
    expect(badCap.ok).toBe(false);
    expect(badCap.error).toBe("cap_below_issued_tickets");
  });

  it("Escenario 2 Ganadores (subir prize_cap = 2): carrera de 3 finalistas, 2.º valida y cierra, 3.º queda bloqueado por cupo", async () => {
    // Subir cupo a 2 y reabrir juego
    const reopened = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_update_settings",
      "2, 'open'",
    );
    expect(reopened.ok).toBe(true);
    expect(reopened.settings.prize_cap).toBe(2);
    expect(reopened.settings.game_status).toBe("open");

    // Ya había 1 entregado (winnerA): intentar re-entregar su ticket ahora devuelve already_delivered
    const prevWinners = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_list_winners",
    );
    const alreadyDel = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_mark_delivered",
      "$1",
      [prevWinners.winners[0].ticket_code],
    );
    expect(alreadyDel).toEqual({ ok: false, error: "already_delivered" });

    // Ticket inexistente en org_mark_delivered -> ticket_not_found
    const missingDel = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_mark_delivered",
      "$1",
      ["TS-NOPE-0000"],
    );
    expect(missingDel).toEqual({ ok: false, error: "ticket_not_found" });

    // Bajar prize_cap al mismo número que los ya entregados (1 == 1) autocierra y revoca QRs activos
    const qrBeforeCapClose = await env.rpc(
      "authenticated",
      stands[2].user.id,
      "stand_generate_qr",
    );
    expect(qrBeforeCapClose.ok).toBe(true);

    const equalCap = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_update_settings",
      "1, null",
    );
    expect(equalCap.ok).toBe(true);
    expect(equalCap.settings.game_status).toBe("closed");

    const checkQrRevokedOnClose = await env.rpc(
      "authenticated",
      stands[2].user.id,
      "stand_check_token",
      "$1",
      [qrBeforeCapClose.token],
    );
    expect(checkQrRevokedOnClose.status).toBe("revoked");

    // Volver a subir a 2 y abrir para la carrera de finalistas B y C
    const reopenedAgain = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_update_settings",
      "2, 'open'",
    );
    expect(reopenedAgain.settings.game_status).toBe("open");

    // Dos nuevos jugadores (B y C) llegan a 15/15 mientras aún queda 1 premio por validar
    const finalistB = await registerNewParticipant(
      "Franco Herrera",
      "41600001",
      "3815600001",
    );
    const finalistC = await registerNewParticipant(
      "Lucía Medina",
      "41600002",
      "3815600002",
    );

    let ticketB = null;
    let ticketC = null;
    for (let i = 0; i < 15; i += 1) {
      const rb = await stampViaPin(finalistB.user, stands[i]);
      expect(rb.ok).toBe(true);
      if (i === 14) ticketB = rb.ticket.code;

      const rc = await stampViaPin(finalistC.user, stands[i]);
      expect(rc.ok).toBe(true);
      if (i === 14) ticketC = rc.ticket.code;
    }

    expect(ticketB).toMatch(/^TS-/);
    expect(ticketC).toMatch(/^TS-/);

    // Mesa valida al 2.º ganador (finalistB) -> llega a 2/2 y autocierra
    const deliverB = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_mark_delivered",
      "$1",
      [ticketB],
    );
    expect(deliverB.ok).toBe(true);
    expect(deliverB.winners_confirmed).toBe(2);
    expect(deliverB.prize_cap).toBe(2);
    expect(deliverB.auto_closed).toBe(true);
    expect(deliverB.game_status).toBe("closed");

    // Mesa intenta validar al 3.º finalista (finalistC) -> bloqueado por prize_cap_reached
    const deliverC = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_mark_delivered",
      "$1",
      [ticketC],
    );
    expect(deliverC.ok).toBe(false);
    expect(deliverC.error).toBe("prize_cap_reached");

    // Dashboard global y estado público reflejan todas las cifras exactas
    const dash = await env.rpc(
      "authenticated",
      orgUser.id,
      "org_get_dashboard",
    );
    expect(dash.ok).toBe(true);
    expect(dash.tickets_delivered).toBe(2);
    expect(dash.tickets_pending).toBe(1);
    expect(dash.completed).toBe(3);
    expect(dash.prize_cap).toBe(2);
    expect(dash.cap_reached).toBe(true);
    expect(dash.game_status).toBe("closed");
    expect(dash.stamps).toBe(45);

    const pub = await env.rpc("anon", null, "get_public_status");
    expect(pub.game_status).toBe("closed");
    expect(pub.winners_confirmed).toBe(2);
    expect(pub.winners_pending).toBe(1);
    expect(pub.remaining_prizes).toBe(0);
    expect(pub.cap_reached).toBe(true);
  });
});
