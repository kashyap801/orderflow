# Payment Service

Owns `payments` and embedded refund/history data. No real gateway integration.

Implemented: simulated capture and failure, idempotency by unique `idempotencyKey`, full/partial
refunds and status history.

Deferred future enhancements: outbox relay and Kafka consumers for `payment.processing.requested`
and `payment.refund.requested`.
