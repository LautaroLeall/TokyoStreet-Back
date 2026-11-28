# Puesta en Marcha — Backend Supabase (Producción)

Guía exacta para inicializar, verificar y operar el backend de **Tokyo Street — 3.ª Edición** en Supabase Cloud (**South America — São Paulo · `sa-east-1`**).

---

## 1. Infraestructura Oficial Activa

- **Supabase Project Ref:** `eppbynkygdbjqtrvnxyh`
- **Región:** South America (São Paulo · `sa-east-1`)
- **API URL:** `https://eppbynkygdbjqtrvnxyh.supabase.co`
- **Frontend Producción (Vercel):** `https://tokyo-street-3va.vercel.app`

---

## 2. Aplicar las 5 Migraciones SQL (En Orden Exacto)

Desde **Supabase Dashboard → SQL Editor → New query** (o con `npx supabase db push`), ejecutar en orden:

1. `supabase/migrations/20261109000001_schema_base.sql`
2. `supabase/migrations/20261109000002_participant_functions.sql`
3. `supabase/migrations/20261109000003_stand_functions.sql`
4. `supabase/migrations/20261109000004_org_functions.sql`
5. `supabase/migrations/20261109000005_security_rls.sql`

> Todas las migraciones son idempotentes y dejan la base en **0 stands, 0 participantes, 0 ganadores y 0 visitas**, sin datos mockeados.

---

## 3. Configuración Obligatoria de Authentication en Supabase

1. **Authentication → Sign In / Providers → Anonymous Sign-Ins:** activar **Allow anonymous sign-ins** y guardar _(obligatorio para `/pasaporte`)_.
2. **Authentication → URL Configuration:**
   - **Site URL:** `https://tokyo-street-3va.vercel.app`
   - **Redirect URLs:** `https://tokyo-street-3va.vercel.app/**` y `http://localhost:5173/**`

---

## 4. Crear Cuenta de Organización (`/org`)

1. En **Authentication → Users → Add user → Create new user**, crear el correo de organización (ej. `organizacion@tokyostreet.com.ar`) con **Auto Confirm User** marcado.
2. Ejecutar en el **SQL Editor**:

```sql
insert into public.staff_roles (user_id, role, stand_id)
select id, 'org', null
from auth.users
where email = 'organizacion@tokyostreet.com.ar'
on conflict (user_id) do update set role = 'org', stand_id = null;
```

---

## 5. Edge Function `admin-create-stand-users`

Permite crear/actualizar usuarios `standXX@tokyostreet.com.ar` y contraseñas directamente desde `/org` (botón **Accesos** o formulario **Nuevo / Editar Stand**).

### Despliegue por CLI (o manual desde Supabase Dashboard)

```bash
cd Backend
npx supabase login
npx supabase link --project-ref eppbynkygdbjqtrvnxyh
npx supabase functions deploy admin-create-stand-users --no-verify-jwt
```

---

## 6. Verificación Rápida de Salud (Smoke Test)

1. `GET https://eppbynkygdbjqtrvnxyh.supabase.co/auth/v1/settings` (con header `apikey`) debe devolver `"anonymous_users": true`.
2. `POST https://eppbynkygdbjqtrvnxyh.supabase.co/rest/v1/rpc/get_public_status` debe devolver `HTTP 200` con `"ok": true`.
3. `GET https://eppbynkygdbjqtrvnxyh.supabase.co/rest/v1/participants?select=*` debe devolver `HTTP 404` o bloqueado (RLS activo).
4. `POST https://eppbynkygdbjqtrvnxyh.supabase.co/functions/v1/admin-create-stand-users` sin sesión `org` debe devolver `HTTP 401` con `{"ok":false,"error":"invalid_token"}` y header `x-sb-edge-region: sa-east-1`.
