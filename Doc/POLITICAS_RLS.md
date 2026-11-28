# Políticas RLS y Seguridad — Tokyo Street

## 1. Principio de Autoridad Única (Zero-Direct-Access)

1. **Cero acceso directo a tablas:** Las **11 tablas** del esquema `public` (`event_settings`, `stands`, `staff_roles`, `participants`, `qr_tokens`, `numeric_codes`, `stamps`, `winners`, `attempts`, `audit_log` y `site_visits`) tienen `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` y `REVOKE ALL` para los roles `anon` y `authenticated`. Ningún cliente puede ejecutar `SELECT`, `INSERT`, `UPDATE` ni `DELETE` directamente por PostgREST.
2. **Ejecución exclusiva vía RPC (`SECURITY DEFINER`):** Solo se otorga `GRANT EXECUTE` a las funciones de negocio expuestas en `20261109000005_security_rls.sql`, todas blindadas con `SET search_path = public, extensions`.
3. **Verificación explícita de rol en cada RPC:** Como las sesiones anónimas de Supabase Auth operan bajo el rol PostgreSQL `authenticated`, cada RPC administrativa o de stand valida internamente `is_org()` o `my_stand_id()`, y cada RPC de participante valida `participants.auth_user_id = auth.uid()`.

---

## 2. Matriz de Permisos por Rol

| Rol / Actor                                | Acceso permitido                                                                                                                                | Restricciones estrictas                                                                                                                          |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Público (`anon`)**                       | `get_public_status`, `track_site_visit`                                                                                                         | No puede leer `site_visits`, `stands`, `participants` ni `winners`.                                                                              |
| **Participante (`authenticated` anónimo)** | `get_public_status`, `track_site_visit`, `register_participant`, `recover_session`, `get_my_passport`, `participant_generate_code`, `redeem_qr` | Solo accede a su propio registro (`auth_user_id = auth.uid()`), con DNI enmascarado (`***1234`).                                                 |
| **Feriante (`/stand`, rol `stand`)**       | `stand_generate_qr`, `stand_check_token`, `stand_credit_by_code`, `stand_get_summary`                                                           | Nunca recibe nombre, DNI ni WhatsApp de ningún participante; solo métricas agregadas de su propio puesto.                                        |
| **Organización (`/org`, rol `org`)**       | Las 11 RPCs `org_*` + Edge Function `admin-create-stand-users`                                                                                  | Listados con DNI enmascarado por defecto; el DNI completo solo se revela al ejecutar `org_verify_ticket(code)`, dejando registro en `audit_log`. |

---

## 3. Gestión de Claves y Secretos

- **Frontend / Vercel:** Utiliza exclusivamente `VITE_SUPABASE_URL` y `VITE_SUPABASE_PUBLISHABLE_KEY` (`sb_publishable_...`), segura para el navegador gracias a RLS + RPCs.
- **Backend / Edge Functions:** `SUPABASE_SECRET_KEY` (`sb_secret_...`) y `SUPABASE_SERVICE_ROLE_KEY` viven únicamente en `Backend/.env` (excluido por `.gitignore`) y en los secretos de Supabase Edge Functions. Nunca se exponen en el cliente ni en el repositorio Git.
- **Protección de Edge Function `admin-create-stand-users`:** Aunque el gateway permita preflight CORS y llamadas con JWT moderno, la propia función valida el Bearer token vía `supabase.auth.getUser()` y verifica en `public.staff_roles` que `role === 'org'`, devolviendo `401 invalid_token` o `403 forbidden_not_org` ante cualquier otro intento.
