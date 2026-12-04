# @orderflow/common

Cross-cutting NestJS building blocks used by all backend services.

Implemented:

- `validateEnvironment()` using class-validator (fails fast on missing/invalid env vars).
- Global exception filter with safe, structured error responses.
- JSON logger built on the NestJS `Logger` (no extra logging dependency).
- Correlation-ID middleware/interceptor (`X-Correlation-Id`).
- Health, Swagger and service bootstrap helpers.
- MongoDB, Redis and Kafka client modules used by the current services.

Fine-grained role guard primitives and shared outbox/idempotent-consumer helpers are future-design
reference topics and are not implemented here.

Rule: no business logic belongs here.
