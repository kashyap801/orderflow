# Inventory Service

Owns `products`, including catalogue fields and embedded stock counters.

Implemented: catalogue API, availability checks, atomic conditional reserve/release/restock with
oversell prevention, and a Redis product-read cache with invalidation on writes.

Deferred future enhancements: a separate reservations collection, expiry worker, outbox relay and
Kafka command consumers.
