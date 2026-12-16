# Payment Service

Owns `payments` and embedded refund/history data. No real gateway integration.

Implemented: simulated capture and failure, idempotency by unique `idempotencyKey`, full/partial
refunds and status history.

## Authentication and authorization (Stage 1)

Every `PaymentsController` route is guarded by `PaymentActorGuard`, which verifies the bearer JWT
locally with the shared `JWT_SECRET` (the same pattern as the order service). Identity headers
forwarded by the gateway are never trusted.

- A `USER` may process payments only for their own `userId`.
- A `USER` may read only their own payments; `GET /payments` is always scoped to the caller's
  identity, even when a different `userId` is supplied in the query string.
- `ADMIN` may read any payment and filter lists by customer.
- `POST /payments/:id/refunds` is `ADMIN`-only in this stage; there is no customer refund flow and
  refunds are not yet propagated to the order service.

### Idempotency

A replay of an existing `idempotencyKey` is returned only when `userId`, `orderId` and
`amountCents` match the original request. Any other reuse returns `409 Conflict` with a generic
message, so a caller cannot probe or retrieve another user's payment through a predictable key.

## Simulated outcomes (`simulate`)

`POST /payments/process` still accepts `simulate: 'SUCCESS' | 'FAILURE'` so the existing local
checkout demo keeps working. Current limitations:

- The caller chooses the outcome; the service does not contact a provider, so a simulated
  `SUCCESS` is not evidence that money moved.
- `amountCents` is caller-supplied and is not cross-checked against the order total until the
  order-service verification stage lands.
- Authentication now proves *who* is asking, not *whether the payment is real*.

Safe separation proposed for a later stage:

1. Extract a `PaymentProcessor` interface with a simulated implementation used only for local/demo
   environments and a real provider implementation for production.
2. Gate the simulated implementation behind an explicit non-production flag (for example
   `PAYMENT_SIMULATION_ENABLED`, default `false` in production), or reject `simulate` whenever
   `NODE_ENV=production`.
3. Remove `simulate` from the public contract once a provider/webhook path exists; the client
   should only initiate, never choose, the outcome.

Deferred future enhancements: outbox relay and Kafka consumers for `payment.processing.requested`
and `payment.refund.requested`.

## New-mode checkout (Order-coordinated attempts)

`POST /payments/process` supports two mutually exclusive modes:

- **Legacy:** omit both `attemptId` and `attemptAuthorization`. The service creates the payment in
  its requested terminal state (`SUCCESS` or `FAILED` from `simulate`) with no Order call. `USER`
  callers may only process their own `userId`; `ADMIN` retains the legacy override. Legacy payments
  have no `attemptId`, `authorizationId`, `authorizedAt`, `resolvedAt`, `requestedOutcome` or
  `requestedFailureReason`.
- **New mode:** supply both `attemptId` and `attemptAuthorization` together. New-mode attempts are
  owner-only — an `ADMIN` bearer token cannot submit them. Supplying only one field returns `400`,
  and an explicit `null` for either field is also rejected with `400`.

`attemptAuthorization` is a short-lived JWT issued by the Order Service with scope
`payment:attempt`. It must carry the canonical claims `attemptId`, `authorizationId`, `orderId`,
`userId`, `amountCents`, `currency`, `idempotencyKey` and be signed with the shared `JWT_SECRET`.
The service verifies the signature and every claim before doing anything else. An expired token is
accepted only to reconcile a *pre-existing* intent; it cannot create a new one (`410 Gone`).

### PENDING-before-authorization

Every new-mode request first persists a `PENDING` payment with the canonical intent and the
requested simulated outcome. Only then does Payment call Order to authorize the attempt:

1. `GRANTED` → mark `authorizedAt`, then apply the persisted requested outcome (`SUCCESS`/`FAILED`).
2. Authorizer-level `REJECTED` / verified Order `FENCED` → terminal `FAILED`.
3. Timeout, transport failure, `404`, `5xx` / `UNKNOWN` → leave the intent `PENDING` and return `503`
   so a retry can reconcile it.

Only definitive, verified outcomes write a terminal status. All terminal writes use a conditional
`status: 'PENDING'` update; a concurrent processor or abandoned intent cannot overwrite a winning
terminal state. Retries replay an existing terminal payment, and a valid token retries authorization
while an expired token reconciles against Order.

## Internal service endpoints

These routes are under `/internal/payments`, are not forwarded by the API Gateway, and are guarded
by `ServiceTokenGuard`:

| Endpoint | Purpose |
| --- | --- |
| `GET /internal/payments/attempts/:attemptId` | Look up the durable payment intent. |
| `POST /internal/payments/attempts/:attemptId/abandon` | Fail a still-`PENDING` intent after a verified Order fence. Body: `{ fenceId, reason? }`. |

A caller must present a bearer JWT with `role: 'SERVICE'`, a non-empty `sub`, and scope
`payments:internal`. User/admin tokens are rejected. Abandonment calls Order's `fence/verify` route
and requires an exact echo of `fenceId`, `attemptId` and `paymentIntentId`; an unverifiable fence
returns `503` (retryable) or `409` (stale/mismatched), and a terminal payment is returned unchanged
with `transitioned: false`. The service token Payment sends to Order uses role `SERVICE` and scope
`orders:payment-attempts`.

The HTTP timeout for those Order calls is `PAYMENT_ORDER_TIMEOUT_MS` (positive integer, default
`5000` ms). Invalid values fail configuration validation at startup instead of being treated as
retryable transport failures.

## MongoDB index migration

`MONGODB_AUTO_INDEX` remains `false` by default and the application never calls `syncIndexes()`.
The sparse unique `attemptId` index must be created explicitly before any new-mode traffic; without
it, concurrent duplicates can bypass the idempotency race safeguard.

1. Build the service: `npm run build:payment`.
2. Set `MONGODB_URI_PAYMENT` in the shell environment (never read from a committed secret file).
3. Run the migration: `npm run migrate:attempt-index --workspace=@orderflow/payment-service`.

The migration aggregates non-null `attemptId` values, stops with a diagnostic listing duplicates,
and never deletes or modifies payment records. It then creates `attemptId_1` with `unique: true,
sparse: true` and verifies the resulting index. Re-running is safe when an equivalent index already
exists. Verify manually with:

```js
db.payments.getIndexes().filter((i) => i.name === 'attemptId_1')
```

Expect exactly one entry with `unique: true` and `sparse: true`. Legacy payments without an
`attemptId` field are excluded from the constraint.

### Payment idempotency index migration

The legacy checkout path relies on the unique non-sparse `idempotencyKey_1` index declared in
`payment.schema.ts`. With `MONGODB_AUTO_INDEX=false`, it must be created explicitly before traffic:

```bash
npm run build:payment
npm run migrate:idempotency-index:dry-run --workspace=@orderflow/payment-service   # preflight only
npm run migrate:idempotency-index --workspace=@orderflow/payment-service
```

The migration:

- verifies an existing `idempotencyKey_1` by name, key pattern, `unique: true` and `sparse: false`;
- aborts if that name has a conflicting shape, or if the same key exists under another name;
- aborts if duplicate non-null `idempotencyKey` values exist, listing them in the diagnostic;
- aborts if **any** payment document has a missing or null `idempotencyKey`;
- treats a missing `payments` collection as empty so a fresh deployment can create it;
- never updates, deletes or backfills payment documents, and never drops or renames indexes;
- creates `{ idempotencyKey: 1 }` as `idempotencyKey_1` with `unique: true, sparse: false` only
  after every preflight passes, then verifies the resulting index.

Re-running is safe when the index already has the expected shape. Verify manually with:

```js
db.payments.getIndexes().filter((i) => i.name === 'idempotencyKey_1')
```

Expect exactly one entry with `unique: true` and no `sparse` flag. This migration was implemented
but **has not been executed** in this increment; it is never invoked by build, test, startup or
deployment.

## Dependency on Order Service contracts

New-mode checkout cannot succeed end-to-end until the Order Service implements:

- `POST /api/v1/internal/payment-attempts/:attemptId/authorize`
- `POST /api/v1/internal/payment-attempts/:attemptId/reconcile`
- `POST /api/v1/internal/payment-attempts/:attemptId/fence/verify`

They must accept Payment's service token, return the `{ data: ... }` envelope with the documented
decision/fence fields, and issue the `payment:attempt` tokens described above. Until then, legacy
mode and the payment read/refund/history APIs remain the usable paths.
