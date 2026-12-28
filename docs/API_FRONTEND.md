# Guía de Integración y Pruebas de API — Equipo Frontend

Documento práctico para el equipo de **Frontend Móvil (React Native + Expo)** con todo lo necesario para levantar el backend en local (\$0 USD), autenticarse y probar todos los endpoints de **Vista Admin** y **Vista Empleado / Chofer**.

---

## 1. Arranque rápido del Backend (3 pasos)

```bash
# 1. Instalar dependencias y preparar .env
npm install
cp .env.example .env

# 2. Levantar PostgreSQL 18 + crear tablas + aplicar RLS + cargar datos de prueba
docker compose up -d
npm run db:setup

# 3. Iniciar el servidor en modo desarrollo
npm run dev
```

- **Base URL (Emulador iOS / Web / Postman):** `http://localhost:3000`
- **Base URL (Emulador Android):** `http://10.0.2.2:3000`
- **Base URL (Teléfono físico en el mismo Wi-Fi):** `http://<IP_LOCAL_DE_TU_PC>:3000` (la consola la imprime al iniciar, ej. `http://192.168.1.74:3000`).
- **Healthcheck:** `GET /health`
- **Swagger UI interactivo:** `http://localhost:3000/docs`
- **Colección Postman / Thunder Client:** [`docs/SillitasApp.postman_collection.json`](./SillitasApp.postman_collection.json)

---

## 2. Usuarios de prueba ya cargados (`seed`)

| Negocio (Tenant) | Rol | Correo | Contraseña |
| :--- | :--- | :--- | :--- |
| **Eventos La Estrella** *(Principal)* | `admin` | `admin@laestrella.test` | `Admin123!` |
| **Eventos La Estrella** *(Principal)* | `employee` | `chofer@laestrella.test` | `Chofer123!` |
| **Renta Express** *(Aislamiento RLS)* | `admin` | `admin@rentaexpress.test` | `Admin123!` |

> **Autenticación:** Todos los endpoints bajo `/api/v1/*` (excepto `/auth/login`, `/auth/refresh` y `/storage/local`) requieren el header:
> ```http
> Authorization: Bearer <accessToken>
> ```

---

## 3. Catálogo de Endpoints

### 3.1 Autenticación y Usuarios

| Método | Ruta | Rol | Descripción |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/v1/auth/login` | Público | Inicia sesión y retorna `accessToken`, `refreshToken` y `user`. |
| `POST` | `/api/v1/auth/refresh` | Público | Renueva tokens usando `{ "refreshToken": "..." }`. |
| `GET` | `/api/v1/auth/me` | Autenticado | Devuelve el perfil del usuario autenticado. |
| `PATCH` | `/api/v1/auth/fcm-token` | Autenticado | Registra token FCM del dispositivo `{ "fcmToken": "..." }`. |
| `GET` | `/api/v1/users?role=employee` | `admin` | Lista usuarios/choferes activos del negocio (para selector de asignación). |

**Ejemplo `POST /api/v1/auth/login`:**
```json
// Request
{
  "email": "admin@laestrella.test",
  "password": "Admin123!"
}

// Response 200
{
  "accessToken": "eyJhbGciOiJIUzI1NiJ9...",
  "refreshToken": "eyJhbGciOiJIUzI1NiJ9...",
  "user": {
    "id": "uuid",
    "tenantId": "uuid",
    "name": "Carlos Mendoza (Admin)",
    "email": "admin@laestrella.test",
    "role": "admin"
  }
}
```

---

### 3.2 Catálogo, Zonas de Flete y Vehículos

| Método | Ruta | Rol | Descripción |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/catalog/products` | Autenticado | Lista productos. Query opcional: `?category=Sillas&search=Tiffany&includeInactive=true`. |
| `POST` | `/api/v1/catalog/products` | `admin` | Crea un producto nuevo. |
| `PATCH` | `/api/v1/catalog/products/:id` | `admin` | Edita un producto (`name`, `totalQty`, `dailyPrice`, `bufferHours`, `active`, etc.). |
| `GET` | `/api/v1/catalog/shipping-zones` | Autenticado | Lista zonas de flete (colonias, CPs, `flatFee`, `extraKmFee`, `maneuverFee`). |
| `POST` | `/api/v1/catalog/shipping-zones` | `admin` | Crea una zona de flete. |
| `GET` | `/api/v1/catalog/vehicles` | Autenticado | Lista vehículos de la flotilla. |
| `POST` | `/api/v1/catalog/vehicles` | `admin` | Registra un vehículo (`plates`, `model`, `capacityNotes`, `defaultDriverId`). |
| `POST` | `/api/v1/inventory/adjust` | `admin` | Ajuste manual de inventario (`broken`, `lost`, `restocked`, `repaired`). |

**Ejemplo `POST /api/v1/catalog/products`:**
```json
{
  "sku": "SIL-CRO-01",
  "name": "Silla Crossback Madera",
  "model": "Nogal",
  "category": "Sillas",
  "description": "Silla estilo rústico con cojín.",
  "totalQty": 60,
  "dailyPrice": 45,
  "extraDayRate": 0.5,
  "bufferHours": 4
}
```

---

### 3.3 Pedidos, Cotización, Estados y Cierre

| Método | Ruta | Rol | Descripción |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/orders` | Autenticado | **Admin:** ve todos los pedidos (`?status=pre_reserved`). **Empleado:** ve solo sus pedidos asignados. |
| `GET` | `/api/v1/orders/:id` | Autenticado | Detalle completo: cliente, ítems, despachos (`fulfillments`), vehículo y evidencias. |
| `POST` | `/api/v1/orders/quote` | Autenticado | Calcula cotización determinista (disponibilidad + mobiliario + flete + maniobras) y retorna `quoteId`. |
| `POST` | `/api/v1/orders/pre-reserve` | `admin` | Crea una pre-reserva con bloqueo `FOR UPDATE` e idempotencia (`idempotencyKey`). |
| `POST` | `/api/v1/orders/:id/confirm` | `admin` | Pasa `pre_reserved` → `confirmed` tras validar el anticipo externo. |
| `POST` | `/api/v1/orders/:id/assign` | `admin` | Pasa `confirmed` → `assigned` y crea el despacho (`fulfillment`) con chofer y vehículo. |
| `POST` | `/api/v1/orders/:id/status` | Autenticado | Avanza estado: `loading`, `in_route`, `delivered`, `in_pickup` (y `cancelled` solo `admin`). Soporta `clientMutationId` (UUID) para Outbox offline. |
| `POST` | `/api/v1/orders/:id/close` | `admin` | Cierra definitivamente un pedido en `in_pickup` → `closed` y registra mermas (`damages[]`). |
| `POST` | `/api/v1/orders/:id/evidences` | Autenticado | Vincula una foto subida (`fileKey`) a un despacho (`fulfillmentId`). Soporta `clientMutationId`. |

#### Máquina de estados válida

```text
pre_reserved ──▶ confirmed ──▶ assigned ──▶ loading ──▶ in_route ──▶ delivered ──▶ in_pickup ──▶ closed
      │              │            │
      ├──▶ expired   └──▶ cancelled ◀──┘
      └──▶ cancelled
```

**Ejemplo `POST /api/v1/orders/pre-reserve`:**
```json
{
  "waId": "+5215512349999",
  "customerName": "Juan Pérez",
  "items": [{ "productId": "<PRODUCT_UUID>", "quantity": 20 }],
  "eventStart": "2027-06-15T16:00:00.000Z",
  "eventEnd": "2027-06-15T23:00:00.000Z",
  "eventAddress": "Calle Orizaba 88, Col. Roma Norte, CDMX",
  "postalCode": "06500",
  "neighborhood": "Roma",
  "deliveryNotes": "Entrar por portón trasero",
  "idempotencyKey": "front-test-001"
}
```

**Ejemplo `POST /api/v1/orders/:id/assign`:**
```json
{
  "employeeId": "<CHOFER_UUID>",
  "vehicleId": "<VEHICLE_UUID>",
  "scheduledAt": "2027-06-15T11:00:00.000Z"
}
```

**Ejemplo `POST /api/v1/orders/:id/status` (con Outbox idempotente del Chofer):**
```json
{
  "status": "delivered",
  "clientMutationId": "550e8400-e29b-41d4-a716-446655440000",
  "checklistData": {
    "itemsVerified": true,
    "signedBy": "Juan Pérez",
    "notes": "Entregado en jardín principal"
  }
}
```

**Ejemplo `POST /api/v1/orders/:id/close` (Admin cerrando con mermas):**
```json
{
  "damages": [
    {
      "productId": "<PRODUCT_UUID>",
      "type": "broken",
      "quantity": 2,
      "evidenceFileKey": "tenants/.../evidences/foto.jpg",
      "notes": "Pata rota durante el evento"
    }
  ]
}
```

---

### 3.4 Subida y lectura de Evidencias Fotográficas (Presigned URLs — 3 pasos)

El móvil **nunca** sube la foto en multipart al endpoint del pedido; siempre sigue estos 3 pasos (funciona igual en modo local \$0 y en Cloudflare R2/S3 en producción):

1. **Pedir URL firmada de subida (vigencia 15 min):**
   ```http
   POST /api/v1/storage/upload-url
   Authorization: Bearer <accessToken>
   Content-Type: application/json

   { "mimeType": "image/jpeg" }
   ```
   Responde `{ "fileKey": "tenants/.../evidences/....jpg", "uploadUrl": "http://...", "expiresInSeconds": 900 }`.

2. **Subir el binario directo a `uploadUrl` con `PUT`:**
   ```http
   PUT <uploadUrl>
   Content-Type: image/jpeg
   <binary image body>
   ```

3. **Registrar la evidencia en el pedido:**
   ```http
   POST /api/v1/orders/:orderId/evidences
   Authorization: Bearer <accessToken>
   Content-Type: application/json

   {
     "fulfillmentId": "<FULFILLMENT_UUID>",
     "type": "delivery",
     "fileKey": "<fileKey del paso 1>",
     "clientMutationId": "<UUID v4>"
   }
   ```

Para **mostrar una foto** en la app (ej. Admin revisando evidencias), solicita la URL temporal de lectura (vigencia 30 min):
```http
GET /api/v1/storage/download-url?fileKey=<URL_ENCODED_FILE_KEY>
Authorization: Bearer <accessToken>
```

---

### 3.5 Simulador de WhatsApp (solo en desarrollo)

Para probar mensajes entrantes sin configurar Meta todavía:
```http
POST /api/v1/dev/whatsapp/simulate
Content-Type: application/json

{
  "tenantSlug": "eventos-la-estrella",
  "waId": "+5215511112222",
  "message": "Hola, quiero cotizar sillas Tiffany",
  "immediate": true
}
```

---

## 4. Formato de Errores Estándar

Todas las respuestas de error siguen el mismo formato JSON:

```json
{
  "error": "INSUFFICIENT_STOCK",
  "message": "Inventario insuficiente para las fechas solicitadas: ...",
  "details": {}
}
```

| HTTP | Código frecuente | Significado para el Frontend |
| :--- | :--- | :--- |
| `400` | `VALIDATION_ERROR`, `INVALID_DATE_RANGE`, `INVALID_MIME_TYPE` | Error en payload enviado (revisar `details`). |
| `401` | `UNAUTHORIZED`, `INVALID_TOKEN`, `INVALID_CREDENTIALS` | Token faltante/expirado → intentar `/auth/refresh` o redirigir a Login. |
| `403` | `FORBIDDEN` | El rol actual (`employee`) no tiene permiso para esa acción de `admin`. |
| `404` | `ORDER_NOT_FOUND`, `PRODUCT_NOT_FOUND` | Recurso inexistente o bloqueado por aislamiento multi-tenant (RLS). |
| `409` | `INSUFFICIENT_STOCK`, `INVALID_TRANSITION`, `ORDER_EXPIRED` | Conflicto de negocio (stock tomado por otro usuario o estado inválido). |
