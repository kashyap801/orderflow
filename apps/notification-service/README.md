# Notification Service

Owns `notifications`. Consumes the implemented domain event and records simulated email deliveries.

Implemented: a single `ORDER_CREATED` consumer with event-ID dedupe, notification history, read
state and simulated email delivery/resend.

Deferred future enhancements: additional Kafka consumers, retry topics and DLQ handling. The
optional unique `eventId` index prevents duplicate side effects for the active event.
