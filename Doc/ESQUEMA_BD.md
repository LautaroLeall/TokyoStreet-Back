# Esquema de Base de Datos y Contrato RPC — Tokyo Street

Modelo relacional y contrato operativo de producción en PostgreSQL (Supabase · región South America — São Paulo). Todas las migraciones en `supabase/migrations/` son **100% idempotentes** y arrancan **sin datos falsos ni semillas de ejemplo** (excepto la fila única obligatoria `event_settings.id = 1`).

---

## 1. Tablas del Esquema `public` (`20261109000001_schema_base.sql`)

| #   | Tabla            | Rol en el sistema                                                                                                                                  | Restricciones clave                                                                                                                                                |
| --- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | `event_settings` | Fila única (`id = 1`) con cupo (`prize_cap`), objetivo (`stamps_target = 15`), estado (`paused`/`open`/`closed`) y TTLs (`qr = 75s`, `code = 60s`) | `CHECK (id = 1)`, bloqueo `FOR UPDATE` en acreditación y entrega                                                                                                   |
| 2   | `stands`         | Catálogo real de puestos del festival (escalable hasta **500** stands; inicia en `0`)                                                              | `number UNIQUE CHECK (1..500)`, `access_password` (solo visible a `org`), estado `active` / `disabled`                                                             |
| 3   | `staff_roles`    | Vínculo `auth.users` → rol (`org` o `stand`)                                                                                                       | `CHECK ((role = 'stand') = (stand_id IS NOT NULL))`                                                                                                                |
| 4   | `participants`   | Asistentes registrados en el Pasaporte Digital (inicia en `0`)                                                                                     | `dni UNIQUE CHECK ('^[0-9]{7,9}$')`, `auth_user_id UNIQUE`, `whatsapp_norm` generado                                                                               |
| 5   | `qr_tokens`      | Tokens dinámicos de un solo uso emitidos por stands                                                                                                | Guarda únicamente `token_hash` (SHA-256), nunca el token crudo                                                                                                     |
| 6   | `numeric_codes`  | Códigos PIN temporales de 6 dígitos (contingencia sin cámara)                                                                                      | Índice parcial `UNIQUE (code) WHERE used_at IS NULL`                                                                                                               |
| 7   | `stamps`         | Sellos acreditados por participante y stand                                                                                                        | `UNIQUE (participant_id, stand_id)` (máximo 1 sello por puesto)                                                                                                    |
| 8   | `winners`        | Tickets emitidos al completar 15 sellos (`pending` → `delivered`)                                                                                  | `participant_id UNIQUE`, `ticket_code UNIQUE`, `position UNIQUE`                                                                                                   |
| 9   | `attempts`       | Control anti-fuerza bruta en recuperación de sesión y códigos PIN                                                                                  | Índice `(kind, key, at DESC)`                                                                                                                                      |
| 10  | `audit_log`      | Trazabilidad inmutable de acciones sensibles (entregas, cambios de cupo, accesos)                                                                  | Inserción exclusiva desde `_audit()`                                                                                                                               |
| 11  | `site_visits`    | Registro real de ingresos a la web en tiempo real (inicia en `0`)                                                                                  | `source` (`instagram`, `whatsapp`, `share`, `direct`), `section` (`home`, `entradas`, `concursos`, `stands`, `invitados`, `pasaporte`, `panel_stand`, `panel_org`) |

---

## 2. Arquitectura Modular de Funciones RPC

Todas las funciones devuelven `jsonb` con `{ ok: boolean, error?: string, ... }` y se ejecutan con `SECURITY DEFINER` y `SET search_path = public, extensions`:

### `20261109000002_participant_functions.sql` — Helpers, Analítica Pública y `/pasaporte`

- **Helpers internos (acceso revocado a clientes):** `is_org`, `my_stand_id`, `_require_org`, `_require_stand`, `_audit`, `_gen_ticket_code`, `_mask_dni`, `_token_status`, `_progress`.
- **RPCs públicas / participante:**
  - `track_site_visit(p_visitor_id, p_source, p_section)`: registra en `public.site_visits` cada ingreso/navegación en tiempo real (callable por `anon` y `authenticated`).
  - `get_public_status()`: devuelve `game_status`, `prize_cap`, `winners_confirmed` (`status = 'delivered'`), `winners_pending`, `remaining_prizes`, `cap_reached`, `stamps_target`, TTLs y `server_now`.
  - `register_participant(...)`: valida nombre real (≥ 2 palabras, sin dígitos ni símbolos), DNI argentino (7–9 dígitos, sin secuencias repetidas) y WhatsApp válido, asociando el registro a `auth.uid()`.
  - `recover_session(p_dni, p_whatsapp)`: recupera el pasaporte en otro dispositivo con rate-limiting (`attempts`).
  - `get_my_passport()`: devuelve titular (DNI enmascarado `***1234`), sellos detallados por stand, progreso y ticket ganador si aplica.
  - `participant_generate_code()`: genera un PIN temporal de 6 dígitos (60 s) si el juego está `open` y el cupo no se agotó.

### `20261109000003_stand_functions.sql` — Núcleo Transaccional y `/stand`

- **`_credit_stamp(p_participant_id, p_stand_id, p_token_id, p_method)`**:
  - Toma bloqueo `FOR UPDATE` sobre `event_settings (id = 1)`.
  - Valida que el juego esté `open`, que el stand esté `active` y que los ganadores ya confirmados (`status = 'delivered'`) no hayan alcanzado `prize_cap`.
  - Acredita el sello único `(participant_id, stand_id)` y, al alcanzar el sello N.º `stamps_target` (15), emite un ticket `TS-XXXX-XXXX` en estado `pending` para validación física con DNI en Mesa de Organización.
- **`redeem_qr(p_token)`**: canje idempotente de QR dinámico en `/s/:token`.
- **RPCs de Feriante (`stand`):**
  - `stand_generate_qr()`: revoca QR previo activo (`superseded`), genera nuevo token de 75 s y bloquea si `cap_reached` o `game_status != 'open'`.
  - `stand_check_token(p_token)`: devuelve estado del QR (`active`, `used`, `expired`, `revoked`) junto con el estado global en vivo (`game_status`, `cap_reached`, `winners_confirmed`, `prize_cap`, `stand_status`).
  - `stand_credit_by_code(p_code)`: acredita un sello desde PIN de 6 dígitos distinguiendo `invalid_code`, `code_expired` y `code_already_used`.
  - `stand_get_summary()`: devuelve métricas anónimas del puesto (sellos totales, participantes únicos, últimos 10 sellos sin PII) y estado global del cupo.

### `20261109000004_org_functions.sql` — Panel de Organización (`/org`)

- `org_get_dashboard()`: resumen global (`participants`, `stamps`, `total_stands`, `active_stands`, `tickets_pending`, `tickets_delivered`, `winners_confirmed`, `prize_cap`, `cap_reached`, `tokens`) + bloque `analytics` en vivo calculado desde `public.site_visits` (`total_visits`, `unique_visitors`, `by_source`, `by_section`, `last_visit_at`).
- `org_list_stands()`: lista todos los stands ordenados por `number`, con `stamps_count` y `access_email` (`standXX@tokyostreet.com.ar`).
- `org_upsert_stand(...)` y `org_import_stands(p_rows)`: alta/edición individual y carga masiva CSV de puestos (`1..500`).
- `org_set_stand_status(p_id, p_status)`: alterna `active` / `disabled` (_Participa / No juega_) al instante.
- `org_list_tokens(...)` y `org_revoke_token(p_id)`: auditoría y anulación de QRs activos.
- `org_list_winners(...)`: lista paginada con DNI enmascarado, WhatsApp, código y estado.
- `org_verify_ticket(p_code)`: revela DNI completo del titular para cotejo presencial en Mesa de Organización y registra auditoría.
- `org_mark_delivered(p_code)`: valida y entrega el premio bajo bloqueo `FOR UPDATE`. **Si `winners_confirmed >= prize_cap`, cierra automáticamente el juego (`game_status = 'closed'`)** y devuelve `auto_closed: true`.
- `org_update_settings(...)`: actualiza `game_status`, `prize_cap` (nunca menor a los ya entregados), TTLs o `stamps_target`, cerrando automáticamente si los ya entregados cubren el nuevo cupo.

### `20261109000005_security_rls.sql` y Edge Function

- `ENABLE` + `FORCE ROW LEVEL SECURITY` en las **11 tablas**, `REVOKE ALL` directo para `anon`/`authenticated` y `GRANT EXECUTE` quirúrgico sobre las RPCs expuestas.
- **Edge Function `supabase/functions/admin-create-stand-users`**: verifica JWT del usuario llamante y su rol `'org'` en `staff_roles`; permite crear/actualizar accesos `standXX@tokyostreet.com.ar` en lote (`provision_batch`), con contraseña personalizada (`custom_password`) o aleatoria segura (`TS3-XXXXXXXX`), y revocar accesos (`revoke_access`).
