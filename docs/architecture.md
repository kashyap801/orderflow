# Architecture

> **Start with [simple-architecture.md](simple-architecture.md)** for the current, short version.
> This document keeps the fuller boundary and data-ownership detail.

**Status:** Phase 3 core REST services are implemented and verified. The current additions are JWT
auth, the `ORDER_CREATED` Kafka notification, a transactional outbox in Order Service, Redis product
caching and a React frontend. Saga orchestration, DLQ, consumer retry topics, rate limiting and
distributed transactions remain **future enhancements**; their designs are retained in the reference
docs.

## 1. Context and goals

OrderFlow splits a storefront into four domain microservices plus an edge gateway. Goals:

- Independent deployability and data ownership (no shared tables, no cross-service joins).
- Server-side truth for money and stock: clients send product IDs and quantities only.
- Failure-aware APIs: guarded order transitions, atomic stock updates, idempotent payments.
- Deliberately simple, easy-to-trace design: one shared bootstrap, no service mesh, no Kubernetes,
  no CDC plugin.

## 2. Service boundaries

| Service | Bounded context | Owns now | Future / deferred work (reference) |
| --- | --- | --- | --- |
| API Gateway | Edge / API composition | No business DB; JWT verification, basic roles, routing and correlation | Redis rate-limit counters (not implemented) |
| Order Service | Identity + orders | `users`, `orders` (embedded items, status history), `outbox`, transactional `ORDER_CREATED` publisher | `processed_events`, saga state (not implemented) |
| Inventory Service | Catalogue + stock | `products` (price, `availableQuantity`, `reservedQuantity`, active flag) | `inventory_reservations`, `outbox`, `processed_events`, expiry worker (not implemented) |
| Payment Service | Money movement (simulated) | `payments` (status, refunds, history, `idempotencyKey`) | `payment_transactions`, `outbox`, `processed_events` (not implemented) |
| Notification Service | User communication | `notifications` (type, delivery status, read state, optional `eventId` dedupe) | Additional consumers, `processed_events` (not implemented) |
| Web | Presentation | React storefront, local cart (`localStorage`), auth token | None |

### Why identity lives in Order Service (implemented)

A dedicated Auth service would be a fifth domain service, contradicting the agreed service count.
Registration/login are customer-facing prerequisites to placing an order, and other services need
only a `userId` reference. Login and JWT issuance are implemented in the Order Service. The gateway
verifies the token, forwards `x-user-id` / `x-user-role`, and enforces `ADMIN` on product changes.
Fine-grained ownership checks remain future work.

## 3. Communication rules

### Current: synchronous REST

```mermaid
flowchart LR
  Web --> Gateway
  Gateway -->|"REST proxy"| Order
  Gateway -->|"REST proxy"| Inventory
  Gateway -->|"REST proxy"| Payment
  Gateway -->|"REST proxy"| Notification
  Order -->|"GET product (price + availability)"| Inventory
  Order --> OrderDB[("orderflow_order")]
  Inventory --> InventoryDB[("orderflow_inventory")]
  Payment --> PaymentDB[("orderflow_payment")]
  Notification --> NotificationDB[("orderflow_notification")]
```

| Interaction | Style | Current behavior |
| --- | --- | --- |
| Client → Gateway | REST `/api/v1` | Gateway verifies JWT on protected routes, forwards path/query/body and returns the upstream status and envelope |
| Client → Order | REST via gateway | Register/login, create/get/list/cancel, status and payment-status updates |
| Gateway → Inventory | REST | Catalogue CRUD, availability, atomic reserve/release/restock; `ADMIN` required for changes |
| Gateway → Payment | REST | Simulated process/refund, history and customer/order queries |
| Gateway → Notification | REST | Create, history, customer queries, read/resend |
| Order → Inventory | Synchronous lookup | Resolves `sku`, `name`, `priceCents` server-side and checks an availability snapshot; it does **not** reserve stock yet |
| Order → Kafka | One fact event | Publishes `order.created.v1` after the order is saved |

### Future: asynchronous commands/events (reference only)

```mermaid
flowchart LR
  Order -.->|"reservation/payment commands"| Kafka
  Kafka -.-> Inventory
  Kafka -.-> Payment
  Kafka -.-> Notification
  Kafka -.-> Order
```

Commands express intent (`inventory.reservation.requested`); events state facts
(`inventory.reservation.confirmed`). The shared envelope is defined and the Order Service publishes
`order.created.v1` through a transactional outbox; Notification consumes it. The remaining
commands/events above, Inventory/Payment publishing and the Saga remain deferred.

## 4. Deployment view

### Local development

- One Docker Compose network from `deploy/docker-compose.yml`.
- Gateway (3000) plus all four domain services (3001–3004) publish host ports for API/Swagger smoke
  tests. In hosted environments only the gateway is publicly exposed.
- One shared multi-stage image, `deploy/Dockerfile`, takes `SERVICE=<workspace-folder>` as a build
  arg: `order-service`, `inventory-service`, `payment-service`, `notification-service` or
  `api-gateway`. Compose passes that arg per service.
- MongoDB 7 runs as a single-node replica set (`rs0`) with four databases. Redis is enabled for
  Inventory product reads; Kafka is enabled for the Order producer and Notification consumer. Other
  services leave `REDIS_ENABLED` / `KAFKA_ENABLED` disabled.
- Each service has `/api/v1/health`, `/api/v1/health/ready`, Swagger at `/api/v1/docs`,
  config-driven env validation and graceful shutdown.
- Mongoose indexes are declared in schemas and created via `MONGODB_AUTO_INDEX`; no migration tool.

### Hosted

- GitHub is the source of truth and `.github/workflows/ci.yml` runs CI checks.
- `apps/web/vercel.json` provides the Vercel build config for the React frontend.
- Hosted backend notes in [../deploy/README.md](../deploy/README.md) are reference material; the
  repository does not configure a live backend host.
- MongoDB Atlas, managed Redis and managed Kafka are described in the deployment reference guide.
  Secrets come from platform secret stores, never from the repository.

## 5. Cross-cutting concerns

| Concern | Approach |
| --- | --- |
| Config | `@nestjs/config` + class-validator env schema in `@orderflow/common`; fail fast at boot |
| Bootstrap | Shared `bootstrapService()` applies global prefix `/api/v1`, ValidationPipe, CORS, filters, interceptor, Swagger and logging to every service |
| Logging | JSON lines via `AppLogger`; `correlationId` on every request response/log line |
| Errors | Global filter → `{ statusCode, code, message, correlationId }`; gateway preserves upstream status/envelope and emits the same shape with `BAD_GATEWAY` for unreachable upstreams |
| Validation | `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })`; DTOs reject client prices/totals and unknown fields |
| Correlation | Common middleware generates/accepts `X-Correlation-Id`; gateway forwards it to upstream services and rewrites the response envelope's `correlationId` |
| Auth | Gateway verifies JWT, forwards `x-user-id` / `x-user-role` and enforces `ADMIN` for product changes; services trust those internal headers |
| Rate limiting | Deferred to a future phase (Redis); no limiter active |
| Versioning | URL prefix `/api/v1`; future Kafka topic suffix `.v1` plus envelope `version` |
| Health | `/health` (liveness) and `/health/ready` (MongoDB/Redis/Kafka readiness) per service |
| Observability | Structured logs + correlation IDs now; OpenTelemetry listed as future work |

## 6. Consistency model

- Each service owns one MongoDB database and **never** queries another service's collections.
- Order creation resolves prices from Inventory over REST. If Inventory is unavailable, the
  request fails with the normalized gateway error (`502`) or the service's own upstream error.
- Inventory prevents overselling with an atomic conditional update:
  `availableQuantity >= quantity`, then `availableQuantity - quantity` and
  `reservedQuantity + quantity` in one document update. Release and restock use the inverse guards.
- Payment idempotency uses a unique `idempotencyKey`; duplicate or racing requests return the
  existing payment rather than charging twice.
- Only `order.created.v1` is active today, published asynchronously by the Order Service outbox
  relay; Notification deduplicates by `eventId`. Order creation and the outbox insert share one
  MongoDB transaction. No saga, Inbox or consumer retry/DLQ is implemented; those remain future
  work along with Inventory/Payment event publishing.

## 7. Key trade-offs

| Decision | Benefit | Cost |
| --- | --- | --- |
| Synchronous price lookup | Correct totals without trusting the client; simple to demo and test | Order creation depends on Inventory availability; no reservation is held yet |
| Atomic stock counters in one document | No oversell under concurrent reservations without a distributed lock | Reservation expiry is deferred to the future async workflow |
| Idempotency key on payment document | Duplicate charges prevented even with concurrent requests | One stored payment per business key; retries return the original outcome |
| Shared Dockerfile with `SERVICE` arg | One build/runtime definition for all backend deployables | All dist folders are copied into the runtime image (small, acceptable for this project) |
| Gateway forwards validation to services | Each domain service remains independently safe when called directly | Gateway does not pre-validate proxied bodies; its own controllers use the same ValidationPipe |
| JWT verification at gateway | One enforcement point for protected routes and simple `ADMIN` checks | Services trust forwarded internal headers; fine-grained ownership checks remain future work |

See [technical-decisions.md](technical-decisions.md) for the numbered ADRs and their current /
reference status.
