// ==============================================================================
// TOKYO STREET 3.ª EDICIÓN — EDGE FUNCTION: admin-create-stand-users (Épica E6-5)
// ==============================================================================
// Descripción:
//   1. Verifica que el usuario autenticado tenga rol 'org' en public.staff_roles.
//   2. Crea, actualiza o revoca credenciales de usuarios de stands (/stand)
//      usando SUPABASE_SERVICE_ROLE_KEY / SUPABASE_SECRET_KEY.
//   3. Sincroniza stands.access_password (solo legible por 'org' vía org_list_stands)
//      para que la organización pueda copiar el acceso completo cuando lo necesite.
// ==============================================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function generateReadablePassword(length = 8): string {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "TS3-";
  for (let i = 0; i < length; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const serviceRoleKey =
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ??
      Deno.env.get("SUPABASE_SECRET_KEY") ??
      "";
    const authHeader = req.headers.get("Authorization") ?? "";

    if (!supabaseUrl || !serviceRoleKey) {
      return jsonResponse({ ok: false, error: "missing_env_vars" }, 500);
    }

    const adminClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    // 1. Validar identidad del invocador mediante su JWT
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (!token) {
      return jsonResponse({ ok: false, error: "unauthorized" }, 401);
    }

    const { data: userData, error: userErr } =
      await adminClient.auth.getUser(token);
    if (userErr || !userData?.user) {
      return jsonResponse({ ok: false, error: "invalid_token" }, 401);
    }

    const callerId = userData.user.id;

    // 2. Verificar que posea rol 'org' en public.staff_roles
    const { data: roleRow, error: roleErr } = await adminClient
      .from("staff_roles")
      .select("role")
      .eq("user_id", callerId)
      .maybeSingle();

    if (roleErr) {
      return jsonResponse(
        {
          ok: false,
          error: "role_query_failed",
          message: roleErr.message,
        },
        500,
      );
    }

    if (roleRow?.role !== "org") {
      return jsonResponse({ ok: false, error: "forbidden_org_only" }, 403);
    }

    // 3. Procesar solicitud
    const body = await req.json().catch(() => ({}));
    const action = body.action || "provision_batch";
    const standNumbers: number[] = Array.isArray(body.stand_numbers)
      ? body.stand_numbers
          .map((n: unknown) => Number(n))
          .filter((n: number) => Number.isFinite(n) && n >= 1)
      : [];
    const onlyActive = body.only_active !== false;
    const customPassword =
      typeof body.custom_password === "string" &&
      body.custom_password.trim().length >= 6
        ? body.custom_password.trim()
        : null;

    // Obtener stands objetivo (soporta hasta 500 stands)
    let standsQuery = adminClient
      .from("stands")
      .select("id, number, name, category, status")
      .order("number", { ascending: true })
      .limit(500);

    if (standNumbers.length > 0) {
      standsQuery = standsQuery.in("number", standNumbers);
    } else if (onlyActive) {
      standsQuery = standsQuery.eq("status", "active");
    }

    const { data: stands, error: standsErr } = await standsQuery;
    if (standsErr || !stands) {
      return jsonResponse(
        {
          ok: false,
          error: "stands_query_failed",
          message: standsErr?.message,
        },
        500,
      );
    }

    // Mapear asignaciones actuales en staff_roles
    const { data: existingRoles } = await adminClient
      .from("staff_roles")
      .select("user_id, stand_id")
      .eq("role", "stand");

    const standToUserMap = new Map<number, string>();
    for (const r of existingRoles ?? []) {
      if (r.stand_id && r.user_id) {
        standToUserMap.set(r.stand_id, r.user_id);
      }
    }

    if (action === "revoke_access" && body.stand_id) {
      const targetStandId = Number(body.stand_id);
      const targetUserId = standToUserMap.get(targetStandId);
      if (!targetUserId) {
        return jsonResponse({ ok: false, error: "stand_user_not_found" }, 404);
      }

      await adminClient.auth.admin.updateUserById(targetUserId, {
        ban_duration: "87600h",
        password: generateReadablePassword(16),
      });

      await adminClient
        .from("stands")
        .update({ access_password: null })
        .eq("id", targetStandId);

      await adminClient.from("audit_log").insert({
        actor: callerId,
        action: "stand_user_revoked",
        entity: "stand",
        entity_id: String(targetStandId),
      });

      return jsonResponse({ ok: true, stand_id: targetStandId, revoked: true });
    }

    // Cargar índice de usuarios existentes por email para recuperar si faltaba vínculo en staff_roles
    const emailToUserId = new Map<string, string>();
    const { data: listedUsers } = await adminClient.auth.admin.listUsers({
      page: 1,
      perPage: 1000,
    });
    for (const u of listedUsers?.users ?? []) {
      if (u.email) {
        emailToUserId.set(u.email.toLowerCase(), u.id);
      }
    }

    const credentials: Array<{
      stand_id: number;
      stand_number: number;
      stand_name: string;
      category: string | null;
      email: string;
      password: string;
      status: string;
    }> = [];

    for (const stand of stands) {
      const padded = String(stand.number).padStart(2, "0");
      const email = `stand${padded}@tokyostreet.com.ar`;
      const password = customPassword || generateReadablePassword(8);
      const existingUserId =
        standToUserMap.get(stand.id) || emailToUserId.get(email.toLowerCase());

      if (existingUserId) {
        const { error: updErr } = await adminClient.auth.admin.updateUserById(
          existingUserId,
          {
            email,
            password,
            email_confirm: true,
            ban_duration: "none",
            user_metadata: {
              stand_id: stand.id,
              stand_number: stand.number,
              stand_name: stand.name,
            },
          },
        );
        if (updErr) continue;

        await adminClient.from("staff_roles").upsert({
          user_id: existingUserId,
          role: "stand",
          stand_id: stand.id,
        });

        await adminClient
          .from("stands")
          .update({ access_password: password })
          .eq("id", stand.id);

        credentials.push({
          stand_id: stand.id,
          stand_number: stand.number,
          stand_name: stand.name,
          category: stand.category,
          email,
          password,
          status: "updated",
        });
      } else {
        const { data: created, error: createErr } =
          await adminClient.auth.admin.createUser({
            email,
            password,
            email_confirm: true,
            user_metadata: {
              stand_id: stand.id,
              stand_number: stand.number,
              stand_name: stand.name,
            },
          });

        if (createErr || !created?.user) continue;

        await adminClient.from("staff_roles").upsert({
          user_id: created.user.id,
          role: "stand",
          stand_id: stand.id,
        });

        await adminClient
          .from("stands")
          .update({ access_password: password })
          .eq("id", stand.id);

        credentials.push({
          stand_id: stand.id,
          stand_number: stand.number,
          stand_name: stand.name,
          category: stand.category,
          email,
          password,
          status: "created",
        });
      }
    }

    await adminClient.from("audit_log").insert({
      actor: callerId,
      action: "stand_users_provisioned",
      entity: "stand",
      entity_id: "batch",
      detail: { count: credentials.length },
    });

    return jsonResponse({
      ok: true,
      count: credentials.length,
      credentials,
    });
  } catch (err) {
    return jsonResponse(
      {
        ok: false,
        error: "internal_error",
        message: err instanceof Error ? err.message : "Error inesperado",
      },
      500,
    );
  }
});
