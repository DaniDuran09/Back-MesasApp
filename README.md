# SillitasApp — Backend

Backend SaaS **multi-tenant** construido con **Node.js + TypeScript** y **PostgreSQL 16+** para la plataforma **SillitasApp** (gestión operativa de negocios de renta de sillas, mesas y mobiliario para eventos), integrando API REST para la app móvil, motor transaccional de inventario por rangos de fechas, colas con `pg-boss`, **WhatsApp Cloud API** y asistente de **IA con Tool Calling determinista**.

> **Estado actual:** Backend funcional en **entorno de pruebas cerrado (\$0 USD)** con **Fastify + Prisma 7 + PostgreSQL 18 (RLS) + `pg-boss` + Swagger UI (`/docs`)**, listo para integrarse con la app móvil y migrar a producción solo cambiando variables de entorno.

---

## Instalación y arranque rápido

### 1. Prerrequisitos

Antes de instalar el proyecto, verifica que tienes instalado:

- **Node.js** `>= 22.0.0` (LTS) y **npm** (`node -v && npm -v`)
- **Git** (`git --version`)
- **Docker Desktop** (o PostgreSQL 16+ local) para levantar la base de datos de desarrollo

### 2. Clonar el repositorio

```bash
git clone https://github.com/DaniDuran09/Back-MesasApp.git
cd Back-MesasApp
```

### 3. Instalar dependencias *(paso obligatorio)*

```bash
npm install
```

> Este paso instala únicamente la base actualizada de TypeScript y tooling de ejecución (`typescript`, `tsx`, `@types/node`, `rimraf`), dejando el proyecto limpio para agregar Prisma y el resto de dependencias por fase.

### 4. Configurar variables de entorno y PostgreSQL local

```bash
# Crear archivo local de entorno a partir de la plantilla
cp .env.example .env

# Levantar PostgreSQL (Docker Compose)
docker compose up -d
```

### 5. Ejecutar y verificar el proyecto

```bash
# Modo desarrollo con recarga automática (tsx watch)
npm run dev

# Verificar tipos de TypeScript (debe terminar sin errores)
npm run typecheck

# Compilar a JavaScript en dist/
npm run build

# Ejecutar la versión compilada
npm start
```

---

## Primer paso sugerido: comenzar con Prisma

Cuando estés listo para crear el nuevo esquema relacional multi-tenant (ver [Modelo de Datos y Concurrencia](./docs/MODELO_DATOS_Y_CONCURRENCIA.md)):

```bash
# 1. Instalar Prisma CLI, cliente y driver/adapter de PostgreSQL
npm install @prisma/client @prisma/adapter-pg pg
npm install -D prisma @types/pg

# 2. Inicializar Prisma con PostgreSQL
npx prisma init --datasource-provider postgresql
```

> **Nota sobre RLS:** Prisma gestionará las tablas y migraciones SQL en `prisma/migrations/`, donde también se deberán agregar las políticas nativas de **PostgreSQL Row-Level Security (RLS)** y la inyección de `SET LOCAL app.current_tenant_id` en cada transacción.

---

## Stack base ya incluido

| Tecnología | Versión en `package.json` | Uso |
| :--- | :--- | :--- |
| **Node.js** | `>= 22.0.0` (ESM `"type": "module"`) | Runtime principal del servidor |
| **TypeScript** | `^7.1.2` | Tipado estricto (`tsconfig.json` con `nodenext`) |
| **tsx** | `^4.23.16` | Ejecución y recarga en desarrollo (`npm run dev`) |
| **@types/node** | `^26.6.12` | Definiciones de tipos para Node.js |
| **rimraf** | `^6.1.5` | Limpieza multiplataforma de `dist/` al compilar |
| **PostgreSQL** | `18` (`docker-compose.yml`) | Base de datos local lista para Prisma, RLS y `pg-boss` |

---

## Documentación técnica (Backend)

Toda la especificación arquitectónica y funcional derivada de *SillitasApp — Documento de Planeación y Arquitectura (v1.0)* está organizada en [`docs/`](./docs):

| Documento | Contenido |
| :--- | :--- |
| **[Guía de API para Frontend](./docs/API_FRONTEND.md)** | **Empieza aquí si eres de Frontend:** arranque rápido, usuarios de prueba, endpoints con payloads JSON, flujo de Presigned URLs, Outbox y códigos de error. |
| **[Colección Postman / Thunder Client](./docs/SillitasApp.postman_collection.json)** | Colección importable con variables automáticas (`accessToken`, `orderId`, `productId`, etc.) para probar toda la API en 1 clic. *(También disponible Swagger UI en `http://localhost:3000/docs`)*. |
| [Arquitectura del Backend y Módulos](./docs/ARQUITECTURA_BACKEND.md) | Diagrama general, monolito modular (10 módulos), stack objetivo, estructura de carpetas sugerida y alcance MVP vs. Post-MVP. |
| [Modelo de Datos, Inventario y Concurrencia](./docs/MODELO_DATOS_Y_CONCURRENCIA.md) | Multi-tenancy con RLS, catálogo de entidades, máquina de estados del pedido, disponibilidad por rangos `[blocked_from, blocked_until]`, bloqueo `FOR UPDATE` y motor de precios. |
| [WhatsApp Cloud API, Asistente de IA y Colas](./docs/WHATSAPP_IA_Y_COLAS.md) | Webhooks firmados (`X-Hub-Signature-256`), deduplicación por `wamid`, debounce con `pg-boss`, adaptador LLM agnóstico, las 7 tools y reglas de idempotencia/seguridad. |
| [Seguridad, Plan de Desarrollo y Pruebas](./docs/SEGURIDAD_PLAN_Y_PRUEBAS.md) | Cifrado, Presigned URLs (R2/S3), cumplimiento LFPDPPP/ARCO, fases del backend (Fases 0 a 6), matriz de pruebas críticas (`TC-01`–`TC-10`) y checklist de arranque. |

---

## Dependencias recomendadas por fase *(para instalar conforme se avance)*

No están instaladas aún para mantener el repositorio limpio:

- **Fase 1 (Núcleo, DB y Auth):**
  - Framework HTTP: `fastify` (o `express` + `cors` + `helmet`)
  - Base de datos: `prisma`, `@prisma/client`, `@prisma/adapter-pg`, `pg`
  - Validación y seguridad: `zod`, `argon2` (Argon2id), `jsonwebtoken` (o `jose`), `dotenv`
  - Observabilidad: `@sentry/node`, `pino`
  - Pruebas: `vitest` (o `node:test`)
- **Fase 2 (WhatsApp, IA y Colas):**
  - Colas sobre PostgreSQL: `pg-boss` (elimina la necesidad de Redis en MVP)
  - SDKs LLM (detrás del adaptador agnóstico): `@anthropic-ai/sdk`, `openai` y/o `@google/genai`
- **Fase 3 (Storage y Push para App Móvil):**
  - Evidencias con Presigned URLs: `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner` (compatible con Cloudflare R2 y AWS S3)
  - Notificaciones Push: `firebase-admin` (FCM / APNs)

---

## Estructura actual del repositorio

```text
Back-MesasApp/
├── docs/
│   ├── ARQUITECTURA_BACKEND.md
│   ├── MODELO_DATOS_Y_CONCURRENCIA.md
│   ├── SEGURIDAD_PLAN_Y_PRUEBAS.md
│   └── WHATSAPP_IA_Y_COLAS.md
├── src/
│   └── index.ts             # Punto de entrada limpio de Node.js + TypeScript
├── .env.example             # Plantilla de variables de entorno por fase
├── .gitignore
├── docker-compose.yml       # PostgreSQL 18 para desarrollo local
├── package.json
├── package-lock.json
├── README.md
└── tsconfig.json
```

---

## Repositorio relacionado

- **App Móvil (React Native + Expo):** `MesasApp` — consume la API REST con JWT/RBAC, sube evidencias directamente a R2/S3 vía Presigned URLs y sincroniza su *Outbox* offline con `client_mutation_id`.
