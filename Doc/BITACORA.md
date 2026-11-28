# Bitácora de Desarrollo — Backend Tokyo Street

Registro cronológico de inicialización, migraciones SQL, políticas de seguridad, Edge Functions y pruebas del servidor.

---

## [2026-11-20] — Puesta en Producción Real (Supabase São Paulo), 0% Datos Mockeados y Analítica en Vivo

- **Infraestructura de Producción (`South America — São Paulo · sa-east-1`)**:
  - Vinculación definitiva de `Backend/.env` (gitignored) y `supabase/config.toml` al proyecto `eppbynkygdbjqtrvnxyh` (`https://eppbynkygdbjqtrvnxyh.supabase.co`) y al dominio productivo en Vercel (`https://tokyo-street-3va.vercel.app`).
  - Eliminación definitiva de `supabase/seed.sql`: la base arranca limpia (`0 stands`, `0 participantes`, `0 ganadores`, `0 visitas`) para crear todo desde `/org`.
- **Nuevas Reglas de Negocio y Analítica en Tiempo Real**:
  - **Tabla `public.site_visits` + RPC `track_site_visit`** (`0001`, `0002`, `0004`, `0005`): contador real de ingresos por canal (`instagram`, `whatsapp`, `share`, `direct`) y por sección (`home`, `entradas`, `concursos`, `stands`, `invitados`, `pasaporte`, `panel_stand`, `panel_org`), consultado en tiempo real dentro de `org_get_dashboard()`.
  - **Soporte hasta 500 stands:** actualización de `stands.number`, `org_upsert_stand`, `org_import_stands` y la Edge Function `admin-create-stand-users` para soportar más de 70 puestos (rango `1..500`), agregando `access_email` en `org_list_stands()` y soporte `custom_password` en la Edge Function.
  - **Cierre automático al alcanzar el cupo real:** `_credit_stamp` y `org_mark_delivered` contabilizan contra `prize_cap` únicamente a los ganadores confirmados/entregados (`status = 'delivered'`). Al validar el último premio disponible en `/org`, el servidor cambia automáticamente `event_settings.game_status = 'closed'` y lo comunica en tiempo real a `/stand` vía `stand_check_token` y `stand_get_summary`.
  - **Validaciones estrictas en servidor (`0002`, `0003`, `0004`, `0005`):** validación de nombre real (≥ 2 palabras, solo letras), DNI (7–9 dígitos sin secuencias falsas) y WhatsApp argentino en `register_participant`; diferenciación exacta entre `code_expired` e `invalid_code` en `stand_credit_by_code`; bloqueo de generación de PIN y acreditación cuando el usuario ya completó 15 sellos (`passport_already_complete`) o se completó el cupo (`prize_cap_reached`); limpieza automática de `qr_tokens` y `numeric_codes` al cerrar el juego; columna `stands.access_password` restringida solo a `org`; y permisos explícitos de `service_role` para la Edge Function `admin-create-stand-users`.
- **Correcciones SQL Críticas en `20261109000004_org_functions.sql` y Verificación en Vivo**:
  - Corregido error PostgreSQL `42803` (agregado anidado en `org_list_stands`) mediante subconsulta `from (...) sub`.
  - Corregido `limit/offset` fuera de `jsonb_agg` en `org_list_tokens` y `org_list_winners`.
  - Cambiado `org_verify_ticket` de `stable` a `volatile` para permitir su llamada a `_audit()`.
  - **Smoke test en producción verificado:** las 5 migraciones ejecutadas en `eppbynkygdbjqtrvnxyh`, `get_public_status` `200 OK`, `anonymous_users: true`, RLS bloqueando acceso directo en tablas y Edge Function `admin-create-stand-users` operando en `sa-east-1` (`~87 ms`).

---

## [2026-11-15] — Modularización y Simplificación Integral de Migraciones SQL (< 300 líneas por archivo)

- **División Modular por Dominio de Negocio (`supabase/migrations/`)**:
  - Se reemplazó el archivo monolítico de funciones por **3 migraciones especializadas y desacopladas**, manteniendo **todos los archivos del repositorio por debajo de las 300 líneas**:
    1. `20261109000001_schema_base.sql` (153 líneas): Extensiones, enums, 10 tablas e índices.
    2. `20261109000002_participant_functions.sql` (268 líneas): Helpers internos reutilizables (`is_org`, `my_stand_id`, `_require_org`, `_require_stand`, `_audit`, `_gen_ticket_code`, `_mask_dni`, `_token_status`, `_progress`) y RPCs de `/pasaporte` (`get_public_status`, `register_participant`, `recover_session`, `get_my_passport`, `participant_generate_code`).
    3. `20261109000003_stand_functions.sql` (248 líneas): Núcleo transaccional `_credit_stamp` (con `FOR UPDATE`), canje `redeem_qr` (`/s/:token`) y RPCs del panel `/stand` (`stand_generate_qr`, `stand_check_token`, `stand_credit_by_code`, `stand_get_summary`).
    4. `20261109000004_org_functions.sql` (267 líneas): Las 11 RPCs administrativas del panel `/org` simplificadas mediante `_require_org()` y `_token_status()`.
    5. `20261109000005_security_rls.sql` (167 líneas): Políticas RLS forzadas (`FORCE ROW LEVEL SECURITY`), revocación de helpers internos y `GRANT EXECUTE` explícitos.
- **Limpieza de Archivos Redundantes**:
  - Eliminación de placeholders vacíos (`.gitkeep`) y unificación del índice documental en el `README.md` raíz.

---

## [2026-11-14] — Fase 2 (Épicas E3, E5 y E6): Blindaje RLS, Nuevas RPCs Operativas y Edge Function `admin-create-stand-users`

- **Seguridad y Blindaje RLS**:
  - Ajuste de firma en `REVOKE EXECUTE ON FUNCTION public._credit_stamp(uuid, int, uuid, text)` alineada con los 4 parámetros de acreditación.
  - Alineación de políticas RLS en `participants`, `stamps`, `winners` y `numeric_codes` utilizando `auth_user_id = auth.uid()`, garantizando aislamiento estricto de sesión anónima.
  - Permisos `GRANT EXECUTE` añadidos para `stand_check_token` y `org_import_stands`.
- **Nuevas Funciones RPC Operativas**:
  - `stand_check_token(p_token text)`: Permite al panel `/stand` consultar cada 3.5 s si el QR activo ya fue consumido (`used`), venció (`expired`) o fue revocado (`revoked`), disparando el aviso `"✔ Sello acreditado"`.
  - `org_import_stands(p_rows jsonb)`: Permite importar o actualizar masivamente el catálogo de hasta 70 stands desde un CSV en `/org`.
  - Inclusión del campo `whatsapp` en `org_list_winners` para facilitar la exportación CSV desde organización.
- **Edge Function Administrativa (`supabase/functions/admin-create-stand-users/index.ts` — Épica E6-5)**:
  - Verificación de JWT del invocador y comprobación obligatoria de rol `'org'` en `public.staff_roles`.
  - Aprovisionamiento en lote (`provision_batch`) y restablecimiento de contraseñas para hasta 70 cuentas de stands (`stand01@tokyostreet.com.ar` … `stand70@tokyostreet.com.ar`) con contraseñas legibles (`TS3-XXXXXXXX`).
  - Soporte para revocación inmediata de acceso (`revoke_access`) y registro inmutable en `audit_log`.

---

## [2026-11-09] — Fase 2 (Épica E3): Esquema Base, Concurrencia FOR UPDATE y Seed de 70 Stands

- **Esquema Relacional (`20261109000001_schema_base.sql`)**:
  - Extensión `pgcrypto` y enums `stand_status` (`active`, `disabled`), `game_status` (`paused`, `open`, `closed`), `ticket_status` (`pending`, `delivered`).
  - Creación de las 10 tablas (`event_settings`, `stands`, `staff_roles`, `participants`, `qr_tokens`, `numeric_codes`, `stamps`, `winners`, `attempts`, `audit_log`) e índices de alto rendimiento.
- **Lógica Transaccional y Semilla (`seed.sql`)**:
  - Bloqueo transaccional `select * from public.event_settings where id = 1 for update` al sellar el sello número 15 para evitar condiciones de carrera sobre `prize_cap`.
  - Carga inicial de los 70 stands oficiales distribuidos por rubro, incluyendo el Stand 70 ("Tokyo Street Centro de Informes & Sello Bonus").

---

## [2026-11-07] — Fase 1 (Épica E0): Inicialización y Estructura Base

- **Separación de repositorios**: Inicialización limpia de `Backend/` (`https://github.com/LautaroLeall/TokyoStreet-Back.git`, rama `LautyGod`) independiente de `Frontend/`.
- **Blindaje de secretos y CLI (`supabase/config.toml`)**: Exclusión estricta de `.env*` en `.gitignore`, habilitación de `enable_anonymous_sign_ins = true` y desactivación de `enable_signup` libre para cuentas de staff.

---

## [2026-11-21] — Suite Integral de Tests Automatizados del Backend (PostgreSQL Real + RLS + Edge Function)

- **Entorno aislado de PostgreSQL real (`@electric-sql/pglite` + `pgcrypto` + `vitest`)**:
  - Creación de `package.json`, `vitest.config.mjs` y `tests/helpers/pgTestHarness.js` que levanta un PostgreSQL real en memoria, crea el esquema `auth`/`extensions` y los roles `anon`/`authenticated`/`service_role`, y aplica verbatim las 5 migraciones oficiales sin tocar producción ni requerir Docker.
- **5 suites completas (`30/30` tests en verde en ~6 s)**:
  - `01_static_and_contract.test.js`: auditoría de 11 tablas con `ENABLE/FORCE RLS`, `set search_path` en cada `SECURITY DEFINER`, revocación de los 10 helpers internos, grants de `service_role`, no exposición de `access_password` y verificación 1-a-1 de todas las RPCs llamadas por `Frontend/src/services/`.
  - `02_security_rls_and_grants.test.js`: verificación real de `42501 permission denied` en acceso directo a las 11 tablas y 10 helpers, bloqueo por rol (`anon`, `participante`, `stand`, `org`), permisos de `service_role` y constraints SQL.
  - `03_participant_and_stand_rpcs.test.js`: cobertura integral de `track_site_visit`, `get_public_status`, `register_participant`, `recover_session` (normalización WhatsApp + rate limit), `get_my_passport`, `participant_generate_code`, `stand_generate_qr` (SHA-256, `too_fast`, `superseded`), `stand_check_token`, `redeem_qr` (idempotencia + anti-fraude), `stand_credit_by_code` (rate limit) y `stand_get_summary`.
  - `04_winners_cap_and_org_rpcs.test.js`: cobertura de las 11 RPCs `org_*`, escenario de 1 ganador (`prize_cap = 1`, bloqueo post-15/15, autocierre y revocación masiva de QRs/PINs), escenario de 2 ganadores con 3 finalistas compitiendo en Mesa, protección contra baja de cupo (`cap_below_issued_tickets`) y métricas completas de `org_get_dashboard`.
  - `05_edge_function_admin_users.test.js`: ejecución real de `supabase/functions/admin-create-stand-users/index.ts` contra PGlite `service_role` validando CORS `OPTIONS`, `500 missing_env_vars`, `401`, `403`, `provision_batch` (alta, `custom_password`, filtro `only_active` / `stand_numbers`), `revoke_access` y re-aprovisionamiento con sincronización de `stands.access_password` y `audit_log`.
