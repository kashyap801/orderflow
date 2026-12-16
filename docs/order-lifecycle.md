# Order lifecycle: current REST flow and future saga design

> **Current scope:** the implemented lifecycle is the REST status flow
> `PENDING` → `CONFIRMED` → `PROCESSING` → `SHIPPED` → `DELIVERED`, with transitions to `CANCELLED`
> or `FAILED` where allowed, and history embedded in each `orders` document. Order creation persists
> `ORDER_CREATED` through the transactional outbox. The saga state machine, reservations and other
> outbox events below are **future enhancements**. See [simple-architecture.md](simple-architecture.md)
> for current behavior.

**Status:** the REST status flow is implemented; the distributed saga design below is reference-only.

## Current REST status flow

- `POST /api/v1/orders` creates an order as `PENDING` after a synchronous price lookup from Inventory.
- The client reserves stock, processes a simulated payment, then calls
  `PATCH /api/v1/orders/:id/status` with `{ "status": "CONFIRMED" }`.
- Guarded transitions also allow `PROCESSING`, `SHIPPED`, `DELIVERED`, `CANCELLED` and `FAILED`.
- `orders.history[]` records each status change with an optional note and timestamp.
- `ORDER_CREATED` is appended to the outbox in the order transaction and published asynchronously as
  a notification side effect; it does not drive the lifecycle.

## 1. State machine (reference design)

```mermaid
stateDiagram-v2
  [*] --> PENDING: checkout accepted
  PENDING --> INVENTORY_RESERVED: reservation confirmed
  PENDING --> CANCELLED: reservation failed / expired
  INVENTORY_RESERVED --> PAYMENT_PROCESSING: capture command emitted
  PAYMENT_PROCESSING --> PAYMENT_CAPTURED: payment.completed
  PAYMENT_PROCESSING --> CANCELLED: payment.failed or expired
  PAYMENT_CAPTURED --> CONFIRMED: confirmed + reservation finalized
  CONFIRMED --> CANCELLING: customer/admin cancels
  CANCELLING --> CONFIRMED: refund failed (rolled back)
  CANCELLING --> CANCELLED: refund completed
  INVENTORY_RESERVED --> CANCELLED: cancellation before payment
  CANCELLED --> [*]
```

In the future design, every transition would write the new status **and** its outgoing outbox event(s)
in one transaction. Transitions would be guarded: an event applicable to an older state would be
ignored if the order had moved on.

## 2. Happy path (reference design)

1. Customer registers/logs in with Order Service (JWT issued there; the gateway verifies it).
2. Customer browses the catalogue (`GET /api/v1/inventory/products`).
3. Cart is held client-side; checkout sends `{ userId, items: [{ productId, quantity }] }`. There is
   no generic `Idempotency-Key` header support.
4. Order Service loads authoritative prices from Inventory over REST, computes total, and would
   insert `orders` + `outbox(order.created, inventory.reservation.requested)` as **PENDING**.
5. `201 Created` would return immediately with `PENDING`; the saga would continue asynchronously.
6. Inventory would consume the reservation command, run the conditional update, insert a reservation
   row (`ACTIVE`, `expiresAt = now + RESERVATION_TTL_MINUTES`) and publish
   `inventory.reservation.confirmed`.
7. Order would transition `INVENTORY_RESERVED` → `PAYMENT_PROCESSING`, emitting
   `payment.processing.requested` (amount, orderId, idempotencyKey, simulation hint).
8. Payment would insert a payment row (unique `idempotencyKey`), simulate processing, set `SUCCESS`
   or `FAILED`, and publish `payment.completed` / `payment.failed`.
9. On `payment.completed`, Order would move to `CONFIRMED` and emit `order.confirmed`.
10. Inventory would mark the reservation `CONFIRMED`; Notification would write and "send" the
    confirmation.
11. Customer would poll `GET /api/v1/orders/:id` and see `CONFIRMED`.

## 3. Failure scenarios and compensations (reference design)

| Scenario | Detection | Compensation | Final state |
| --- | --- | --- | --- |
| Insufficient stock | Conditional update affects 0 rows | `inventory.reservation.failed` → no charge attempted | `CANCELLED` |
| Product missing / inactive | Catalogue lookup 404 | `inventory.reservation.failed` | `CANCELLED` |
| Payment failed | `payment.failed` | Emit `order.cancelled` → Inventory releases stock → Notification failure email | `CANCELLED` |
| Duplicate checkout | Unique `(userId, idempotencyKey)` | Return existing order (same `201`/`200` body) | unchanged |
| Duplicate Kafka delivery | `(eventId, consumerGroup)` dedupe | Ack without side effects | unchanged |
| Kafka handler failure | Exception in consumer | Retry topics → DLQ; state unchanged until success | pending transition |
| Reservation expires before payment | Expiry worker | `inventory.reservation.failed(EXPIRED)` + release; Order cancels if still PENDING/INVENTORY_RESERVED | `CANCELLED` |
| Reservation expires while payment in flight | `reservationExpired=true` on order | When `payment.completed` arrives, auto-refund instead of confirming | `CANCELLING` → `CANCELLED` |
| Customer cancels confirmed order | `POST /orders/:id/cancel` | `payment.refund.requested` → `payment.refunded` → `order.cancelled` → stock release + email | `CANCELLED` |
| Refund fails | `payment.refund.failed` | Restore `CONFIRMED`, log alert; stock stays reserved | `CONFIRMED` |
| Outbox publish fails | Relay `attempts`/`lastError` | Retry; never drop; alert after threshold | eventual |

## 4. Reservation timeout reconciliation (reference design)

The future expiry worker would scan the MongoDB reservation collection with:

```ts
{ status: 'ACTIVE', expiresAt: { $lt: new Date() } }
```

It would mark matches `EXPIRED`, release stock atomically and emit `inventory.released` plus
`inventory.reservation.failed`. TTL (default 15 min) is deliberately much larger than the payment
simulation window, so expiry-during-payment would be rare but explicitly handled:

- Order would store `reservationExpired` when the expiry event arrived during `PAYMENT_PROCESSING`.
- On `payment.completed` with that flag, Order would emit `payment.refund.requested` rather than
  `order.confirmed`. Refunding rather than re-reserving is safer because stock may already be sold.

## 5. Cancellation ordering rule (reference design)

For a **confirmed** order, refund would come first; inventory would be released only after
`payment.refunded`. This prevents freeing stock while the customer has still been charged. For an
**unpaid** order, release would happen immediately via `order.cancelled`.

## 6. Order history

The implemented `orders` documents embed a `history[]` array of
`{ status, note?, at }` entries. `GET /api/v1/orders/:id` returns the current state plus this
timeline, which makes state transitions easy to audit.

The future design in this document uses a separate `order_status_history` collection; that
collection is **not implemented**.

## 7. Why orchestration, not choreography (reference design)

Order Service would own the workflow state and decide the next command, which would make state guards
and compensations explicit and testable in one place. Services would remain autonomous: they would
only react to commands and publish facts about their own data. The orchestrator would hold no other
service's tables.
