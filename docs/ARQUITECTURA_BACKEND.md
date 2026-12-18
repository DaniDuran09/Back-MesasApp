# Arquitectura del Backend y Módulos

Especificación arquitectónica del backend de **SillitasApp**, basada en *SillitasApp — Documento de Planeación y Arquitectura (v1.0)*.

---

## 1. Principios y decisiones técnicas

1. **Monolito modular en Node.js + TypeScript:** Alta cohesión por dominio, tipado estricto de punta a punta y baja latencia de respuesta para webhooks de Meta (`< 500 ms`), evitando la complejidad operativa de microservicios en el MVP.
2. **Arquitectura multi-tenant desde el día cero:** Base de datos PostgreSQL unificada con aislamiento lógico estricto mediante columna `tenant_id` obligatoria y **Row-Level Security (RLS)** a nivel de motor.
3. **Sin Redis en el MVP:** Se usa **`pg-boss`** sobre PostgreSQL 16+ para colas asíncronas, debounce de mensajes de WhatsApp, expiración de pre-reservas, recordatorios preventivos y reintentos.
4. **"La IA conversa; el backend decide":** El LLM nunca calcula precios, aplica descuentos por cuenta propia ni confirma pedidos. Toda regla matemática, validación de stock y mutación ocurre en el backend vía *Tool Calling* estructurado (sin protocolos experimentales como MCP en MVP).
5. **Pre-reserva con confirmación administrativa:** La IA únicamente genera pre-reservas temporales (`pre_reserved` con `expires_at`); el administrador confirma manualmente tras validar el anticipo fuera de la plataforma (sin pasarelas de pago en MVP).
6. **Subida directa de binarios a Object Storage:** El backend nunca recibe ni proxea imágenes pesadas de la app móvil; únicamente emite **Presigned URLs** hacia Cloudflare R2 o AWS S3.

---

## 2. Diagrama estructural del sistema

```mermaid
flowchart TD
    Cliente["Cliente Final (WhatsApp)"] -->|Mensajes / Ubicación| Meta["Meta WhatsApp Cloud API"]
    Meta -->|HTTPS Webhook POST| Webhook["Webhook Router\n(HMAC SHA-256, deduplicación wamid, debounce)"]
    Webhook <--> LLM["Adaptador LLM Agnóstico\n(Haiku / GPT-4o mini / Gemini Flash)\nTool Calling determinista"]

    subgraph Backend["Backend SillitasApp (Node.js + TypeScript — Monolito Modular)"]
        Webhook --> Modulos["Módulos de Dominio\ntenants | auth | catalog | inventory | pricing | orders | storage | notifications"]
        LLM --> Modulos
        Modulos --> PG["PostgreSQL 16+\n(RLS + Transacciones FOR UPDATE)"]
        Modulos --> Boss["Cola de Tareas (pg-boss)\n(Debounce, expiraciones, reintentos)"]
    end

    App["App Móvil (React Native / Expo)\nAdmin / Empleado + Outbox offline"] <-->|REST API / JWT| Backend
    App -->|PUT / GET Presigned URLs| Storage["Cloudflare R2 / AWS S3\n(Evidencias privadas)"]
    Backend -->|Genera Presigned URLs| Storage
    Backend -->|Push FCM / APNs| Push["Dispositivos Admin / Empleado"]
```

---

## 3. Componentes tecnológicos objetivo

| Componente | Tecnología seleccionada | Rol y justificación |
| :--- | :--- | :--- |
| **Backend Core** | Node.js 22+ con TypeScript (**Fastify** o **Express** estructurado) | API REST para la app móvil, receptor de webhooks de Meta y orquestador de dominio. |
| **ORM / Acceso a datos** | Prisma + driver `pg` | Migraciones versionadas, tipado seguro y transacciones interactivas para RLS y `FOR UPDATE`. |
| **Base de Datos** | PostgreSQL 16+ (18 en local) | Integridad ACID, soporte nativo de RLS, bloqueos pesimistas y rangos temporales. |
| **Cola de Procesamiento** | `pg-boss` (sobre PostgreSQL) | Debounce de mensajes, cron de expiración de pre-reservas, alertas preventivas y reintentos. |
| **Inteligencia Artificial** | Adaptador Agnóstico LLM (Anthropic / OpenAI / Google) | Permite alternar entre Claude 3.5 Haiku, GPT-4o mini o Gemini Flash sin tocar lógica de negocio. |
| **Almacenamiento Objetos** | Cloudflare R2 o AWS S3 | Buckets privados para evidencias de entrega/recolección/daños con Presigned URLs (cero egress en R2). |
| **Notificaciones Push** | Firebase Cloud Messaging (FCM) + APNs | Alertas en tiempo real de nuevas pre-reservas, avisos de vencimiento y asignación de rutas. |
| **Observabilidad** | Sentry + logs estructurados | Monitoreo de excepciones sin exponer tokens ni datos sensibles en logs. |

---

## 4. Los 10 módulos del monolito modular

1. **`tenants`**: Aislamiento multi-inquilino, credenciales de negocio, configuración de WABA/Phone Number ID, horarios de atención, zona horaria y topes de consumo LLM.
2. **`auth`**: Autenticación de operadores vía JWT, contraseñas con **Argon2id**, control de acceso basado en roles (**RBAC**: `superadmin`, `admin`, `employee`) y sesiones móviles.
3. **`catalog`**: Artículos base, categorías, paquetes promocionales y tiempos requeridos de mantenimiento (`buffer_hours`).
4. **`inventory`**: Motor de disponibilidad por rangos de fechas, bloqueo pesimista de stock, control de mermas (`damaged_qty`, `missing_qty`) y auditoría (`inventory_logs`).
5. **`pricing`**: Motor matemático determinista: costos base por jornada de 24h, tarifa decreciente por días adicionales, zonas de flete y recargos por maniobras.
6. **`orders`**: Ciclo de vida y máquina de estados de pedidos, solicitudes de modificación de pedidos confirmados y bitácora de auditoría (`audit_logs`).
7. **`whatsapp`**: Verificación criptográfica de webhooks (`X-Hub-Signature-256`), deduplicación por `wamid`, debounce con `pg-boss`, control de ventana de 24h y despacho de texto libre o plantillas de utilidad.
8. **`ai-assistant`**: Inyección de contexto compacto, ejecución segura de las 7 *tools* con `idempotency_key`, registro de consumo de tokens/costo y escalado a humano.
9. **`notifications`**: Despacho de notificaciones push (FCM/APNs) ante nuevas pre-reservas, vencimientos próximos (30–60 min antes), escalados a humano y asignación de rutas.
10. **`storage`**: Emisión de Presigned URLs de subida (`PUT`, 15 min) y lectura (`GET`, 30 min) para evidencias fotográficas en R2/S3.

---

## 5. Estructura de carpetas sugerida (`src/`)

Esta estructura sirve como guía al comenzar a implementar los módulos (actualmente el repo solo contiene `src/index.ts`):

```text
src/
├── index.ts                 # Bootstrap del servidor HTTP y workers de pg-boss
├── config/                  # Validación de env (Zod), constantes y logger
├── shared/
│   ├── db/                  # Cliente Prisma, helper de transacción con RLS (SET LOCAL)
│   ├── queue/               # Inicialización y registro de jobs en pg-boss
│   ├── crypto/              # Cifrado AES-256-GCM para tokens en reposo y hashes
│   ├── errors/              # Errores de dominio y mapeo HTTP
│   └── middlewares/         # Auth JWT, RBAC, contexto tenant_id, raw-body webhook
└── modules/
    ├── tenants/
    ├── auth/
    ├── catalog/
    ├── inventory/
    ├── pricing/
    ├── orders/
    ├── whatsapp/
    ├── ai-assistant/
    ├── notifications/
    └── storage/
```

---

## 6. Alcance Backend: MVP vs. Post-MVP

| Dominio | Incluido en MVP (Fases 0 a 5) | Fuera de MVP (Fase 6+) |
| :--- | :--- | :--- |
| **Multi-tenancy** | RLS en PostgreSQL, aislamiento estricto por `tenant_id`, alta asistida por script/API interna. | Autoservicio web con Meta Embedded Signup v4, cobro recurrente SaaS (Stripe Billing) y panel Superadmin web. |
| **WhatsApp** | WhatsApp Cloud API oficial (WABA asistida en piloto), webhooks, debounce y plantillas de utilidad. | Migración masiva automatizada vía Embedded Signup v4. |
| **IA** | Tool calling agnóstico, debounce, idempotencia y tope mensual de tokens por tenant. | Memoria vectorial compleja, protocolo MCP, negociación autónoma de precios. |
| **Pedidos y Pagos** | Máquina de estados completa, cálculo determinista, fletes por zona fija y expiración automática. | Pasarelas de pago (Stripe/Mercado Pago), dispersión bancaria y depósitos automatizados. |
| **Roles** | `superadmin`, `admin`, `employee` (cliente final sin cuenta, identificado por `wa_id`). | Rol intermedio `Encargado`. |
| **Inventario** | Rangos temporales `[blocked_from, blocked_until]`, bloqueo `FOR UPDATE`, mermas/faltantes. | Subalquiler entre proveedores externos, QR/RFID masivo. |
