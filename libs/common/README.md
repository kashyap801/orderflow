# @orderflow/common

Cross-cutting NestJS building blocks used by all backend services.

Implemented:

- `validateEnvironment()` using class-validator (fails fast on missing/invalid env vars).
- Global exception filter with safe, structured error responses.
- JSON logger built on the NestJS `Logger` (no extra logging dependency).
- Correlation-ID middleware/interceptor (`X-Correlation-Id`).
- Health, Swagger and service bootstrap helpers.
- MongoDB, Redis and Kafka client modules used by the current services.
- Transactional outbox schema, append service and polling relay (`outbox`), currently wired into
  Order Service only.
- `DatabaseService.withTransaction()` for multi-document MongoDB transactions.

Fine-grained role guard primitives and shared idempotent-consumer (Inbox) helpers are future-design
reference topics and are not implemented here.

Rule: no business logic belongs here.
