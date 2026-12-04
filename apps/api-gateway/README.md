# API Gateway

Single public entry point. Owns **no business database**.

Implemented: JWT verification, `ADMIN` checks on product changes, REST proxy to the four domain
services, correlation IDs, upstream error normalization, route introspection and Swagger. A
gateway-local assistant module exposes `POST /api/v1/assistant/chat`; it optionally ranks real
Inventory catalogue products with a local Ollama model and otherwise uses deterministic matching.
Explicit INR/USD price bounds are parsed and filtered before ranking; ambiguous or
currency-less amounts are not guessed. The frontend never calls Ollama directly.

Production requires a strong `JWT_SECRET` (32+ characters, not a known default); local development
retains the existing fallback. When `ASSISTANT_PROVIDER=ollama`, `OLLAMA_BASE_URL` must be an http(s)
origin without credentials, path, query or fragment. Inventory catalogue lookups are bounded by
`ASSISTANT_CATALOG_TIMEOUT_MS` (default 3000 ms).

Deferred future enhancements: Redis rate limiting, deeper request-schema validation for arbitrary
proxied routes and fine-grained RBAC. Domain services remain responsible for validating their own
DTOs; the assistant DTO is validated locally.
