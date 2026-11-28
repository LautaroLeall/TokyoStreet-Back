# Tokyo Street 3.ª Edición — Backend (Supabase + PostgreSQL)

Repositorio oficial de base de datos PostgreSQL, funciones RPC atómicas (`SECURITY DEFINER`), políticas Row Level Security (RLS) de acceso cero directo, analítica de visitas en tiempo real y Edge Functions para **Tokyo Street — 3.ª edición** (domingo 13 de diciembre de 2026, Club Sportivo Floresta — San Miguel de Tucumán).

- **Proyecto Supabase (Producción):** South America (São Paulo · `sa-east-1`) — `eppbynkygdbjqtrvnxyh`
- **Frontend en Producción (Vercel):** `https://tokyo-street-3va.vercel.app`
- **Repositorio Frontend:** `https://github.com/LautaroLeall/TokyoStreet-Front`
- **Repositorio Backend:** `https://github.com/LautaroLeall/TokyoStreet-Back`

---

## Características de Producción

- **0 datos mockeados o semilla falsa:** la base arranca limpia (`0 stands`, `0 participantes`, `0 ganadores`, `0 visitas`) lista para cargar el catálogo real desde `/org` (individualmente o por CSV masivo).
- **Escalabilidad de stands:** soporte nativo para más de 70 puestos (hasta `500` stands) con estado independiente `active` (_Participa_) / `disabled` (_No juega_).
- **Control de cupo con cierre automático:** los ganadores oficiales se contabilizan al validarse en mesa (`/org`), cerrando el juego automáticamente al confirmar el ganador N.º `prize_cap` y comunicándolo en tiempo real a todos los paneles `/stand`.
- **Contador real de tráfico web (`site_visits`):** registra cada ingreso en tiempo real por canal (`instagram`, `whatsapp`, `share`, `direct`) y por sección (`home`, `entradas`, `concursos`, `stands`, `invitados`, `pasaporte`, `panel_stand`, `panel_org`) visible en vivo desde `/org`.
- **Seguridad Zero-Direct-Access:** `FORCE ROW LEVEL SECURITY` en las 11 tablas; todo el acceso ocurre vía funciones `SECURITY DEFINER` con validación explícita de rol.
- **Aprovisionamiento automático de credenciales:** Edge Function `admin-create-stand-users` en São Paulo (`sa-east-1`) para crear/resetear usuarios `standXX@tokyostreet.com.ar` y revocar sesiones.

---

## Estructura del Repositorio

```text
Backend/
├── Doc/
│   ├── BITACORA.md                             # Registro cronológico de avances y migraciones
│   ├── ESQUEMA_BD.md                           # Modelo relacional (11 tablas) y contrato de funciones RPC
│   ├── POLITICAS_RLS.md                        # Matriz de aislamiento y seguridad cero-acceso-directo
│   └── PUESTA_EN_MARCHA.md                     # Guía de despliegue en Supabase Cloud y Edge Functions
├── supabase/
│   ├── config.toml                             # Configuración de Supabase CLI (project_id, site_url, anonymous auth)
│   ├── functions/
│   │   ├── deno.json                           # Configuración de runtime Deno
│   │   └── admin-create-stand-users/index.ts   # Edge Function para crear/resetear accesos de stands (1..500)
│   └── migrations/
│       ├── 20261109000001_schema_base.sql           # 11 tablas (incluye site_visits), enums, constraints e índices
│       ├── 20261109000002_participant_functions.sql # Helpers, track_site_visit y RPCs de /pasaporte
│       ├── 20261109000003_stand_functions.sql       # Núcleo FOR UPDATE (_credit_stamp), /s/:token y /stand
│       ├── 20261109000004_org_functions.sql         # 11 RPCs administrativas de /org (Mesa, Control, Stands, Ganadores)
│       └── 20261109000005_security_rls.sql          # FORCE ROW LEVEL SECURITY en 11 tablas y GRANTs quirúrgicos
├── tests/
│   ├── helpers/                                # Harness PostgreSQL real (PGlite + pgcrypto) y stub Auth para Edge Function
│   ├── 01_static_and_contract.test.js          # Auditoría estática SQL, RLS, search_path y contrato Front ↔ Back
│   ├── 02_security_rls_and_grants.test.js      # Pruebas reales de aislamiento por rol (anon, authenticated, stand, org, service_role)
│   ├── 03_participant_and_stand_rpcs.test.js   # Todas las RPCs de /pasaporte, /s/:token y /stand en PostgreSQL real
│   ├── 04_winners_cap_and_org_rpcs.test.js     # Todas las RPCs de /org, 1/2+ ganadores, límite dinámico y autocierre
│   └── 05_edge_function_admin_users.test.js    # Edge Function real admin-create-stand-users conectada a PGlite
├── package.json                                # Scripts de tests (`npm test`, `test:security`, `test:rpcs`, `test:edge`)
├── vitest.config.mjs                           # Configuración Vitest para Backend + Edge Function TypeScript
├── .env.example                                # Plantilla de variables de entorno (sin secretos)
└── .gitignore                                  # Exclusión estricta de .env*, node_modules/ y temporales
```

---

## Tests Automatizados (PostgreSQL Real en Memoria — 0 Impacto en Producción)

La suite corre las **5 migraciones reales sin modificar** sobre un motor **PostgreSQL real en memoria (`PGlite` + `pgcrypto`)** y ejecuta la Edge Function `admin-create-stand-users/index.ts` sin necesitar Docker ni tocar la base productiva:

```bash
cd Backend
npm install
npm test            # Ejecuta las 5 suites completas (30 tests en ~6 s)
npm run test:static # Auditoría estática SQL + contrato Front ↔ Back
npm run test:security # RLS, permisos por rol y constraints en PostgreSQL real
npm run test:rpcs   # Las 22 RPCs + escenarios de 1 y 2+ ganadores y autocierre
npm run test:edge   # Edge Function admin-create-stand-users (401/403/batch/revoke)
```

---

## Índice de Documentación Técnica

- [`Doc/ESQUEMA_BD.md`](./Doc/ESQUEMA_BD.md): Modelo relacional de las 11 tablas y contrato de funciones RPC por migración.
- [`Doc/POLITICAS_RLS.md`](./Doc/POLITICAS_RLS.md): Reglas Row Level Security, aislamiento de datos personales y matriz de permisos por rol.
- [`Doc/PUESTA_EN_MARCHA.md`](./Doc/PUESTA_EN_MARCHA.md): Pasos exactos para aplicar las 5 migraciones, activar Auth anónimo, crear usuarios `org` y desplegar la Edge Function.
- [`Doc/BITACORA.md`](./Doc/BITACORA.md): Registro cronológico de evolución, correcciones SQL y despliegue a producción.
