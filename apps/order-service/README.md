# Order Service

Owns identity (`users`) and orders (`orders`).

Implemented: register/login with JWT issuance, orders with embedded items and status history,
guarded status transitions, server-side price lookup from Inventory, and the `ORDER_CREATED` Kafka
publisher.

Deferred future enhancements: saga orchestration, outbox relay and Kafka consumers for
inventory/payment events. Checkout currently uses synchronous REST.
