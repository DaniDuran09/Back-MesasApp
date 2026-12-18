# WhatsApp Cloud API, Asistente de IA y Colas (`pg-boss`)

Especificación técnica para la integración oficial con **Meta WhatsApp Cloud API**, procesamiento asíncrono con **`pg-boss`** y el orquestador de **IA con Tool Calling determinista**.

---

## 1. Integración con WhatsApp Cloud API (Oficial)

- **Ruta aprobada:** **WhatsApp Cloud API oficial (Meta Tech Provider)**. Quedan descartadas categóricamente librerías no oficiales (como Baileys) por violación de ToS y riesgo de bloqueo permanente.
- **Piloto (Fases 0–5):** Alta asistida manual vinculando WABA y `Phone Number ID` en PostgreSQL con una SIM dedicada nueva para el negocio piloto.
- **Fase 6 (Multi-negocio):** Autoservicio web mediante **Meta Embedded Signup v4** (OAuth popup / FBE).
- **Permisos de Meta requeridos:**
  - `whatsapp_business_messaging` (envío y recepción transaccional de mensajes y plantillas)
  - `whatsapp_business_management` (gestión programática de WABA, números y plantillas)
  - `business_management` (requerido en Fase 6 para Embedded Signup multi-negocio)

### Regla de ventana de 24 horas y plantillas

- **Ventana activa (`<= 24 h` desde el último mensaje del cliente):** Se permiten respuestas conversacionales de texto libre generadas por la IA y confirmaciones operativas inmediatas.
- **Ventana cerrada (`> 24 h`):** El backend tiene **prohibido** despachar texto libre. Todo contacto saliente (recordatorio de recolección, aviso de chofer en camino) debe enviarse obligatoriamente usando **plantillas de categoría "Utilidad"** previamente aprobadas en Meta.

---

## 2. Flujo de Webhooks, Deduplicación y Debounce

```mermaid
sequenceDiagram
    participant C as Cliente (WhatsApp)
    participant M as Meta Cloud API
    participant W as Webhook Router
    participant DB as PostgreSQL
    participant Q as pg-boss
    participant AI as Adaptador LLM

    C->>M: Envía 3 mensajes seguidos en 3s
    M->>W: POST /webhooks/whatsapp (X-Hub-Signature-256)
    W->>W: 1. Verifica HMAC SHA-256 sobre raw body (401 si falla)
    W->>DB: 2. Inserta wamid (UNIQUE) para deduplicar
    W-->>M: 3. Responde HTTP 200 OK (< 500 ms)
    W->>Q: 4. Encola/reprograma debounce (key = tenant+wa_id, delay = 4s)
    Note over Q: Si llega otro mensaje antes de 4s,<br/>cancela el timer previo y reprograma
    Q->>AI: 5. Concatena mensajes pendientes y hace 1 sola llamada al LLM
    AI->>M: Envía respuesta consolidada por Graph API
```

### Requisitos obligatorios del endpoint de Webhook

1. **Verificación inicial (`GET /webhooks/whatsapp`):** Responder al reto `hub.challenge` validando `META_WEBHOOK_VERIFY_TOKEN`.
2. **Firma criptográfica (`POST /webhooks/whatsapp`):** Calcular HMAC SHA-256 del cuerpo crudo (**raw body**, sin parsear antes) con `META_APP_SECRET` y comparar en tiempo constante contra `X-Hub-Signature-256`. Si no coincide, abortar con `401 Unauthorized`.
3. **Deduplicación estricta:** Registrar el `wamid` en PostgreSQL con restricción `UNIQUE`. Si Meta reenvía el mismo webhook, responder `200 OK` sin volver a procesarlo.
4. **Respuesta rápida:** Devolver `HTTP 200 OK` en **menos de 500 ms** delegando todo el procesamiento pesado a `pg-boss`.
5. **Debounce (3 a 6 segundos, default 4 s):** Agrupa ráfagas de mensajes consecutivos del mismo cliente (`wa_id`) en una única invocación al LLM.

---

## 3. Jobs programados en `pg-boss`

`pg-boss` opera sobre PostgreSQL (`SKIP LOCKED`) eliminando Redis en el MVP. Los jobs principales son:

| Job | Disparador | Acción |
| :--- | :--- | :--- |
| `whatsapp.process-turn` | Webhook entrante (con debounce de 4 s) | Consolida mensajes pendientes del `wa_id`, invoca al adaptador LLM y despacha la respuesta. |
| `orders.pre-reserve-warning` | Programado al crear `pre_reserved` (`expires_at - 30..60 min`) | Envía notificación push de alta prioridad al administrador advirtiendo que la pre-reserva está por vencer. |
| `orders.expire-pre-reserve` | Programado en `expires_at` (1 a 4 h) | Si el pedido sigue en `pre_reserved`, cambia el estado a `expired`, libera el inventario y registra en `audit_logs`. *(Se cancela si el admin confirma antes).* |
| `whatsapp.send-retry` | Falla transitoria de Graph API | Reintentos exponenciales con límite de intentos y registro de error en Sentry. |

---

## 4. Asistente de IA ("La IA conversa; el backend decide")

### Adaptador LLM agnóstico

El módulo `ai-assistant` define una interfaz agnóstica para poder alternar entre **Claude 3.5 Haiku**, **GPT-4o mini** o **Gemini Flash** (según costo y latencia) mediante JSON Schema estricto de *Tool Calling* directo (sin MCP en MVP).

### Contexto compacto inyectado en cada turno

1. **System Prompt base:** Personalidad, fecha/hora actual del sistema (para desambiguar fechas relativas como *"el próximo sábado"* a `YYYY-MM-DD`), reglas del negocio, políticas de flete y límites de alcance.
2. **Catálogo activo condensado:** Nombres, códigos internos, categorías y características esenciales (sin volcar inventarios masivos).
3. **Historial conversacional recortado:** Últimos **6 a 10 mensajes** del hilo.
4. **Parámetros del inquilino:** Nombre comercial, origen de flete, zona horaria y moneda local.

---

## 5. Catálogo de herramientas (Tools) del asistente

| Herramienta | Parámetros obligatorios | Parámetros opcionales | Acción ejecutada por el backend |
| :--- | :--- | :--- | :--- |
| `buscar_catalogo` | Ninguno | `categoria`, `termino_busqueda` | Consulta artículos activos y retorna descripciones, especificaciones y precios unitarios oficiales. |
| `consultar_disponibilidad` | `items` (array `id` + `cantidad`), `fecha_inicio`, `fecha_fin` | Ninguno | Ejecuta el motor temporal en PostgreSQL y retorna disponibilidad booleana y stock restante por ítem. |
| `cotizar` | `items`, `fecha_inicio`, `fecha_fin` | `codigo_postal`, `colonia`, `lat`, `lng`, `maniobras` | Ejecuta el motor determinista de precios (mobiliario + flete + recargos) y devuelve un `quote_id` efímero (vigencia 30 min). |
| `crear_prerreserva` | `items`, `fecha_inicio`, `fecha_fin`, `direccion_evento`, `idempotency_key` | `notas_entrega`, `quote_id` | Ejecuta transacción `FOR UPDATE`, inserta pedido en `pre_reserved` con `expires_at`, agenda jobs en `pg-boss` y envía push al admin. |
| `modificar_prerreserva` | `pedido_id`, `items_nuevos`, `idempotency_key` | `fecha_nueva` | Revalida disponibilidad del diferencial y actualiza la reserva **solo si** el pedido sigue en `pre_reserved`. |
| `guardar_datos_cliente` | `nombre_completo` | `telefono_alterno`, `correo`, `direccion_habitual` | Actualiza la ficha en `customers` vinculada al `wa_id`. |
| `consultar_estado_pedido` | `pedido_id` o `wa_id` | Ninguno | Retorna el estado actual del pedido en lenguaje amigable. |
| `escalar_a_humano` | `motivo` | `resumen_caso` | Pausa la IA para esa conversación y emite alerta prioritaria push al administrador. |

---

## 6. Reglas de seguridad, idempotencia y escalado

1. **Idempotencia obligatoria (`idempotency_key`):** Toda tool que muta estado (`crear_prerreserva`, `modificar_prerreserva`, `escalar_a_humano`) utiliza un hash determinista:
   ```text
   hash(tenant_id + wa_id + fecha_inicio + fecha_fin + items_serializados)
   ```
   Si el LLM reintenta por timeout, el backend devuelve el resultado original sin duplicar reservas.
2. **Blindaje contra alucinaciones de precios:** `crear_prerreserva` **nunca** acepta montos enviados por el LLM; el backend recalcula desde cero o exige un `quote_id` interno vigente (`<= 30 min`).
3. **Inyección forzada de `tenant_id`:** El LLM nunca conoce ni envía `tenant_id`; siempre lo inyecta el backend a partir del webhook autenticado.
4. **Control de costos y tope mensual:** Cada invocación persiste `prompt_tokens`, `completion_tokens` y `estimated_cost_usd` en `ai_conversations`. Si un tenant supera su tope mensual, la IA se desactiva automáticamente y conmuta a escalado humano directo.
5. **Escalado a humano forzado:** La IA cede control inmediatamente si:
   - El cliente muestra molestia o pide hablar con una persona.
   - Solicita descuentos fuera de política.
   - Ocurren 2 fallas consecutivas de disponibilidad en productos alternativos.
   - Se superan **15 intercambios** en la misma sesión sin llegar a cotización formal.
6. **Cumplimiento con políticas de IA de Meta:** Si el cliente pregunta, la IA debe identificarse claramente como asistente automatizado y ofrecer escalado a humano.
