# Database design

> **Current scope:** active collections are `users`, `orders` (with embedded history), `outbox`
> (Order Service only), `products`, `payments` and `notifications`. The `processed_events`,
> `reservations`, `order_status_history` and saga-related structures below are **deferred reference
> designs** and are not implemented. See [simple-architecture.md](simple-architecture.md) for current
> behavior.

**Status:** implemented core schemas plus the Order Service outbox, with deferred reference sections.

## 1. Ownership rules

- One MongoDB cluster locally (single-node replica set `rs0`) and on Atlas, **four databases**:
  `orderflow_order`, `orderflow_inventory`, `orderflow_payment`, `orderflow_notification`.
- Each service has its own Mongoose schema set and connects with its own `MONGODB_URI_*`.
- Cross-service references are **plain string IDs only**: no cross-database lookups, no `$lookup`
  across services, no shared collections.
- `_id` is a UUID string (`{ type: String, default: createId }`) so IDs in MongoDB, REST responses and
  Kafka events are identical — no ObjectId mapping layer.
- Timestamps use `timestamps: true` → `createdAt` / `updatedAt` as `Date`.
- Money is stored as **integer minor units** (`amountCents: number`, safe-integer validation). The
  `ORDER_CREATED` payload carries `totalAmountCents` as an integer; the earlier decimal-string
  transport idea remains a reference note in ADR-015.
- Schemas use `strict: true`, `required`, `enum`, `min`, `maxlength` and `unique` / index rules as
  appropriate. Unique rules are real MongoDB indexes, not application-only checks.
- Soft deletes are not used: products are deactivated with `active=false`, and cancellation is an
  order status transition.
- Multi-document transactions are used **only by Order Service** for order creation plus its outbox
  insert (ADR-017). Other services still perform single-document writes.

## 2. Logical ownership map

```mermaid
erDiagram
  USERS ||--o{ ORDERS : places
  ORDERS ||--|{ ORDER_ITEMS : "embeds"
  ORDERS ||--|{ ORDER_HISTORY : "embeds"
  PRODUCTS ||--|| STOCK : "embeds"
  PAYMENTS ||--|{ REFUNDS : "embeds"
  PAYMENTS ||--|{ PAYMENT_HISTORY : "embeds"
  ORDERS ||--o| PAYMENTS : paid_by
  ORDERS ||--o{ NOTIFICATIONS : generates
```

Relationships drawn between services are **logical only**. `ORDER_ITEMS`, `ORDER_HISTORY`, `STOCK`,
`REFUNDS` and `PAYMENT_HISTORY` are embedded subdocuments, not separate collections.

`OUTBOX` is implemented for the Order Service (section 5). `RESERVATIONS` and `PROCESSED_EVENTS` are
part of the deferred design in sections 6–7.

## 3. Implemented collections

### `users` (`orderflow_order`)

| Field | Type | Validation / notes |
| --- | --- | --- |
| `_id` | string UUID | PK |
| `email` | string | required, lowercase, trimmed, **unique index** |
| `passwordHash` | string | required (bcryptjs) |
| `role` | string enum | `USER` / `ADMIN`, default `USER` |
| `createdAt`, `updatedAt` | Date | timestamps |

### `orders` (`orderflow_order`)

| Field | Type | Validation / notes |
| --- | --- | --- |
| `_id` | string UUID | PK |
| `orderId` | string UUID | required, **unique index** |
| `userId` | string | required, logical reference to `users` |
| `items` | array of subdocuments | embedded, `productId`, `sku`, `name`, `quantity`, `unitPriceCents`, `lineTotalCents` |
| `totalAmount` | number | required, `min: 0`, safe integer |
| `status` | string enum | `PENDING`, `CONFIRMED`, `PROCESSING`, `SHIPPED`, `DELIVERED`, `CANCELLED`, `FAILED` |
| `paymentStatus` | string enum | `PENDING`, `SUCCESS`, `FAILED`, `REFUNDED`, `PARTIALLY_REFUNDED` |
| `history` | array of subdocuments | embedded `{ status, note?, at }` entries |
| `paymentAudit` | array of subdocuments | embedded `{ paymentId, status, source, at }` entries; additive, optional for orders created before this field, no migration required |
| `createdAt`, `updatedAt` | Date | timestamps |

Indexes: unique `{ orderId: 1 }`, `{ userId: 1, createdAt: -1 }` and `{ status: 1, createdAt: -1 }`.

Duplicate `productId` values are rejected by DTO validation before insert. There is no
`idempotencyKey`, `simulationFailureHint`, `reservationExpired` field or separate
`order_status_history` collection in the implemented schema.

### `products` (`orderflow_inventory`)

| Field | Type | Validation / notes |
| --- | --- | --- |
| `_id` | string UUID | PK (also the `productId` used in events) |
| `name` | string | required, trimmed, max 120 |
| `description` | string | optional, max 1000 |
| `priceCents` | number | required, `min: 0`, safe integer |
| `sku` | string | required, trimmed, uppercase, **unique index**, max 64 |
| `availableQuantity` | number | required, `min: 0`, safe integer |
| `reservedQuantity` | number | required, default `0`, `min: 0` |
| `active` | boolean | required, default `true` |
| `createdAt`, `updatedAt` | Date | timestamps |

Price is the **source of truth**. Order Service reads it at checkout over REST and snapshots it into
`orders.items[].unitPriceCents`. Redis is used only by Inventory to cache product reads; it is not
read by Order Service.

Indexes: unique `{ sku: 1 }` and `{ active: 1, name: 1 }`.

### `payments` (`orderflow_payment`)

| Field | Type | Validation / notes |
| --- | --- | --- |
| `_id` | string UUID | PK |
| `paymentId` | string UUID | required, **unique index** |
| `orderId` | string | required, indexed |
| `userId` | string | required, indexed |
| `amountCents` | number | required, `min: 0`, safe integer |
| `currency` | string | required, default `USD`, max 3 |
| `status` | string enum | `PENDING`, `SUCCESS`, `FAILED`, `REFUNDED`, `PARTIALLY_REFUNDED` |
| `idempotencyKey` | string | required, **unique index** |
| `failureReason` | string | optional, max 500 |
| `refunds` | array of subdocuments | embedded `{ refundId, amountCents, reason?, createdAt }` |
| `history` | array of subdocuments | embedded `{ status, note?, at }` |
| `createdAt`, `updatedAt` | Date | timestamps |

Indexes: unique `paymentId`, unique `idempotencyKey`, `{ userId: 1, createdAt: -1 }` and
`{ orderId: 1, createdAt: -1 }`.

### `notifications` (`orderflow_notification`)

| Field | Type | Validation / notes |
| --- | --- | --- |
| `_id` | string UUID | PK |
| `notificationId` | string UUID | required, **unique index** |
| `userId` | string | required, indexed |
| `type` | string enum | `ORDER_CREATED`, `ORDER_CONFIRMED`, `PAYMENT_SUCCESS`, `PAYMENT_FAILED`, `ORDER_CANCELLED`, `REFUND_COMPLETED` |
| `subject` | string | required, max 200 |
| `message` | string | required, max 2000 |
| `metadata` | object | default `{}` |
| `eventId` | string | optional, sparse **unique index** for event dedupe |
| `deliveryStatus` | string enum | `PENDING`, `SENT`, `FAILED` |
| `deliveryMessageId` | string | optional |
| `deliveredAt`, `readAt` | Date | optional |
| `createdAt`, `updatedAt` | Date | timestamps |

Indexes: unique `notificationId`, unique sparse `{ eventId: 1 }`, `{ userId: 1, createdAt: -1 }` and
`{ type: 1, createdAt: -1 }`.

## 4. Current concurrency and oversell prevention

Reservation uses one atomic document update (no Mongoose session in the current implementation):

```ts
const updated = await ProductModel.findOneAndUpdate(
  { _id: id, active: true, availableQuantity: { $gte: quantity } },
  { $inc: { availableQuantity: -quantity, reservedQuantity: quantity } },
  { new: true },
);
if (updated === null) throw new InsufficientStockError(id);
```

Schema `min: 0` validators plus the `{ availableQuantity: { $gte: quantity } }` filter prevent
overselling under concurrent requests. Redis locks are never the source of truth (ADR-007).

## 5. `outbox` (Order Service; Inventory and Payment deferred)

Implemented in the Order Service. `OrdersService.create` inserts the order and its `ORDER_CREATED`
envelope in one MongoDB transaction; `OutboxRelay` publishes asynchronously through `KafkaService`.
Inventory and Payment keep the same design for a later increment.

| Field | Type | Validation / notes |
| --- | --- | --- |
| `_id` | string UUID | PK; equals `eventId` |
| `eventId` | string UUID | required, max 128 |
| `topic` | string | required, max 128 |
| `eventType` | string | required, max 128 |
| `version` | number | required, min 1 |
| `aggregateId` | string | required, max 128 (usually `orderId`) |
| `partitionKey` | string | required, max 128 (usually `orderId`) |
| `correlationId` | string | required, max 128 |
| `causationId` | string | optional, max 128 |
| `occurredAt` | Date | required; event time used for ordering |
| `envelope` | object | required, full `EventEnvelope`, published verbatim |
| `status` | string enum | `PENDING`, `PUBLISHING`, `PUBLISHED`; default `PENDING` |
| `attempts` | number | required, default 0; incremented on claim |
| `availableAt` | Date | required; backoff gate for the next claim |
| `lockedUntil` | Date | optional; relay lease while `PUBLISHING` |
| `claimedBy` | string | optional; per-claim token |
| `lastError` | string | optional, max 2000 |
| `lastAttemptAt` | Date | optional |
| `publishedAt` | Date | optional; set only on `PUBLISHED` |

Indexes:

- `{ status: 1, availableAt: 1, createdAt: 1 }` for the claim scan.
- `{ status: 1, lockedUntil: 1 }` for expired-lease recovery.
- `{ aggregateId: 1, createdAt: 1 }` for debugging and per-aggregate ordering.

Relay claim (atomic conditional update with a lease):

```ts
const event = await OutboxModel.findOneAndUpdate(
  {
    status: { $in: ['PENDING', 'PUBLISHING'] },
    availableAt: { $lte: new Date() },
    $or: [{ lockedUntil: { $exists: false } }, { lockedUntil: { $lte: new Date() } }],
  },
  {
    $set: { status: 'PUBLISHING', lockedUntil: new Date(Date.now() + leaseMs), claimedBy: token },
    $inc: { attempts: 1 },
  },
  { sort: { createdAt: 1 }, new: true },
);
```

After Kafka acks, the row becomes `PUBLISHED` with `publishedAt`; a failure returns it to `PENDING`
with `lastError` and an exponential-backoff `availableAt`. Finalization is conditional on
`claimedBy`, so a crashed relay's lease can be reclaimed. Published rows are not automatically
deleted yet; retention cleanup is deferred.

## 6. Deferred reference: `processed_events` (all consumers)

**Not implemented.** Notification currently deduplicates with its optional unique `eventId` index.
The full design below is retained for future consumers.

| Field | Type | Validation / notes |
| --- | --- | --- |
| `eventId` | string UUID | part of compound unique key |
| `consumerGroup` | string | part of compound unique key |
| `processedAt` | Date | required |

Unique compound index `{ eventId: 1, consumerGroup: 1 }`. No TTL: dedupe would need to outlive any
replay window.

## 7. Deferred reference: `reservations` (Inventory)

**Not implemented.** Stock counters are updated atomically in `products`; no reservation document is
created today.

| Field | Type | Validation / notes |
| --- | --- | --- |
| `_id` | string UUID | PK |
| `orderId` | string UUID | required (logical reference) |
| `productId` | string UUID | required (logical reference to `products._id`) |
| `quantity` | number | required, `min: 1`, integer |
| `status` | string enum | `ACTIVE`, `CONFIRMED`, `RELEASED`, `EXPIRED` |
| `expiresAt` | Date | required |
| `createdAt`, `updatedAt` | Date | timestamps |

Indexes:

- Unique `{ orderId: 1, productId: 1 }` — duplicate reservation commands become no-ops.
- `{ status: 1, expiresAt: 1 }` — future expiry worker scan.
- `{ orderId: 1 }` — future confirm/release lookup.

Expired reservations would be retained for audit; a partial TTL index could be added later for
cleanup.

## 8. Transaction boundaries

**Implemented for order creation.** `OrdersService.create` wraps the `orders` insert and the
`outbox` append in one `session.withTransaction()`:

1. Order create → insert `orders` + `outbox` documents (implemented).
2. Reservation → `$inc` product stock + insert `reservations` + `outbox` (deferred).
3. Payment capture/refund → update `payments` + append embedded transaction + `outbox` (deferred).
4. Consumer handling → update own document(s) + insert `processed_events` (deferred).

The outbox relay publishes after the transaction commits, so Kafka is never called inside the
transaction. The remaining boundaries arrive with the saga and Inbox work.

## 9. Schema/index bootstrapping

- No migration tool: Mongoose schemas define indexes; `Model.init()` / startup index sync builds
  them (`MONGODB_AUTO_INDEX` in local development, explicitly managed in production).
- Index changes are reviewed in code review; no destructive collection drops in this project.
- No seed script is committed; products can be created through the Inventory API.
