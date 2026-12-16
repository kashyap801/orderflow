# Event-driven architecture (reference design)

> **Current scope:** only `order.created.v1` is implemented. Order commits it with the order through
> a transactional outbox and a polling relay publishes it; Notification consumes it and creates a
> notification with `eventId` dedupe. The larger topic catalogue, retry topics, DLQ and saga tracing
> below are **future enhancements** and are not implemented. See
> [simple-architecture.md](simple-architecture.md) for current behavior.

**Status:** implemented `ORDER_CREATED` subset in `libs/contracts`; the rest is retained as reference
design.

## Implemented today

| Topic | Producer | Consumer | Effect |
| --- | --- | --- | --- |
| `order.created.v1` | Order Service | Notification Service | Writes an `ORDER_CREATED` notification; duplicate `eventId` values are ignored |

Kafka is not part of checkout correctness. REST calls reserve stock, capture simulated payment and
confirm the order.

Sections 1–4 and 6–7 describe the future design unless explicitly marked as current. Section 5
documents the implemented Order Service outbox.

## 1. Delivery semantics (reference design)

- Kafka would provide **at-least-once** delivery; duplicates and redelivery are expected.
- Producers would assign a UUID `eventId`; consumers would deduplicate on
  `(eventId, consumerGroup)` in the same MongoDB transaction as their state change.
- Consumer offsets would be committed only after the DB transaction and dedupe insert succeed. If the
  process died between commit and Kafka offset commit, the redelivered event would be a no-op.
- Traffic would be keyed by `orderId` (or `productId` for catalogue events) so events for the same
  aggregate stay ordered within a partition.

## 2. Envelope (v1)

The implemented envelope in `libs/contracts` is:

```ts
export interface EventEnvelope<TPayload> {
  eventId: string;        // UUID, deduplication key
  eventType: string;      // e.g. 'order.created'
  version: 1;             // schema version
  correlationId: string;  // propagated from X-Correlation-Id, or generated at origin
  causationId?: string;   // optional eventId that triggered this event
  occurredAt: string;     // ISO-8601 UTC
  producer: string;       // e.g. 'order-service'
  payload: TPayload;
}
```

Versioning rules: additive optional fields bump nothing; breaking changes create `.v2` topics and a
new payload type. Consumers for v1 keep running until explicitly retired.

`causationId` is declared for future saga tracing. `ORDER_CREATED` leaves it unset because no
upstream event triggers it; the outbox stores whatever the producer supplies without rebuilding the
envelope.

## 3. Topic catalogue

| Topic | Type | Producer | Consumers | Status |
| --- | --- | --- | --- | --- |
| `order.created.v1` | fact | Order | Notification (creates a notification) | Implemented |
| `inventory.reservation.requested.v1` | command | Order | Inventory | Future reference |
| `inventory.reservation.confirmed.v1` | fact | Inventory | Order | Future reference |
| `inventory.reservation.failed.v1` | fact | Inventory | Order | Future reference |
| `payment.processing.requested.v1` | command | Order | Payment | Future reference |
| `payment.completed.v1` | fact | Payment | Order | Future reference |
| `payment.failed.v1` | fact | Payment | Order, Notification | Future reference |
| `order.confirmed.v1` | fact | Order | Inventory (finalize reservation), Notification | Future reference |
| `order.cancelled.v1` | fact | Order | Inventory (release), Notification | Future reference |
| `inventory.released.v1` | fact | Inventory | Order (audit/reconciliation) | Future reference |
| `payment.refund.requested.v1` | command | Order | Payment | Future reference |
| `payment.refunded.v1` | fact | Payment | Order, Notification | Future reference |
| `payment.refund.failed.v1` | **added** fact | Payment | Order (keeps order CONFIRMED, raises alert) | Future reference |

`payment.refund.failed.v1` is an addition to the suggested list: the brief requires refund handling
but provides no failure event. Without it, a failed refund would silently leave inconsistent state.

For each application topic, retry and dead-letter topics **would be created** in the future design:
`<topic>.retry.1`, `<topic>.retry.2`, `<topic>.dlq`. None are created today.

## 4. Flow diagram (reference design)

```mermaid
flowchart TD
  A["POST /orders"] --> B["order.created (fact)"]
  B --> C["inventory.reservation.requested"]
  C --> D{"stock available?"}
  D -->|yes| E["inventory.reservation.confirmed"]
  D -->|no| F["inventory.reservation.failed"]
  E --> G["payment.processing.requested"]
  G --> H{"payment captured?"}
  H -->|yes| I["payment.completed"]
  H -->|no| J["payment.failed"]
  I --> K["order.confirmed"]
  K --> L["reservation CONFIRMED"]
  K --> M["notification: confirmation"]
  J --> N["order.cancelled"]
  N --> O["release → inventory.released"]
  N --> P["notification: failure"]
  F --> N
```

## 5. Transactional outbox (implemented in Order Service)

```mermaid
sequenceDiagram
  participant H as Order handler
  participant DB as Order MongoDB
  participant R as Outbox relay
  participant K as Kafka

  H->>DB: startTransaction()
  H->>DB: insert order document
  H->>DB: insert outbox document (full envelope)
  H->>DB: commitTransaction()
  loop every OUTBOX_POLL_INTERVAL_MS
    R->>DB: claim oldest due row (lease via lockedUntil)
    R->>K: publish stored envelope (key = partitionKey)
    K-->>R: ack
    R->>DB: conditionally mark PUBLISHED
  end
  Note over R,DB: On failure the row returns to PENDING with attempts++ and a backoff availableAt
```

- `libs/common/src/outbox` owns the schema, append service and polling relay. Order Service is the
  only producer wired today; Inventory and Payment publishing remain deferred.
- Order creation and its `ORDER_CREATED` event are inserted with one Mongoose session
  (`DatabaseService.withTransaction`). A failed transaction persists neither the order nor the event.
- The relay publishes the stored envelope verbatim; it never rebuilds the wire payload. Kafka
  unavailability leaves the row `PENDING`, so the order remains created and the event is retried.
- Claims use an atomic `findOneAndUpdate` with a `lockedUntil` lease and a per-claim token. Finalizing
  is conditional on that token, so an expired lease can be reclaimed from a crashed publisher.
- Retry uses exponential backoff capped by `OUTBOX_BACKOFF_MAX_MS`, reusing
  `KAFKA_RETRY_BASE_DELAY_MS`. `OUTBOX_ENABLED` and `KAFKA_ENABLED` must both be true for the relay
  to run; otherwise events stay pending.
- Delivery is at-least-once. A crash after Kafka acknowledges but before the row is marked
  `PUBLISHED` republishes the same `eventId`. Notification already deduplicates by `eventId`.
- Current limitations: one relay instance per service (per-aggregate ordering is not guaranteed
  across instances), no Inbox/`processed_events`, no retry topics or DLQ, and no automatic
  retention cleanup of published rows.

## 6. Consumer retries and DLQ (reference design)

1. Consumer receives event, checks `processed_events`; if present → ack, no work.
2. Handler runs in a DB transaction; on success, insert dedupe row and commit.
3. On transient failure (DB/Kafka unavailable, 5xx): publish envelope to `retry.1` with delay, ack
   original, then `retry.2`, then `dlq` after 3 attempts.
4. On permanent failure (validation/schema mismatch): publish straight to `<topic>.dlq`.
5. DLQ messages are logged with full envelope and correlation ID. No automatic replay is planned;
   a replay script is a future improvement.

## 7. Idempotency layers

| Layer | Key | Effect | Status |
| --- | --- | --- | --- |
| HTTP checkout | `(userId, idempotencyKey)` | Same request returns same order, no duplicates | Future reference; orders have no idempotency key |
| Reservation | `(orderId, productId)` unique | Duplicate reservation command is a no-op | Future reference; no reservation collection |
| Payment | `idempotencyKey` unique | Duplicate capture request returns the existing payment | Implemented |
| Consumer | `(eventId, consumerGroup)` | Duplicate delivery never re-applies side effects | Future reference; no `processed_events` collection |
| Notification | `eventId` unique | No duplicate notification for an event | Implemented |

## 8. Event flow invariants (reference design)

- A state transition and its outgoing event(s) would be committed together.
- A consumer would never write another service's collections.
- Commands could be ignored if they no longer apply to the current state (e.g. release for an
  already-released reservation), but the event would still be recorded as processed.
- Every event would keep the originating `correlationId` so the whole saga can be traced in logs.

Current implementation invariant: `OrdersService.create` inserts the order and its `ORDER_CREATED`
outbox envelope in one MongoDB transaction. The polling relay publishes the stored envelope
asynchronously and retries with backoff; Notification deduplicates by `eventId`. Other services still
use direct REST calls and do not publish events.
