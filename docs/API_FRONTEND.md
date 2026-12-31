# SillitasApp Backend API — Machine-Readable Frontend Implementation Spec

> **Audience:** AI coding agent implementing the React Native (Expo Router + TypeScript) mobile client (`MesasApp`).
> **Contract guarantees:** All paths, JSON keys, enums, status transitions, and error codes below match the live `Back-MesasApp` codebase 1:1. Switching from local dev to production requires changing ONLY `EXPO_PUBLIC_API_URL`.

---

## 1. Environment, Base URLs & Test Credentials

```env
# Mobile .env.local
EXPO_PUBLIC_API_URL=http://localhost:3000        # iOS Simulator / Web
# EXPO_PUBLIC_API_URL=http://10.0.2.2:3000       # Android Emulator
# EXPO_PUBLIC_API_URL=http://<LAN_IP>:3000       # Physical device on same Wi-Fi
# EXPO_PUBLIC_API_URL=https://api.yourdomain.com # Production (zero code changes)
```

- **Backend local boot (for integration testing):** `docker compose up -d && npm run db:setup && npm run dev`
- **Healthcheck (no auth):** `GET /health` → `200 { status: "ok", service: "sillitas-backend", env, modes, timestamp }`

### Seeded Test Accounts (Tenant A: `eventos-la-estrella`)
| Role | Email | Password |
| :--- | :--- | :--- |
| `admin` | `admin@laestrella.test` | `Admin123!` |
| `employee` | `chofer@laestrella.test` | `Chofer123!` |
| `admin` *(Tenant B — RLS test)* | `admin@rentaexpress.test` | `Admin123!` |

---

## 2. Global HTTP & Auth Rules

1. **Auth Header:** All `/api/v1/*` endpoints (except `/api/v1/auth/login`, `/api/v1/auth/refresh`, `/api/v1/dev/*`, and `/api/v1/storage/local`) require:
   `Authorization: Bearer <accessToken>`
2. **Token Storage:** Store `accessToken` and `refreshToken` ONLY in `expo-secure-store` (never plain `AsyncStorage`).
3. **401 Handling:** On HTTP `401` (`INVALID_TOKEN` / `UNAUTHORIZED`), attempt one `POST /api/v1/auth/refresh`. If refresh fails, clear tokens and redirect to `/(auth)/login` **without clearing the driver's offline Outbox queue**.
4. **Role Routing:** After login or session restore, route strictly by `user.role`:
   - `"admin"` or `"superadmin"` → `/(admin)`
   - `"employee"` → `/(employee)`
5. **Decimal Serialization Gotcha:** PostgreSQL `DECIMAL(10,2)` fields (`dailyPrice`, `extraDayRate`, `flatFee`, `extraKmFee`, `maneuverFee`, `subtotalAmount`, `shippingFee`, `totalAmount`, `balanceDue`, `unitPrice`) are serialized as **JSON strings** (e.g. `"35.00"`) in Prisma responses, except inside `POST /api/v1/orders/quote` where totals are JSON numbers. Always coerce with `Number(value)` before formatting/math.
6. **Dates:** All timestamps are ISO 8601 UTC strings (`"2027-06-15T16:00:00.000Z"`).
7. **Error Envelope (all 4xx/5xx):**
   ```ts
   export interface ApiErrorResponse {
     error: string;      // Machine code (see Section 7)
     message: string;    // Human-readable Spanish message
     details?: unknown;  // Zod flatten() or stock shortage array
   }
   ```

---

## 3. Canonical TypeScript Types (copy directly to `src/types/api.ts`)

```ts
export type UserRole = "superadmin" | "admin" | "employee";

export type OrderStatus =
  | "draft"
  | "pre_reserved"
  | "confirmed"
  | "assigned"
  | "loading"
  | "in_route"
  | "delivered"
  | "in_pickup"
  | "closed"
  | "expired"
  | "cancelled";

export type FulfillmentType = "delivery" | "pickup";
export type ChecklistStatus = "pending" | "in_progress" | "completed";
export type EvidenceType = "delivery" | "pickup" | "damage";
export type InventoryLogType = "broken" | "lost" | "restocked" | "repaired";
export type LocationSource = "text_only" | "pin_manual" | "maps_link" | "whatsapp_location";

export interface TenantSummary {
  id: string;
  name: string;
  slug: string;
  officialPhone: string;
  subscriptionStatus: string;
  defaultShippingFee: string;      // Decimal string, e.g. "0.00"
  defaultManeuverFee: string;      // Decimal string, e.g. "0.00"
  defaultNightDeliveryFee: string; // Decimal string, e.g. "0.00"
}

export interface TenantSettings {
  defaultShippingFee: string;      // Decimal string, e.g. "0.00"
  defaultManeuverFee: string;      // Decimal string, e.g. "0.00"
  defaultNightDeliveryFee: string; // Decimal string, e.g. "0.00"
  preReserveHours: number;
  currency: string;
  originAddress: string | null;
}

export interface AuthUser {
  id: string;
  tenantId: string;
  name: string;
  phone: string;
  email: string | null;
  role: UserRole;
  fcmToken?: string | null;
  tenant?: TenantSummary;
}

export interface TenantUserSummary {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  active: boolean;
}

export interface Product {
  id: string;
  tenantId: string;
  sku: string | null;
  name: string;
  model: string | null;
  category: string;
  description: string | null;
  totalQty: number;
  damagedQty: number;
  missingQty: number;
  dailyPrice: string;     // Decimal string, e.g. "35.00"
  extraDayRate: string;   // Decimal string, e.g. "0.50"
  bufferHours: number;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PackageItem {
  id: string;
  tenantId: string;
  packageId: string;
  productId: string;
  quantity: number;
  product?: Pick<Product, "id" | "sku" | "name" | "category" | "dailyPrice" | "totalQty" | "active">;
}

export interface Package {
  id: string;
  tenantId: string;
  name: string;
  description: string | null;
  dailyPrice: string;     // Decimal string, e.g. "1200.00"
  active: boolean;
  createdAt: string;
  updatedAt: string;
  items: PackageItem[];
}

export interface ShippingZone {
  id: string;
  tenantId: string;
  name: string;
  postalCodes: string[];
  neighborhoods: string[];
  flatFee: string;
  extraKmFee: string;
  maneuverFee: string;
  active: boolean;
}

export interface Vehicle {
  id: string;
  tenantId: string;
  plates: string;
  model: string;
  capacityNotes: string | null;
  defaultDriverId: string | null;
  active: boolean;
}

export interface Evidence {
  id: string;
  tenantId: string;
  fulfillmentId: string;
  type: EvidenceType;
  fileKey: string;
  damageNotes: string | null;
  clientMutationId: string | null;
  createdAt: string;
}

export interface Fulfillment {
  id: string;
  tenantId: string;
  orderId: string;
  vehicleId: string | null;
  employeeId: string | null;
  type: FulfillmentType;
  scheduledAt: string;
  checklistStatus: ChecklistStatus;
  checklistData: Record<string, unknown> | null;
  clientMutationId: string | null;
  evidences?: Evidence[];
  vehicle?: Vehicle | null;
}

export interface OrderItem {
  id: string;
  orderId: string;
  productId: string;
  quantity: number;
  unitPrice: string;
  daysBilled: number;
  product?: Pick<Product, "id" | "name"> | Product;
}

export interface CustomerSummary {
  id: string;
  name: string | null;
  waId: string;
  secondaryPhone?: string | null;
  defaultAddress?: string | null;
  behaviorNotes?: string | null;
  isAnonymized?: boolean;
}

export interface OrderPackageItemSnapshot {
  productId: string;
  productName: string;
  quantityPerPackage: number;
  totalQuantity: number;
  availableQty: number;
  isAvailable: boolean;
}

export interface OrderPackageSnapshot {
  packageId: string;
  packageName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
  isAvailable: boolean;
  items: OrderPackageItemSnapshot[];
}

export interface Order {
  id: string;
  folio: number;
  tenantId: string;
  customerId: string;
  status: OrderStatus;
  eventStart: string;
  eventEnd: string;
  blockedFrom: string;
  blockedUntil: string;
  expiresAt: string | null;
  eventAddress: string;
  lat: number | null;
  lng: number | null;
  mapsUrl: string | null;
  locationConfirmed: boolean;
  locationConfirmedAt: string | null;
  locationSource: LocationSource;
  deliveryNotes: string | null;
  packagesSnapshot: OrderPackageSnapshot[] | null;
  subtotalAmount: string;
  shippingFee: string;
  maneuverFee: string;
  totalAmount: string;
  balanceDue: string;
  idempotencyKey: string;
  createdAt: string;
  updatedAt: string;
  customer?: CustomerSummary;
  items?: OrderItem[];
  fulfillments?: Fulfillment[];
}
```

---

## 4. Endpoint Reference (Exact Contracts)

### 4.1 Auth & Users
| Method & Path | Roles | Request Body / Query | Success Response |
| :--- | :--- | :--- | :--- |
| `POST /api/v1/auth/register` | Public | `{ businessName, officialPhone, ownerName, ownerPhone?, password, email? }` *(normalizes phone to E.164; enforces unique `officialPhone` on `Tenant` and unique `phone` on `User`)* | `201 { accessToken, refreshToken, user: AuthUser }` |
| `POST /api/v1/auth/login` | Public | `{ phone: string, password: string }` | `200 { accessToken, refreshToken, user: AuthUser }` |
| `POST /api/v1/auth/refresh` | Public | `{ refreshToken: string }` | `200 { accessToken, refreshToken }` |
| `GET /api/v1/auth/me` | Any | — | `200 { user: AuthUser }` *(includes `tenant` summary with default fee fields)* |
| `PATCH /api/v1/auth/fcm-token` | Any | `{ fcmToken: string }` | `200 { ok: true }` |
| `GET /api/v1/tenant/settings` | `admin`, `superadmin` | — | `200 { settings: TenantSettings }` |
| `PATCH /api/v1/tenant/settings` | `admin`, `superadmin` | `{ defaultShippingFee?: number>=0, defaultManeuverFee?: number>=0, defaultNightDeliveryFee?: number>=0, preReserveHours?: int(1..72), originAddress?: string\|null }` | `200 { settings: TenantSettings }` |
| `GET /api/v1/users` | `admin`, `superadmin` | Query: `?role=admin\|employee\|superadmin` (optional; omit to list all active assignable users including admins) | `200 { users: TenantUserSummary[] }` |
| `POST /api/v1/users` | `admin`, `superadmin` | `{ name, phone, password, role?: "employee"\|"admin", email? }` | `201 { user: TenantUserSummary }` |

### 4.2 Catalog, Shipping Zones, Vehicles & Inventory Adjustments
| Method & Path | Roles | Request Body / Query | Success Response |
| :--- | :--- | :--- | :--- |
| `GET /api/v1/catalog/products` | Any | Query: `?category=&search=&includeInactive=true` | `200 { products: Product[] }` |
| `POST /api/v1/catalog/products` | `admin`, `superadmin` | `{ sku?, name, model?, category, description?, totalQty: int>=0, dailyPrice: number>0, extraDayRate?: number(0..2, default 0.5), bufferHours?: int(0..72, default 4) }` | `201 { product: Product }` |
| `PATCH /api/v1/catalog/products/:id` | `admin`, `superadmin` | Partial of create fields + `{ active?: boolean }` | `200 { product: Product }` |
| `GET /api/v1/catalog/packages` | Any | Query: `?search=&includeInactive=true` | `200 { packages: Package[] }` *(includes `items` with `product` summary)* |
| `GET /api/v1/catalog/packages/:id` | Any | — | `200 { package: Package }` |
| `POST /api/v1/catalog/packages` | `admin`, `superadmin` | `{ name, description?, dailyPrice: number>0, items: [{ productId: uuid, quantity: int>0 }] }` *(min 1 item, unique `productId`s, all products must exist & be active)* | `201 { package: Package }` |
| `PATCH /api/v1/catalog/packages/:id` | `admin`, `superadmin` | `{ name?, description?: string\|null, dailyPrice?: number>0, active?: boolean, items?: [{ productId: uuid, quantity: int>0 }] }` *(if `items` is sent, replaces all package items atomically)* | `200 { package: Package }` |
| `GET /api/v1/catalog/shipping-zones` | Any | — | `200 { zones: ShippingZone[] }` |
| `POST /api/v1/catalog/shipping-zones` | `admin`, `superadmin` | `{ name, postalCodes?: string[], neighborhoods?: string[], flatFee: number>=0, extraKmFee?: number>=0, maneuverFee?: number>=0 }` | `201 { zone: ShippingZone }` |
| `GET /api/v1/catalog/vehicles` | Any | — | `200 { vehicles: Vehicle[] }` |
| `POST /api/v1/catalog/vehicles` | `admin`, `superadmin` | `{ plates, model, capacityNotes?, defaultDriverId?: uuid }` | `201 { vehicle: Vehicle }` |
| `POST /api/v1/inventory/adjust` | `admin`, `superadmin` | `{ productId: uuid, type: InventoryLogType, quantity: int>0, evidenceFileKey?, notes? }` | `200 { product: Product, log: object }` |

### 4.3 Orders, Quotes, Fulfillment & ARCO
| Method & Path | Roles | Request Body / Query | Success Response |
| :--- | :--- | :--- | :--- |
| `GET /api/v1/orders` | Any *(auto-filtered to assigned user if `employee`, or when `?assignedToMe=true`)* | Query: `?status=<OrderStatus>&assignedToMe=true` (optional) | `200 { orders: Order[] }` *(includes `fulfillments` ordered `createdAt desc` with `employee` and `vehicle`)* |
| `GET /api/v1/orders/:id` | Any | — | `200 { order: Order }` *(includes `customer`, `items.product`, `fulfillments` ordered `createdAt desc` with `evidences`, `vehicle`, `employee`)* |
| `POST /api/v1/orders/quote` | Any | `{ items?: [{ productId: uuid, quantity: int>0 }], packages?: [{ packageId: uuid, quantity: int>0 }], eventStart: ISO, eventEnd: ISO, postalCode?, neighborhood?, extraKm?, hasComplexManeuver?, nightDelivery?, shippingFeeOverride?: number>=0, maneuverFeeOverride?: number>=0 }` *(min 1 element across `items` + `packages`; overrides only apply for `admin`/`superadmin`; otherwise uses matched zone or tenant defaults)* | `200 { quote: { quoteId, allAvailable, daysBilled, subtotalAmount, shippingFee, maneuverFee, totalAmount, blockedFrom, blockedUntil, expiresAt, zoneName, items[], packages: OrderPackageSnapshot[] } }` |
| `POST /api/v1/orders/pre-reserve` | `admin`, `superadmin` | Same as `/quote` + `{ waId, customerName?, eventAddress, lat?, lng?, mapsUrl?, locationSource?, deliveryNotes?, quoteId?, idempotencyKey: string(min 8) }` *(auto-generates `mapsUrl` from `lat`/`lng`, or resolves `lat`/`lng` from Google Maps links; honors `shippingFeeOverride` and `maneuverFeeOverride`)* | `201` (new) or `200` (dedup): `{ order: Order, deduplicated: boolean }` |
| `PATCH /api/v1/orders/:id/location` | `admin`, `superadmin` | `{ eventAddress?, lat?: number\|null, lng?: number\|null, mapsUrl?: url\|null, deliveryNotes?: string\|null, locationConfirmed?: boolean, locationSource?: LocationSource }` *(allowed only in `pre_reserved`, `confirmed`, `assigned`)* | `200 { order: Order }` |
| `POST /api/v1/orders/:id/send-confirmation` | `admin`, `superadmin` | *(empty body)* — sends order + address/map summary to `customer.waId` via WhatsApp (respects 24h window / utility template) | `200 { sent: boolean, channel: "whatsapp", mode: "mock"\|"live", messagePreview: string }` |
| `POST /api/v1/orders/:id/confirm` | `admin`, `superadmin` | *(empty body)* | `200 { order: Order }` |
| `POST /api/v1/orders/:id/assign` | `admin`, `superadmin` | `{ employeeId: uuid, vehicleId: uuid, scheduledAt: ISO }` *(`employeeId` accepts any active tenant user: `employee`, `admin`, or `superadmin` for self-assignment)* | `200 { order: Order, fulfillment: Fulfillment }` |
| `POST /api/v1/orders/:id/status` | Any *(`cancelled` is `admin` only)* | `{ status: "loading"\|"in_route"\|"delivered"\|"in_pickup"\|"cancelled", clientMutationId?: uuid, checklistData?: Record<string, unknown> }` | `200 { order: Order, deduplicated: boolean }` |
| `POST /api/v1/orders/:id/close` | `admin`, `superadmin` | `{ damages?: [{ productId: uuid, type: "broken"\|"lost", quantity: int>0, evidenceFileKey?, notes? }] }` | `200 { order: Order }` |
| `POST /api/v1/orders/:id/evidences` | Any | `{ fulfillmentId: uuid, type: EvidenceType, fileKey: string, damageNotes?, clientMutationId?: uuid }` | `201` (new) or `200` (dedup): `{ evidence: Evidence, deduplicated: boolean }` |
| `POST /api/v1/customers/:id/anonymize` | `admin`, `superadmin` | *(empty body)* | `200 { customer: CustomerSummary }` |

### 4.4 Storage (Presigned URLs — 3-Step Binary Upload)
| Method & Path | Roles | Request | Response |
| :--- | :--- | :--- | :--- |
| `POST /api/v1/storage/upload-url` | Any | `{ mimeType: "image/jpeg"\|"image/png"\|"image/webp" }` | `200 { fileKey: string, uploadUrl: string, expiresInSeconds: 900 }` |
| `PUT <uploadUrl>` | **NONE (do NOT send `Authorization`)** | Raw image bytes, `Content-Type: <mimeType>` | `200` |
| `GET /api/v1/storage/download-url` | Any | Query: `?fileKey=<encodeURIComponent(fileKey)>` | `200 { downloadUrl: string, expiresInSeconds: 1800 }` |

---

## 5. Order State Machine & Role Action Matrix

Backend enforces strict transitions (any other transition returns `409 INVALID_TRANSITION`):

| Current Status | Allowed Next Status(es) | Endpoint | Who Can Trigger | Primary UI CTA |
| :--- | :--- | :--- | :--- | :--- |
| `pre_reserved` | `confirmed` | `POST /orders/:id/confirm` | `admin` | Confirmar Pedido |
| `pre_reserved` | `cancelled` | `POST /orders/:id/status` (`cancelled`) | `admin` | Rechazar / Cancelar |
| `confirmed` | `assigned` | `POST /orders/:id/assign` | `admin` | Asignar Chofer y Vehículo |
| `confirmed` | `cancelled` | `POST /orders/:id/status` (`cancelled`) | `admin` | Cancelar |
| `assigned` | `loading` | `POST /orders/:id/status` (`loading`) | `employee` / `admin` | Iniciar Carga |
| `assigned` | `cancelled` | `POST /orders/:id/status` (`cancelled`) | `admin` | Cancelar |
| `loading` | `in_route` | `POST /orders/:id/status` (`in_route`) | `employee` / `admin` | Salir a Ruta |
| `in_route` | `delivered` | `POST /orders/:id/status` (`delivered`) | `employee` / `admin` | Confirmar Entrega |
| `delivered` | `in_pickup` | `POST /orders/:id/status` (`in_pickup`) | `employee` / `admin` | Iniciar Recolección |
| `in_pickup` | `closed` | `POST /orders/:id/close` | `admin` | Cierre Definitivo |
| `closed`, `expired`, `cancelled` | *(terminal)* | — | — | Read-only |

---

## 6. Offline Outbox & Photo Upload Protocol (Employee Module)

Implement in SQLite or encrypted MMKV for `employee` field actions ONLY (never allow offline product editing or order creation):

1. **Generate UUID v4** `clientMutationId` on the device for every queued status transition or evidence link.
2. **Persist locally** `{ clientMutationId, orderId, fulfillmentId, kind, payload, localPhotoUri, status: "pending", createdAt }`.
3. **Sync FIFO** when `@react-native-community/netinfo` reports online:
   - If `localPhotoUri` is present:
     1. Compress/resize image locally (~1280px max width, JPEG quality `0.75`).
     2. Request a **fresh** `uploadUrl` via `POST /api/v1/storage/upload-url` *(never store `uploadUrl` in the Outbox; it expires in 15 min)*.
     3. `PUT` raw bytes to `uploadUrl` **without** `Authorization` header.
     4. Call `POST /api/v1/orders/:id/evidences` with `{ fulfillmentId, type, fileKey, clientMutationId }`.
   - For status transitions: call `POST /api/v1/orders/:id/status` with `{ status, checklistData, clientMutationId }`.
   - Both endpoints are **idempotent** on `clientMutationId`: retrying after a dropped connection returns `200 { ..., deduplicated: true }` without duplicating records.
4. **Viewing photos (Admin):** Always fetch a fresh temporary URL via `GET /api/v1/storage/download-url?fileKey=...` (valid 30 min); never assume public permanent URLs.

---

## 7. Error Codes Reference

| HTTP | `error` Code | Client Action |
| :--- | :--- | :--- |
| `400` | `VALIDATION_ERROR`, `INVALID_DATE_RANGE`, `INVALID_MIME_TYPE`, `EMPTY_ITEMS`, `DUPLICATE_PACKAGE_ITEM`, `PACKAGE_INACTIVE` | Show validation feedback (`details`). |
| `401` | `UNAUTHORIZED`, `INVALID_TOKEN`, `INVALID_CREDENTIALS` | Refresh token once, else logout. |
| `403` | `FORBIDDEN`, `INVALID_SIGNATURE` | Show permission denied or re-fetch presigned URL. |
| `404` | `ORDER_NOT_FOUND`, `PRODUCT_NOT_FOUND`, `PACKAGE_NOT_FOUND`, `FULFILLMENT_NOT_FOUND`, `CUSTOMER_NOT_FOUND`, `USER_NOT_FOUND`, `VEHICLE_NOT_FOUND` | Refresh list; resource missing, inactive, or different tenant (RLS). |
| `409` | `INSUFFICIENT_STOCK` | Display shortage details from `details[]`. |
| `409` | `INVALID_TRANSITION`, `INVALID_STATUS`, `ORDER_EXPIRED` | Re-fetch `GET /api/v1/orders/:id` to sync latest status. |
