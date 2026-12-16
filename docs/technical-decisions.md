# Technical decisions (ADRs)

Each decision: context → decision → trade-off. Revise here when implementation changes.

> **Simplified scope:** ADR-005, ADR-012 and ADR-016 describe deferred advanced patterns. ADR-006
> (Order Service outbox) and ADR-017 (transactions) are implemented for order creation; their
> Inventory/Payment and saga extensions remain deferred. ADR-008, ADR-010, ADR-013, ADR-015,
> ADR-018 and ADR-019 are partly or wholly reference designs. Current choices are summarised in
> [simple-architecture.md](simple-architecture.md).

### ADR-001 — npm workspaces monorepo

**Context:** multiple services and shared types. **Decision:** plain npm workspaces
(`apps/*`, `libs/*`) with a single lockfile and `tsconfig.base.json` path aliases.
**Trade-off:** less tooling than Nx/Turborepo (no task graph/cache), but fully transparent and no
extra dependency. Build/lint scripts use `--workspaces --if-present`.

### ADR-002 — Four domain services + one edge gateway

**Context:** brief says four microservices but lists five components. **Decision:** Order, Inventory,
Payment, Notification are the four domain microservices; API Gateway is edge infrastructure with no
business DB. **Trade-off:** gateway is still independently deployable, but not counted as a domain
service. Documented in README to avoid confusion.

### ADR-003 — Identity owned by Order Service

**Context:** registration/login required, but no Auth service in the agreed count. **Decision:**
`users` collection and JWT issuance live in Order Service; gateway verifies JWT statelessly.
**Trade-off:** identity is coupled to order domain and all services share the JWT secret; extracting
an Auth service later is a contained change (one collection + auth module).

### ADR-004 — Separate MongoDB databases, one cluster

**Context:** data ownership requirement. **Decision:** four MongoDB databases (`orderflow_*`) in one
cluster; one Mongoose schema set per service; no cross-service collection reads or `$lookup`; UUID
string references only. **Trade-off:** strong ownership with simple local setup; one cluster is a
local SPOF (fine for dev). Atlas can split services into separate clusters later without code changes
to the contracts.

### ADR-005 — Saga orchestration in Order Service (deferred)

**Context:** multi-service order workflow with compensations. **Decision (future):** orchestration
with explicit state machine and guarded transitions; services would publish facts.
**Trade-off:** coordinator logic is centralized (testable), but Order Service is more complex than
pure choreography. Mitigated by keeping logic in a state machine + small handlers, not one giant
class. **Current status:** not implemented; checkout uses synchronous REST.

### ADR-006 — Transactional outbox with polling relay (implemented in Order Service)

**Context:** avoid losing events between DB commit and Kafka publish. **Decision:** outbox collection
+ relay polling with a `lockedUntil` lease (~1 s), no Debezium.
**Trade-off:** simple and dependency-free; slightly higher latency and DB polling load vs CDC.
**Current status:** implemented in Order Service for `ORDER_CREATED`; Inventory and Payment
publishing remain deferred. Delivery is at-least-once, so consumers must deduplicate by `eventId`.

### ADR-007 — Atomic document update for concurrency

**Context:** prevent overselling under concurrent reservations. **Decision:** one atomic MongoDB
`findOneAndUpdate` with `$inc` and an `{ availableQuantity: { $gte: qty } }` filter, plus schema
`min: 0` validators. **Trade-off:** DB is authoritative and correct; Redis reservation locks are an
optional future optimization only and never a source of truth.

### ADR-008 — Redis for catalogue cache (current); coordination deferred

**Context:** Redis requested. **Decision (current):** catalogue cache only (TTL 300 s, invalidated on
product change). No payments or inventory truth. **Future reference:** rate limiting and optional
short-lived per-product locks were considered but are not implemented.
**Trade-off:** stale catalogue possible for ≤TTL; documented and acceptable for product names/prices,
but checkout re-validates price against the service.

### ADR-009 — JWT verification at gateway

**Context:** internal services must not be callable by outsiders. **Decision:** shared HS256 secret
from env; gateway validates JWT and forwards `x-user-id` / `x-user-role`; gateway enforces `ADMIN` on
product changes; internal ports are unexposed in hosted topologies and published locally only for
smoke tests. Domain services trust the forwarded headers. **Trade-off:** secret distribution must be
managed; no key rotation endpoint yet. Service-side revalidation was considered as defence in depth
but is not implemented.

### ADR-010 — Explicit payment simulation flag

**Context:** realistic payment demo without a real provider. **Decision:** the payment request accepts
`simulate?: 'SUCCESS' | 'FAILURE'`; absence defaults to success. No flag is stored on the order and no
artificial delay is applied. **Trade-off:** deterministic testable failure path; the flag is demo-only
and must never exist in a real payment integration.

### ADR-011 — Client-side cart

**Context:** cart page required, no Cart service agreed. **Decision:** localStorage cart; server
re-prices items at checkout from Inventory. **Trade-off:** no cross-device sync; simpler architecture.

### ADR-012 — Idempotency and deduplication (partly deferred)

**Context:** Kafka duplicates and client retries. **Decision (current):** payment idempotency uses a
unique `idempotencyKey`; notifications deduplicate by optional `eventId`. **Decision (future):**
dedupe keys at HTTP checkout, reservation, generic consumer and notification layers (see event
docs). **Trade-off:** extra collections and indexes would be added for the full design; the current
subset covers the implemented flows.

### ADR-013 — Tight dependency set

**Context:** "avoid unnecessary libraries". **Decision:** no Nx/Turborepo, no native `bcrypt` (use
`bcryptjs`), no `nestjs-pino` (thin JSON logger), no Testcontainers (DB tests use
`mongodb-memory-server`), no Kafka UI, no migration tool. Mongoose is the only added ODM dependency;
Swagger via `@nestjs/swagger`. **Trade-off:** slightly more glue code, fewer opaque tools and simpler
CI.

### ADR-014 — API versioning in URL, events in topic suffix

**Context:** compatible evolution. **Decision:** `/api/v1/...` at gateway; `*.v1` topics plus
`version` in envelope. **Trade-off:** two places to bump for breaking changes, but both are explicit.

### ADR-015 — Integer minor units for money

**Context:** currency precision without extra libraries. **Decision:** money is stored as integer
minor units (`amountCents: number`, safe-integer validation) and the `ORDER_CREATED` payload carries
`totalAmountCents` as an integer. The UI applies display formatting. **Trade-off:** no floating-point
money bugs and no BSON `Decimal128` serialization complexity. **Reference note:** decimal-string
transport was considered in the earlier design but is not used by the implemented event.

### ADR-016 — Refund-before-release (deferred)

**Context:** cancellation of a paid order. **Decision (future):** refund completes before stock is
released; a failed refund restores `CONFIRMED`. The design includes `payment.refund.failed.v1`.
**Trade-off:** slightly longer cancellation flow; avoids freeing stock for a charged customer.
**Current status:** not implemented; cancellation is a guarded status transition with simulated
payment/refund APIs called by the client.

### ADR-017 — MongoDB replica set for transactions (implemented for Order outbox)

**Context:** the planned saga needs atomic state change + outbox insert per service. **Decision:**
use Mongoose sessions / multi-document transactions; local Compose runs MongoDB as a single-node
replica set `rs0`, hosted uses Atlas M10+ (verify tier support before choosing a cheaper tier).
**Trade-off:** slightly more setup than a standalone mongod, but atomicity without distributed
transactions. **Current status:** the Order Service uses `DatabaseService.withTransaction` for order
creation plus its outbox insert; other services still use single-document writes.

### ADR-018 — Embed 1:few owned data

**Context:** order items, product stock and payment/refund/history data are read with their parent.
**Decision:** embed `items` and `history` in `orders`, stock counters in `products`, and `refunds` /
`history` in `payments`. A separate `order_status_history` collection is a future design if the
timeline becomes unbounded. **Trade-off:** no cross-collection joins and simpler writes; embedded
arrays must stay small and are validated by DTO/schema rules.

### ADR-019 — Managed hosting split (planned; not configured here)

**Context:** frontend and long-running backend services have different deployment needs.
**Planned decision:** GitHub source + CI checks; Vercel hosts the static React app (build config
included in this repository); backend Docker services use a managed host; MongoDB Atlas, managed
Redis and managed Kafka provide data infrastructure. **Trade-off:** multiple vendor dashboards and
cost, but independent deploys and no self-managed stateful infrastructure. Local Docker Compose
mirrors the service topology; hosted details in the deployment guide are reference material.

### ADR-020 — Gateway-local AI assistant with local Ollama

**Context:** a shopping assistant needed natural-language recommendations without a new
microservice, paid API dependency, direct browser-to-Ollama call, or changes to domain contracts.
**Decision:** add an `AssistantModule` to the API Gateway. It fetches real active products from
Inventory, applies parsed INR/USD price constraints before ranking, asks a locally installed Ollama
model to rank only those product IDs, and renders answers from the Inventory payload. A deterministic
keyword scorer is used when Ollama is unset or fails; the endpoint stays JWT-protected and the
catalogue UI shows a sign-in prompt to anonymous users. No FX conversion is attempted, and ambiguous
or currency-less amounts are reported instead of guessed.
**Trade-off:** gateway code grows slightly and ranking quality is limited by a small local model and
literal Inventory search, but product truth remains with Inventory, no new service is deployed, and
the system works without optional local infrastructure.
