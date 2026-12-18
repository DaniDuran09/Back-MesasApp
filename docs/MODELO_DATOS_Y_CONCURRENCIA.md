# Modelo de Datos, Inventario y Concurrencia

Especificación del esquema relacional en **PostgreSQL 16+**, aislamiento multi-tenant con **Row-Level Security (RLS)**, máquina de estados del pedido, motor de disponibilidad por rangos temporales y control de concurrencia.

---

## 1. Multi-tenancy y aislamiento con PostgreSQL RLS

SillitasApp utiliza una base de datos unificada con aislamiento lógico en dos capas obligatorias:

1. **Columna de partición:** Toda tabla transaccional o de configuración incluye `tenant_id UUID NOT NULL REFERENCES tenants(id)`.
2. **Políticas RLS nativas en PostgreSQL:**

```sql
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_policy ON orders
  FOR ALL
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
```

3. **Contexto de sesión por transacción:** Antes de ejecutar consultas en una petición autenticada (JWT) o en un job/webhook resuelto a un inquilino, el backend fija la variable local dentro de la transacción:

```sql
SET LOCAL app.current_tenant_id = 'c4b8e21a-7b3f-4e92-91f8-08d2491a13bc';
```

> **Nota para Prisma:** Usa un helper centralizado que envuelva las operaciones en `prisma.$transaction(async (tx) => { ... })` ejecutando `SELECT set_config('app.current_tenant_id', tenantId, true)` al inicio, y conecta la aplicación con un rol de PostgreSQL **sin** privilegio `BYPASSRLS`.

---

## 2. Entidades principales del modelo relacional

| Entidad | Tabla | Propósito y atributos clave |
| :--- | :--- | :--- |
| **Inquilino** | `tenants` | `id` (UUID), razón social, RFC, teléfono oficial, `waba_id`, `phone_number_id`, tokens cifrados (AES-256-GCM), `timezone`, política de expiración de pre-reserva, tope mensual de tokens LLM, estado de suscripción. |
| **Usuario** | `users` | Operadores internos: `id`, `tenant_id`, nombre, correo, `password_hash` (**Argon2id**), rol (`superadmin`, `admin`, `employee`), tokens FCM. |
| **Cliente** | `customers` | Clientes finales: `id`, `tenant_id`, `wa_id` (formato E.164), nombre, teléfono secundario, dirección habitual, notas de comportamiento. |
| **Producto Base** | `products` | Artículos de renta: `id`, `tenant_id`, nombre, modelo, categoría, `total_qty`, `damaged_qty`, `missing_qty`, precio base por jornada (24h), `buffer_hours` (mantenimiento). |
| **Paquete Promocional** | `packages` | Agrupaciones de productos a precio preferente con componentes y cantidades fijas asociadas (`package_items`). |
| **Zona de Flete** | `shipping_zones` | Polígonos o listas de códigos postales/colonias con tarifa fija de transporte y recargos por distancia o maniobra. |
| **Pedido** | `orders` | `id`, folio, `tenant_id`, `customer_id`, `status`, `blocked_from`, `blocked_until`, `expires_at`, `event_address`, `lat`, `lng`, `total_amount`, `balance_due`, `idempotency_key` (`UNIQUE` por tenant). |
| **Línea de Pedido** | `order_items` | Detalle congelado del pedido: `order_id`, `product_id`, cantidad pactada y precio unitario aplicado al momento de crear la orden. |
| **Despacho Logístico** | `fulfillments` | Asignación de entrega/recolección: `order_id`, `vehicle_id`, `employee_id`, fecha programada, `checklist_status`, `client_mutation_id` (idempotencia offline). |
| **Evidencia Fotográfica** | `evidences` | `fulfillment_id`, tipo (`delivery`, `pickup`, `damage`), `file_key` (en R2/S3), notas de daño, `client_mutation_id`, timestamp. |
| **Vehículo** | `vehicles` | Flotilla de transporte: `tenant_id`, placas, modelo, capacidad en volumen/peso, chofer predeterminado. |
| **Auditoría de Inventario** | `inventory_logs` | Trazabilidad física: `product_id`, tipo de ajuste (`broken`, `lost`, `restocked`, `repaired`), cantidad, responsable, referencia a evidencia en R2/S3. |
| **Conversación y Tokens** | `ai_conversations` | Auditoría de costos IA y estado de sesión: `tenant_id`, `wa_id`, `prompt_tokens`, `completion_tokens`, `estimated_cost_usd`, flag de escalado a humano, timestamp. |
| **Deduplicación Webhooks** | `webhook_messages` | Registro de `wamid` (`UNIQUE`) para garantizar idempotencia estricta ante reenvíos de Meta. |
| **Bitácora Inmutable** | `audit_logs` | Registro inmutable de fecha, `tenant_id`, usuario, acción y transiciones de estado en pedidos críticos. |

---

## 3. Máquina de estados del pedido

```mermaid
stateDiagram-v2
    [*] --> draft
    draft --> pre_reserved : IA crea pre-reserva (expires_at)
    pre_reserved --> expired : Job pg-boss vence sin pago
    pre_reserved --> cancelled : Admin rechaza
    pre_reserved --> confirmed : Admin valida anticipo
    confirmed --> cancelled : Cancelación aprobada por admin
    confirmed --> assigned : Admin asigna chofer y vehículo
    assigned --> cancelled : Cancelación aprobada por admin
    assigned --> loading : Chofer inicia checklist en bodega
    loading --> in_route : Chofer sale a ruta
    in_route --> delivered : Entrega con checklist + fotos a R2/S3
    delivered --> in_pickup : Recolección y auditoría de mermas
    in_pickup --> closed : Admin revisa reporte y cierra pedido
```

### Definición de los 11 estados

- **`draft`**: Datos recabados en la conversación sin bloqueo de inventario.
- **`pre_reserved`**: Inventario temporalmente retenido hasta `expires_at` (parametrizable entre 1 y 4 horas; propuesta piloto: 2 horas).
- **`confirmed`**: El administrador validó el anticipo externo. Se cancela el job de expiración en `pg-boss` y el stock queda bloqueado en firme.
- **`assigned`**: Pedido asociado a un chofer (`employee_id`) y vehículo (`vehicle_id`).
- **`loading`**: Chofer validando mobiliario en bodega con checklist.
- **`in_route`**: Vehículo en camino hacia el evento.
- **`delivered`**: Cliente recibió el mobiliario; evidencias subidas a R2/S3.
- **`in_pickup`**: Chofer en sitio recolectando y registrando posibles faltantes o roturas.
- **`closed`**: Mobiliario reintegrado al almacén y finiquito concluido; el stock regresa a disponible.
- **`expired`**: Estado terminal automático cuando vence `expires_at` sin confirmación del administrador.
- **`cancelled`**: Cancelación formal aprobada por el administrador.

### Modificaciones a pedidos confirmados o asignados

Si el cliente solicita cambios cuando el pedido ya está en `confirmed` o `assigned`:
1. La IA **no** muta el pedido directamente.
2. Evalúa disponibilidad del diferencial y crea una **solicitud de modificación** adjunta al pedido.
3. El administrador revisa el comparativo (mobiliario original vs. nuevo y diferencia económica) y al aprobar se ejecuta una transacción atómica que actualiza el pedido y el saldo.

---

## 4. Motor de disponibilidad por rangos temporales

El bloqueo de un pedido cubre todo el ciclo logístico, no solo las horas del evento:

$$\text{blocked\_from} = \text{fecha\_hora\_salida\_bodega} - \text{buffer\_carga}$$

$$\text{blocked\_until} = \text{fecha\_hora\_recoleccion} + \text{buffer\_limpieza\_mantenimiento}$$

### Fórmula de disponibilidad neta

Para un producto $P$ en un rango solicitado $[T_{\text{start}}, T_{\text{end}}]$:

$$\text{Disponibilidad}(P) = \text{total\_qty} - \text{damaged\_qty} - \text{missing\_qty} - \max_{t \in [T_{\text{start}}, T_{\text{end}}]} \left(\sum \text{qty\_comprometida}(P, t)\right)$$

Donde $\text{qty\_comprometida}$ incluye únicamente pedidos del mismo `tenant_id` con traslape temporal (`blocked_from < T_end AND blocked_until > T_start`) en estados:
- `confirmed`, `assigned`, `loading`, `in_route`, `delivered`, `in_pickup`
- `pre_reserved` **solo si** `expires_at > NOW()`

> **Índices recomendados:** Índice compuesto o `GiST` sobre `(tenant_id, tstzrange(blocked_from, blocked_until))` e índices parciales por estado activo para acelerar las consultas de traslape.

---

## 5. Control de concurrencia (prevención de sobreventas)

Para neutralizar condiciones de carrera cuando dos clientes intentan apartar las últimas unidades al mismo tiempo:

1. Encapsular toda creación o modificación de reserva en una transacción explícita:
   ```sql
   BEGIN TRANSACTION ISOLATION LEVEL READ COMMITTED;
   ```
2. Adquirir **bloqueo pesimista** sobre las filas maestras de los productos involucrados, ordenando por `id` para evitar *deadlocks*:
   ```sql
   SELECT id, total_qty, damaged_qty, missing_qty
   FROM products
   WHERE id IN (:product_ids) AND tenant_id = :current_tenant_id
   ORDER BY id
   FOR UPDATE;
   ```
3. Calcular la disponibilidad neta por traslapes dentro de la misma transacción.
4. Si alcanza el stock, insertar en `orders` y `order_items` y hacer `COMMIT`. Si no alcanza, hacer `ROLLBACK` seguro y responder que el inventario fue tomado instantes antes.

---

## 6. Motor de precios determinista y mermas

### Cálculo de precio (100% en backend)

$$\text{Total} = \sum (\text{PrecioItem} \times \text{DiasCobro}) + \text{TarifaZonaEnvio} + \text{RecargosManiobra}$$

- **Mobiliario y paquetes:** Precio base por jornada de 24 horas; días adicionales aplican tarifa decreciente parametrizable por negocio.
- **Fletes:** Tarifa fija por colonia/código postal o polígono mapeado; si está fuera de zona estándar, costo por kilómetro extra.
- **Recargos:** Maniobras especiales (pisos superiores sin elevador, entregas nocturnas entre 00:00 y 06:00).

### Mermas, roturas y faltantes

El inventario de cada producto se mantiene desglosado en `total_qty`, `damaged_qty` y `missing_qty`. Al reportar daños en `in_pickup` / cierre del pedido:
- Se incrementa `damaged_qty` o `missing_qty` sin alterar `total_qty` (conservando el historial contable de activos).
- Se inserta un registro auditado en `inventory_logs` vinculado a la evidencia fotográfica en R2/S3.
