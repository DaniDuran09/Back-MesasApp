# Seguridad, Plan de Desarrollo y Pruebas (Backend)

Requisitos de seguridad, cumplimiento normativo (**LFPDPPP**), hoja de ruta por fases, cuentas requeridas y matriz de escenarios críticos de prueba para el backend de **SillitasApp**.

---

## 1. Seguridad, privacidad y cumplimiento

### 1.1 Aislamiento, autenticación y cifrado

- **PostgreSQL RLS obligatorio:** Ninguna consulta de negocio puede omitir el filtro de `tenant_id` (enforced a nivel motor con `app.current_tenant_id`).
- **Contraseñas:** Hash con **Argon2id** en `users.password_hash`.
- **Sesiones API móvil:** Tokens **JWT** firmados con control de acceso por roles (**RBAC**: `superadmin`, `admin`, `employee`).
- **Secretos de infraestructura:** Solo por variables de entorno en tiempo de ejecución; prohibido versionar credenciales en Git.
- **Tokens de terceros en reposo:** Tokens de Meta (WABA/System User) y llaves LLM cifrados en base de datos con **AES-256-GCM** usando una clave maestra rotable externa (`ENCRYPTION_MASTER_KEY`).
- **Transporte:** TLS 1.3 obligatorio en todos los endpoints externos (requisito de Meta para webhooks).

### 1.2 Evidencias con Presigned URLs (Cloudflare R2 / AWS S3)

Los binarios de fotos nunca pasan por Node.js:
1. La app móvil solicita al backend una URL de subida enviando extensión y tipo MIME validado.
2. El backend genera una **Presigned URL (`PUT`)** con vigencia máxima de **15 minutos**.
3. La app sube la imagen optimizada directamente al bucket privado y registra el `file_key` en el backend.
4. Para visualizar evidencias, el backend emite **Presigned URLs (`GET`)** con vigencia máxima de **30 minutos**.

### 1.3 Sincronización offline idempotente (Outbox de la app móvil)

- Los endpoints operativos que consume el **Outbox del Chofer** (checklists de carga/entrega, reportes de daños, registro de `file_key` de evidencias) deben exigir y validar **`client_mutation_id` (UUID v4)**.
- Si la red intermitente reenvía la misma mutación, el backend reconoce el `client_mutation_id` ya procesado y responde de forma idempotente sin duplicar registros ni mermas.

### 1.4 Respaldos y auditoría

- Respaldos lógicos diarios automáticos (`pg_dump`) cifrados en un bucket secundario de otra región con **retención rodante de 30 días**.
- Tabla inmutable **`audit_logs`** para registrar usuario, fecha, acción y cambios de estado en pedidos críticos.

### 1.5 Cumplimiento LFPDPPP (México)

- El negocio de alquiler (inquilino) actúa como **Responsable** y SillitasApp como **Encargado** del tratamiento de datos personales.
- **Derechos ARCO:** El backend debe proveer un mecanismo técnico para eliminar o **anonimizar** datos personales de un cliente final (`customers`) cuando un negocio lo solicite, desvinculando teléfonos y datos identificables de historiales de renta archivados sin romper la integridad contable.

---

## 2. Plan de desarrollo del Backend (Cronograma de 24 semanas — *Risk-First*)

| Fase | Semanas | Alcance principal en Backend |
| :--- | :---: | :--- |
| **Fase 0 — Entorno Base y Cuentas** | 1–3 | Repositorio Git + CI/CD, Node.js + TypeScript, PostgreSQL 16+ con RLS, migración inicial de esquemas, dominio + DNS (SPF/DKIM/DMARC) y verificación de Meta Business Manager. |
| **Fase 1 — Núcleo, Catálogo e Inventario** | 2–5 | Esquemas relacionales completos en Prisma + políticas RLS, auth JWT/Argon2id/RBAC, motor de disponibilidad por rangos `[blocked_from, blocked_until]`, transacciones con `FOR UPDATE`, módulos `catalog`, `shipping_zones` y `pricing`, pruebas unitarias de concurrencia. |
| **Fase 2 — WhatsApp Cloud API e IA** | 4–7 | Endpoint de webhook (HMAC SHA-256 + deduplicación `wamid`), cola `pg-boss` (debounce 4 s, expiración y avisos preventivos), adaptador LLM agnóstico, las 7+ tools con `idempotency_key`, registro de tokens y pruebas de conversaciones caóticas. |
| **Fase 3 — Soporte a App Móvil** | 7–13 | Endpoints REST para vistas Admin y Empleado, emisión de Presigned URLs (R2/S3), idempotencia de Outbox (`client_mutation_id`) y despacho de push vía FCM/APNs. |
| **Fase 4 — Integración y Pruebas Extremas** | 13–15 | Ambiente Staging idéntico a producción, pruebas de estrés concurrente sobre stock crítico, auditoría de seguridad (inyección SQL, aislamiento RLS cross-tenant y no fuga de tokens en logs). |
| **Fase 5 — Piloto Operativo (Negocio 1)** | 15–19 | Aprovisionamiento asistido del negocio piloto, conexión de línea WhatsApp dedicada y monitoreo fino de costos LLM, latencia y deduplicación. |
| **Fase 6 — Multi-Negocio Masivo** | 19–24 | Backend para **Meta Embedded Signup v4**, facturación recurrente SaaS (Stripe Billing) y APIs del panel Superadmin. |

---

## 3. Estrategia de ambientes y matriz de pruebas críticas

### Ambientes

- **Local:** Docker Compose (`postgres:18`) + emulador/túnel local de webhooks.
- **Staging:** Réplica de producción con WABA de prueba de Meta (Sandbox).
- **Producción:** Entorno aislado con TLS 1.3, respaldos diarios y monitoreo en Sentry.

### Casos de prueba críticos (Backend)

| ID | Escenario | Acción | Resultado esperado |
| :--- | :--- | :--- | :--- |
| **TC-01** | Concurrencia sobre stock crítico | Dos clientes intentan pre-reservar las últimas 20 sillas simultáneamente. | Una entra como `pre_reserved`; la otra falla limpiamente por bloqueo `FOR UPDATE`. Cero sobreventa. |
| **TC-02** | Expiración de pre-reserva | Pasan 2 horas sin confirmación del administrador. | `pg-boss` cambia el pedido a `expired` y libera el inventario. |
| **TC-03** | Alerta preventiva de vencimiento | Faltan 30 min para `expires_at`. | `pg-boss` dispara push de alta prioridad al administrador. |
| **TC-04** | Ráfaga de mensajes (Debounce) | Cliente envía 4 mensajes breves en `< 3 s`. | `pg-boss` consolida y ejecuta **1 sola** llamada al LLM. |
| **TC-05** | Webhook duplicado de Meta | Meta reenvía el mismo `wamid` tras 500 ms. | Deduplicación responde `200 OK` y evita doble procesamiento. |
| **TC-06** | Idempotencia en creación de reserva | LLM reenvía `crear_prerreserva` con igual `idempotency_key`. | Backend retorna el `order_id` original sin duplicar el pedido. |
| **TC-07** | Sincronización offline del chofer | Outbox móvil reintenta una mutación con igual `client_mutation_id`. | Backend responde idempotente sin duplicar checklist ni evidencias. |
| **TC-08** | Registro de mermas y daños | Reporte de 3 sillas rotas en `in_pickup` con evidencia. | Estado pasa a `closed`, `damaged_qty += 3` y registro en `inventory_logs`. |
| **TC-09** | Mensaje saliente fuera de 24 h | Último mensaje del cliente fue hace 30 h. | El despachador bloquea texto libre y exige plantilla aprobada de "Utilidad". |
| **TC-10** | Fuga de inquilino (Cross-Tenant) | Usuario de `tenant_A` consulta `/orders/:id` de `tenant_B`. | RLS bloquea el acceso; la API retorna `404` o `403`. |

---

## 4. Cuentas, costos estimados de infraestructura y checklist inicial

### Cuentas requeridas para el Backend

- **Fase 0:** Meta for Developers + Meta Business Manager (verificación fiscal), Hosting (Render, Railway o VPS Hetzner con SSL), PostgreSQL 16+ administrado, Proveedor LLM (Anthropic / OpenAI / Google AI Studio con *hard spending limits*), dominio + DNS (SPF/DKIM/DMARC), GitHub Secrets.
- **Fase 1:** Sentry (plan Developer gratuito).
- **Fase 3:** Cloudflare R2 / AWS S3 (bucket privado) y Firebase FCM (plan Spark gratuito).

### Referencia de costo operativo mensual en Piloto (1 negocio)

- Hosting + PostgreSQL (sin Redis gracias a `pg-boss`): **$5 – $15 USD/mes**
- Cloudflare R2 (10 GB gratis, $0 egress): **$0 – $1 USD/mes**
- API LLM (~1,200 mensajes/mes con Haiku / 4o-mini / Flash): **$2 – $10 USD/mes**
- WhatsApp Cloud API (1,000 conversaciones de servicio gratis/mes por WABA): **$0 – $5 USD/mes**

### Checklist de arranque Backend (Semanas 1 y 2)

- [x] Repositorio Git limpio con Node.js 22+ y TypeScript estricto actualizado.
- [x] `docker-compose.yml` listo con PostgreSQL local y `.env.example` documentado.
- [ ] Instalar Prisma (`prisma`, `@prisma/client`, `@prisma/adapter-pg`, `pg`) e inicializar esquema multi-tenant.
- [ ] Habilitar políticas PostgreSQL RLS y rol sin `BYPASSRLS`.
- [ ] Elegir framework HTTP (Fastify o Express) y configurar healthcheck + validación de env con Zod.
- [ ] Probar endpoint `GET /webhooks/whatsapp` (`hub.challenge`) ante Meta.
- [ ] Configurar límites duros de gasto (*hard cap*) en el proveedor LLM.
