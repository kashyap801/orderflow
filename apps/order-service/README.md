# Order Service

Owns identity (`users`) and orders (`orders`).

Implemented: register/login with JWT issuance, orders with embedded items and status history,
guarded status transitions, server-side price lookup from Inventory, and transactional
`ORDER_CREATED` publishing through the shared outbox relay (`outbox` collection).

Order creation and its outbox event share one MongoDB transaction, so a failed transaction leaves
neither behind. Kafka failures leave the event `PENDING` for the relay to retry; the API response is
unchanged. Deferred future enhancements: saga orchestration and Kafka consumers for
inventory/payment events. Checkout currently uses synchronous REST.

## Payment attempts (increment 3.1.4.1)

The Order Service now owns a `payment_attempts` collection. This is additive: the existing
`orders` document, the legacy REST checkout sequence, and every existing order endpoint are
unchanged. The new endpoint is opt-in and is not wired into the storefront yet.

### Issuance endpoint

```http
POST /api/v1/orders/:orderId/payment-attempts
Authorization: Bearer <user JWT>
```

- Owner-only. `ADMIN` does not bypass ownership for issuance.
- No request body. Any body is ignored.
- Always returns `200` for both a new attempt and a reused active attempt.
- `data.created` is `true` only for the request whose insert won; reuse returns `false`.
- The success envelope is the existing `{ data, correlationId }` shape.

An active `PENDING` or `AUTHORIZED` attempt is reused even when its `deadlineAt` has passed.
Expiry and fence resolution belong to later increments, so issuance never infers that a Payment
intent is absent. A `FENCING` attempt returns `409 PAYMENT_ATTEMPT_FENCING`; a paid order or a
`PAID` attempt returns `409 PAYMENT_ALREADY_SUCCEEDED`.

### Amount units

`order.totalAmount` is already stored in **minor units (cents)**. It is computed from
`Inventory.priceCents * quantity`, and both fields are validated safe integers. Issuance copies
`order.totalAmount` directly into `attempt.amountCents`; it performs no floating-point conversion.

### Schema invariants

- `_id` and `attemptId` are the same string UUID.
- Statuses: `PENDING`, `AUTHORIZED`, `FENCING`, `ABANDONED`, `EXPIRED`, `PAID`.
- At most one active attempt per order: `activeAttemptKey = orderId` while the status is
  `PENDING`, `AUTHORIZED` or `FENCING`.
- Terminal transitions must atomically `$set` the terminal status/timestamp and
  `$unset: { activeAttemptKey: '' }` in the same update. `terminalPaymentAttemptUpdate()` in
  `src/orders/payment-attempt.schema.ts` provides that shape.
- Optional sparse fields (`paymentIntentId`, `fenceId`, `activeAttemptKey`) are omitted when unset.
  They must never be written as `null` or `''`; the schema rejects both.
- `{ orderId, attemptNumber }` is unique, so an attempt number is never reused.
- There is no TTL index; attempts are durable audit and recovery records.

### Attempt authorization token

The endpoint signs a short-lived JWT with the shared `JWT_SECRET`. Its claims are exactly:

```json
{
  "scope": "payment:attempt",
  "attemptId": "...",
  "authorizationId": "...",
  "orderId": "...",
  "userId": "...",
  "amountCents": 6000,
  "currency": "USD",
  "idempotencyKey": "payment-attempt:<orderId>:<attemptNumber>",
  "sub": "<userId>",
  "iat": 1765180000,
  "exp": 1765180300
}
```

- `authorizationId` is stable across token refreshes for the same attempt.
- The TTL is `PAYMENT_ATTEMPT_TOKEN_TTL_SECONDS` (default `300`, range `30`–`3600`) and overrides
  the module-level `JWT_EXPIRES_IN` only for this token.
- The token has no `role`, so it cannot be used on user-facing Order routes.
- Treat the token as a payment credential: never log it.

### Index migration (required before production use)

`MONGODB_AUTO_INDEX` is `false`, so indexes are **not** created at application startup. Run the
explicit migration and verify its output before enabling issuance in any environment. From the
repository root:

```bash
npm run build:order
npm run migrate:payment-attempt-indexes:dry-run --workspace=@orderflow/order-service   # preflight only
npm run migrate:payment-attempt-indexes --workspace=@orderflow/order-service
```

Or from `apps/order-service`:

```bash
npm run build
npm run migrate:payment-attempt-indexes:dry-run
npm run migrate:payment-attempt-indexes
```

The migration:

- connects only through `MONGODB_URI_ORDER`;
- refuses to create indexes when existing data would violate them;
- reports missing/null required fields, explicit `null` sparse fields, duplicate attempt ids,
  duplicate authorization/idempotency keys, duplicate `{orderId, attemptNumber}` pairs, and
  duplicate active keys;
- never deletes, updates or repairs records;
- verifies every index name, key, uniqueness and sparsity after creation;
- is safe to re-run.

The endpoint is not production-ready until the migration has been executed and independently
verified. Without the indexes the database-level concurrency guarantee does not exist.

Indexes created:

| Index | Options | Purpose |
| --- | --- | --- |
| `attemptId_1` | unique | attempt identity |
| `orderId_1_attemptNumber_1` | unique | no attempt-number reuse |
| `idempotencyKey_1` | unique | Payment idempotency binding |
| `authorizationId_1` | unique | stable authorization identity |
| `paymentIntentId_1` | unique, sparse | one Payment intent per attempt |
| `fenceId_1` | unique, sparse | one fence per attempt |
| `activeAttemptKey_1` | unique, sparse | one active attempt per order |
| `orderId_1_status_1` | — | order attempt history |
| `status_1_deadlineAt_1` | — | expiry/fence scans |
| `status_1_updatedAt_1` | — | recovery scans |

There is no TTL index. The schema declares the same definitions so `schema.indexes()` and the
migration cannot drift.

### Order index migration (reservation recovery)

The reservation-sync recovery scan needs its own index on `orders`. It is created by a separate,
non-destructive migration because `MONGODB_AUTO_INDEX` is `false`:

```bash
npm run build:order
npm run migrate:order-indexes:dry-run --workspace=@orderflow/order-service   # preflight only
npm run migrate:order-indexes --workspace=@orderflow/order-service
```

Or from `apps/order-service`:

```bash
npm run build
npm run migrate:order-indexes:dry-run
npm run migrate:order-indexes
```

The migration:

- connects only through `MONGODB_URI_ORDER`;
- plans only `reservationSync_operation_1_reservationSync.leaseUntil_1`
  (`{ "reservationSync.operation": 1, "reservationSync.leaseUntil": 1 }`) and never touches
  unrelated indexes;
- preflights an existing same-name index (verifying its key shape) and refuses to create a
  duplicate when the same key already exists under another name;
- never deletes, updates, repairs or drops records or indexes;
- verifies the index name, key and uniqueness after creation;
- is safe to re-run.

The index is non-unique, so there is no duplicate-data preflight. Dry-run performs the same
preflight and reports the planned index without writing.

### Concurrency

Correctness comes from the database, not an in-process lock:

- unique `{ orderId, attemptNumber }` prevents number reuse;
- unique sparse `activeAttemptKey` prevents two active attempts;
- concurrent issuance retries a duplicate-key or write conflict, re-reads the active attempt and
  returns the winner with `created: false`;
- a successful insert consumes exactly one attempt number;
- the row is inserted before the token is signed, so a signing or response failure never creates a
  second attempt; retrying reuses the durable row.

### Internal authorization, reconciliation and fence verification (increment 3.1.4.2)

The Payment Service now calls three Order Service internal routes through
`HttpPaymentOrderAuthorizer`. They are not part of the public API and are **not** forwarded by the
API Gateway (`/api/v1/internal/...` is not a gateway route).

#### Authentication

Every route requires a service bearer JWT signed with the shared `JWT_SECRET`:

- `role` must be `SERVICE`;
- `sub` must be exactly `payment-service`;
- `scope` must contain `orders:payment-attempts`.

User and admin bearer tokens are rejected by `ServiceTokenGuard`, which is separate from
`OrderActorGuard`. The existing user authentication path is unchanged.

#### Authorize: `POST /api/v1/internal/payment-attempts/:attemptId/authorize`

Request body (exactly the `CanonicalPaymentIntent` sent by Payment):

```json
{
  "attemptId": "...",
  "paymentIntentId": "...",
  "authorizationId": "...",
  "orderId": "...",
  "userId": "...",
  "amountCents": 6000,
  "currency": "USD",
  "idempotencyKey": "payment-attempt:<orderId>:<attemptNumber>"
}
```

The path `attemptId` must equal the body `attemptId`. All identifiers must be non-empty strings,
`amountCents` must be a safe integer `>= 0`, and `currency` must match `/^[A-Z]{3}$/`.

Response `200` with the standard envelope:

```json
{ "data": { "decision": "GRANTED" }, "correlationId": "..." }
```

Decisions (as interpreted by Payment):

- `GRANTED` — a conditional update moved `PENDING → AUTHORIZED`, set `paymentIntentId`, and set
  `authorizedAt`. Replaying the same request for the same intent returns `GRANTED` idempotently.
- `FENCED` — the attempt is `FENCING`, `ABANDONED`, `EXPIRED` or `PAID`, the order is cancelled or
  no longer payable, the attempt is past `deadlineAt`, or another attempt for the order is `PAID`.
  A `PAID` attempt reports `PAYMENT_ALREADY_SUCCEEDED`.
- `REJECTED` — the request names a different `paymentIntentId` than the one already bound. Order
  returns HTTP `422` with `PAYMENT_ATTEMPT_BINDING_MISMATCH`, which Payment records as `REJECTED`.

HTTP statuses: malformed DTO/path mismatch `400`, unknown attempt `404`, immutable binding mismatch
`422 PAYMENT_ATTEMPT_BINDING_MISMATCH`, retryable CAS exhaustion `503`. Payment maps `422` to
`REJECTED`; it never receives a grant for a mismatched binding.

#### Reconcile: `POST /api/v1/internal/payment-attempts/:attemptId/reconcile`

Same request body and authentication as authorize. This route is **read-only**.

- `GRANTED` — durably `AUTHORIZED` with the matching `paymentIntentId` and the order still eligible.
- `PENDING` — still `PENDING`, before `deadlineAt`, order eligible, and no `PAID` attempt exists.
- `FENCED` — `FENCING`, `ABANDONED`, `EXPIRED`, past deadline, order cancelled/not payable, or
  another attempt is `PAID`.
- `SUCCEEDED` — the attempt is durably `PAID`.
- `REJECTED` — inconsistent binding (HTTP `422`).

Reconcile never grants merely because an attempt exists, never revives a terminal attempt, and
never writes `PAID`. Repeated reconciliation is idempotent and does not update `lastReconciledAt`.

#### Fence verification: `POST /api/v1/internal/payment-attempts/:attemptId/fence/verify`

Request body:

```json
{ "paymentIntentId": "...", "fenceId": "..." }
```

Read-only. The response is positive only when the persisted attempt has the exact matching
`attemptId`, `paymentIntentId` and `fenceId` and is in a fence-bearing state (`FENCING`,
`ABANDONED` or `EXPIRED`):

```json
{
  "data": {
    "verified": true,
    "retryable": false,
    "attemptId": "...",
    "paymentIntentId": "...",
    "fenceId": "..."
  },
  "correlationId": "..."
}
```

A missing/mismatched fence returns `verified: false` with `retryable: false`. A `PAID` attempt always
returns a negative verification with `reason: "PAYMENT_ALREADY_SUCCEEDED"`. This endpoint never
creates, changes or clears a fence.

#### State and concurrency guarantees

- Every transition is a MongoDB conditional update (CAS), not a read-then-write decision.
- Authorize CAS requires `status: PENDING`, no existing `paymentIntentId`, and `deadlineAt > now`.
  Two concurrent requests therefore cannot bind two different intents to one attempt.
- The unique sparse `paymentIntentId` index prevents one Payment intent from being bound to two
  attempts; a duplicate-key conflict is reported as `422`.
- `activeAttemptKey` remains present for `PENDING`, `AUTHORIZED` and `FENCING`. This increment does
  not create terminal transitions; when it does (3.1.4.3), it must use
  `terminalPaymentAttemptUpdate()` so `activeAttemptKey` is `$unset` in the same update.
- A `PAID` attempt outranks a stale order document: authorize checks for a `PAID` attempt even when
  the order still says `paymentStatus: PENDING`.

#### Deferred work and current limitations

- Fence verification requires the attempt to carry the same `paymentIntentId`. The unbound-intent
  resolution added in 3.1.4.3 binds the intent before abandoning, so the verifier never has to
  approve an unbound fence.
- **Do not enable the new checkout path for fulfilment yet.** 3.1.4.3 adds fencing, expiry and
  recovery, but end-to-end fulfilment still requires verified inventory reservation (3.1.6).

## Payment attempt lifecycle, expiry and recovery (increment 3.1.4.3)

Increment 3.1.4.3 adds the transitions that 3.1.4.2 deliberately deferred: durable cancellation
fencing, durable expiry, unbound-intent resolution and a leased recovery worker. Every write remains
a MongoDB conditional update; no decision is made from a stale read.

### Cancellation fencing

`OrdersService.cancel()` and `PATCH /orders/:id/status` with `status: CANCELLED` call
`PaymentAttemptLifecycleService.fenceForCancellation(orderId)` **before** the order transition is
applied. The outcome is:

| Active attempt | Action | Order cancellation |
| --- | --- | --- |
| none | nothing to fence | proceeds |
| `PENDING` | CAS to `FENCING` with a fresh `fenceId` | proceeds; `authorize` can no longer grant because it requires `status: PENDING` |
| `AUTHORIZED` | resolve Payment first | see below |
| `FENCING` | existing fence is durable and never removed | proceeds; recovery resolves it |
| `PAID` | verified capture | **refused** with `409 PAYMENT_ALREADY_SUCCEEDED` |

For an `AUTHORIZED` attempt the Payment Service is consulted before anything is cancelled:

- verified capture (`SUCCESS`, `REFUNDED`, `PARTIALLY_REFUNDED`) → attempt becomes `PAID`, order
  `paymentStatus`/audit are updated, cancellation is refused;
- verified `FAILED` → attempt becomes `ABANDONED`, cancellation proceeds;
- intent still `PENDING` → the attempt is CAS-ed to `FENCING` with the intent id and a fence id,
  then the intent is abandoned through the Payment internal API;
- no intent exists → attempt becomes `ABANDONED`; nothing can capture;
- Payment unavailable or malformed → the request fails with
  `503 PAYMENT_RECONCILIATION_REQUIRED`; the attempt is untouched and the cancellation can be
  retried. An unknown answer is never treated as permission to cancel.

An order whose own `paymentStatus` is already `SUCCESS`/`REFUNDED`/`PARTIALLY_REFUNDED` is refused
before any Payment call. Fencing is idempotent: repeating a cancellation preserves the original
`fenceId`/`fencedAt` and never removes or replaces a fence.

### Durable expiry and issuance

- `PaymentAttemptLifecycleService.settleAttempt()` settles a `PENDING`/`AUTHORIZED` attempt only
  after `deadlineAt`. It never expires an attempt before its deadline.
- Terminal transitions use `terminalPaymentAttemptUpdate()` and therefore `$unset`
  `activeAttemptKey` in the same update. A new attempt may be issued immediately after `EXPIRED` or
  `ABANDONED`.
- A past-deadline attempt is always reconciled with Payment **before** it is expired, so a late
  capture is recorded as `PAID` instead of being expired.
- `PaymentAttemptsService.issue()` settles a past-deadline active attempt before reusing or
  replacing it. If settlement is deferred because Payment is unavailable, issuance fails with
  `503 PAYMENT_ATTEMPT_RECOVERY_REQUIRED` rather than handing out a token for a closed window.

### Unbound Payment intent resolution

An Order attempt may have reached Payment without persisting `paymentIntentId` (for example, the
Payment call succeeded but the Order write failed). The lifecycle resolves it through
`GET /api/v1/internal/payments/attempts/:attemptId`:

1. look up the intent by `attemptId` using the service-token conventions
   (`scope: payments:internal`, subject `order-service`);
2. validate the **complete** binding: `attemptId`, `orderId`, `userId`, `amountCents`, `currency`,
   `authorizationId`, `idempotencyKey`, and the stored `paymentIntentId` when one exists;
3. if found, CAS the attempt to `FENCING` binding the discovered `paymentIntentId` and a `fenceId`,
   then call abandon;
4. if `404`, no intent exists, so the attempt is durably expired/abandoned;
5. if the response is unavailable or malformed, the attempt stays recoverable and is retried.

A fence is only ever created for the exact intent that matches the attempt. A different intent is
never touched.

### Recovery worker

`PaymentAttemptRecoveryService` is **disabled by default** (`PAYMENT_RECOVERY_ENABLED=false`). When
enabled it runs a bounded batch on an interval and exits cleanly on `onModuleDestroy`; a lease left
behind by a crashed worker expires and becomes claimable again.

Candidates are `FENCING` attempts and `PENDING`/`AUTHORIZED` attempts whose deadline has passed.
Each candidate is claimed with a conditional lease (`recoveryOwner`, `recoveryLeaseUntil`,
`recoveryAttempts`), so two workers cannot process the same attempt. Only a conditional claim can
proceed; candidate selection is a hint, not a lock.

Per attempt:

- verified `SUCCESS` → attempt `PAID`, order `paymentStatus: SUCCESS`, payment audit entry with a
  manual-reconciliation note; terminal `PAID` is never overwritten;
- verified `FAILED` for a fenced/expired attempt → `ABANDONED` or `EXPIRED` and the active key is
  cleared;
- intent still `PENDING`, Payment unavailable, malformed binding or an unexpected error → the
  lease is released with bounded exponential backoff and the attempt is retried later.

### Success policy

A verified Payment `SUCCESS` is authoritative. The lifecycle records `PAID` on the attempt, sets the
order's `paymentStatus: SUCCESS`, and appends a `paymentAudit` entry whose note states that inventory
reservation was not verified and manual reconciliation is required. It deliberately does **not**
change the order status, mark the order fulfilment-ready, or invent a refund. This keeps the order in
its safest non-fulfilment state until inventory/fulfilment work verifies the reservation.

### Configuration

The recovery worker is the only new runtime switch. All values have safe defaults and are validated
at boot:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PAYMENT_RECOVERY_ENABLED` | `false` | opt-in switch for the worker |
| `PAYMENT_RECOVERY_INTERVAL_MS` | `60000` | polling interval (1000–3600000) |
| `PAYMENT_RECOVERY_LEASE_MS` | `120000` | per-attempt lease; must exceed the interval |
| `PAYMENT_RECOVERY_BATCH_SIZE` | `25` | candidates per batch (1–500) |
| `PAYMENT_RECOVERY_BACKOFF_MAX_MS` | `300000` | upper bound for retry backoff; at least the lease |
| `PAYMENT_RECOVERY_TIMEOUT_MS` | `5000` | Order→Payment internal call timeout |

No database migration is added: 3.1.4.3 reuses the attempt fields and indexes introduced by
3.1.4.1/3.1.4.2.

### Tests

The focused lifecycle suite (`test/payment-attempt-lifecycle.service.spec.ts`) uses the real
in-memory Mongo test database and covers cancellation-vs-authorization races, repeated/idempotent
cancellation, expiry clearing `activeAttemptKey`, issuance after expiry, unbound-intent discovery
without a stored `paymentIntentId`, Payment unavailable/malformed responses, verified `SUCCESS`
during cancellation and recovery, verified `FAILED`/still-`PENDING` recovery, lease contention
between two workers, and idempotent retries that never overwrite a terminal `PAID` attempt.

### Current limitations

- **No inventory reservation.** A verified payment does not make the order fulfilment-ready; the
  audit note records that manual reconciliation is required until increment 3.1.6.
- **Recovery is opt-in.** With `PAYMENT_RECOVERY_ENABLED=false`, `FENCING` attempts left by a
  cancelled order are not resolved until a deployment enables the worker (or reconciles manually).
  Late authorization is still denied by the fence.
- **Refund transitions are recorded only as an audit note.** Refund accounting and compensating
  inventory flows remain later work.
- **Legacy, non-attempt payments are unchanged.** The cancellation fence applies to the new payment
  attempt flow; the older payment-status endpoint keeps its existing behaviour.
- Runtime migration execution, deployment and end-to-end checkout verification were out of scope for
  this increment.
