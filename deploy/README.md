# Deployment guide

**Status:** Phase 3 local deployment is implemented and verified. One parameterized backend image
builds the gateway and all four domain services; Docker Compose runs MongoDB, Redis, Kafka and the
five NestJS deployables. The simplified track adds a Vercel build for `apps/web`; hosted backend
details below remain reference material.

> **Local development only:** `deploy/docker-compose.yml` is intentionally a local development
> stack. It uses a development JWT fallback, MongoDB without authentication, debug logging and
> host-published service ports. Do **not** use it as a production deployment. Hosted details below
> are reference material and require a separate hardened configuration.

## 1. Hosting model

| Concern | Local development | Hosted |
| --- | --- | --- |
| Source | Working copy | **GitHub** monorepo with a CI workflow; branch protection is configured in GitHub settings |
| Web | Vite dev server on `5173` (simple app in this track) | **Vercel** static build from `apps/web` |
| Backend | Docker Compose, ports 3000–3004 | Render notes are reference only; not required for this track |
| Database | MongoDB 7 single-node replica set `rs0` | MongoDB Atlas notes are reference only |
| Cache / limits | Redis 7 container for product reads only | Managed Redis notes are reference only |
| Messaging | Kafka 3.x KRaft container for `ORDER_CREATED` only | Managed Kafka notes are reference only |
| Secrets | `.env` (gitignored) | Vercel/Render/GitHub Actions secret stores |

Planned hosted topology (reference only; not configured in this repository):

```mermaid
flowchart LR
  GH["GitHub monorepo<br/>Actions CI checks"] -->|auto-deploy planned| G["Render<br/>api-gateway"]
  GH -->|auto-deploy planned| O["Render<br/>order-service"]
  GH -->|auto-deploy planned| I["Render<br/>inventory-service"]
  GH -->|auto-deploy planned| P["Render<br/>payment-service"]
  GH -->|auto-deploy planned| N["Render<br/>notification-service"]
  C["Client"] --> G
  G --> O
  G --> I
  G --> P
  G --> N
  O --> A[("MongoDB Atlas")]
  I --> A
  P --> A
  N --> A
```

## 2. Local Docker Compose (Phase 3 scope)

Files:

- `docker-compose.yml`: MongoDB replica set `rs0`, Redis, Kafka, API Gateway, Order, Inventory,
  Payment and Notification services. The infrastructure-only workflow starts just the `mongo`,
  `mongo-init`, `redis` and `kafka` services from this same file.
- `Dockerfile`: one shared multi-stage image. Build stage runs `npm run build`; runtime stage
  installs production deps and copies all service `dist` folders. `SERVICE` selects the entrypoint:
  `node apps/${SERVICE}/dist/main.js`.

Commands from the repository root:

```powershell
npm run dev:infra     # infrastructure only
npm run dev:gateway   # local gateway process on 3000
npm run dev:order     # local Order Service process on 3001
npm run dev:inventory # local Inventory Service process on 3002
npm run dev:payment   # local Payment Service process on 3003
npm run dev:notification # local Notification Service process on 3004
npm run dev:stack     # build and run infrastructure + all five backend containers
npm run dev:down      # stop and remove containers/networks
```

The gateway's optional AI assistant defaults to the deterministic fallback provider, so Compose does
not require Ollama. To enable local semantic ranking, set `ASSISTANT_PROVIDER=ollama`; no Ollama
container is added. Compose passes gateway variables `ASSISTANT_PROVIDER`, `OLLAMA_BASE_URL`,
`OLLAMA_MODEL`, `OLLAMA_TIMEOUT_MS` and `ASSISTANT_CATALOG_TIMEOUT_MS`, with `host.docker.internal`
mapped to the host gateway. On Linux, bind Ollama to `0.0.0.0:11434` so it accepts container
traffic. The React UI never calls Ollama directly.

Compose runs MongoDB as a **replica set** for Atlas parity and future transactional/outbox work.
Current services do not use multi-document transactions.

The service containers deliberately ignore the host-side `MONGODB_URI_*` values from `.env`, which
point at `localhost`. Compose uses separate `MONGODB_URI_*_COMPOSE` variables with internal
`mongodb://mongo:27017/...` defaults, so copying `.env.example` to `.env` cannot break container
database access. To point the Compose stack at MongoDB Atlas, set the four
`MONGODB_URI_ORDER_COMPOSE`, `MONGODB_URI_INVENTORY_COMPOSE`, `MONGODB_URI_PAYMENT_COMPOSE` and
`MONGODB_URI_NOTIFICATION_COMPOSE` values in the environment used by Compose; the host-side
`MONGODB_URI_*` values remain unchanged for local Node processes.

```yaml
mongo:
  image: mongo:7
  command: ['--replSet', 'rs0', '--bind_ip_all']
  healthcheck:
    test: ["CMD-SHELL", "mongosh --quiet --eval \"db.adminCommand('ping')\""]
  volumes:
    - mongo-data:/data/db
```

A one-time init container runs `rs.initiate({_id:'rs0',members:[{_id:0,host:'mongo:27017'}]})`.
`depends_on` health conditions gate services on Mongo readiness. Local Compose intentionally runs
MongoDB **without auth**: enabling authorization together with a replica set requires a shared
`keyFile`, which adds secret handling to local development. Hosted Atlas clusters keep
authentication enabled, with credentials supplied only through `MONGODB_URI_*` secrets.

Host ports published by `docker-compose.yml`:

| Port | Service |
| --- | --- |
| 27017 | MongoDB `rs0` |
| 6379 | Redis |
| 9092 | Kafka |
| 3000 | API Gateway |
| 3001 | Order Service |
| 3002 | Inventory Service |
| 3003 | Payment Service |
| 3004 | Notification Service |

All five backend services expose `/api/v1/health`, `/api/v1/health/ready` and `/api/v1/docs`.
Compose healthchecks use `127.0.0.1` rather than `localhost`: Alpine resolves `localhost` to IPv6
first, while Nest binds the IPv4 `0.0.0.0` address. Smoke-check the stack with:

```powershell
docker compose --env-file .env -f deploy/docker-compose.yml config
npm run dev:stack
```

Then request `http://localhost:3000/api/v1/gateway/routes` and proxy a domain request such as
`http://localhost:3000/api/v1/inventory/products`. In hosted environments only the gateway is
publicly exposed; the direct service ports are published locally for debugging and Swagger access.

## 3. GitHub

- Single repository; `.env` and secrets never committed (`.gitignore` already excludes them).
- `.github/workflows/ci.yml` runs install, build (backend + web), typecheck, lint, format check and
  all tests on every push and pull request to `main`.
- `.env.example` documents every variable without real values.

## 4. Vercel (web)

- Import the GitHub repo; set **Root Directory** to `apps/web`.
- Framework preset: Vite; build command `npm run build`, output `dist`.
- Environment: `VITE_API_URL=https://<gateway-host>` (no trailing `/api`).
- `apps/web/vercel.json` rewrites unknown paths to `index.html` for React Router.
- Gateway `CORS_ORIGINS` must include the Vercel production domain and preview domain pattern.
- Vercel hosts only the React client; NestJS services and Kafka consumers are not serverless
  functions.

## 5. Render (backend, reference only)

Five separate Docker Web Services from the same repo/commit use the same build context and
`dockerfile: deploy/Dockerfile`; set the build arg `SERVICE` per service.

| Service | Internal port | Key env vars |
| --- | --- | --- |
| `api-gateway` (build arg `api-gateway`) | 3000 | `CORS_ORIGINS`, `ORDER_SERVICE_URL`, `INVENTORY_SERVICE_URL`, `PAYMENT_SERVICE_URL`, `NOTIFICATION_SERVICE_URL` |
| `order-service` | 3001 | `MONGODB_URI_ORDER`, `INVENTORY_SERVICE_URL`, `REDIS_URL`, `KAFKA_BROKERS` |
| `inventory-service` | 3002 | `MONGODB_URI_INVENTORY` |
| `payment-service` | 3003 | `MONGODB_URI_PAYMENT` |
| `notification-service` | 3004 | `MONGODB_URI_NOTIFICATION` |

- Docker build context: repository root; Dockerfile: `deploy/Dockerfile`; build arg:
  `SERVICE=<service-folder>`.
- Health check path: `/api/v1/health`; readiness: `/api/v1/health/ready`.
- Use always-on instances for a hosted Kafka consumer and gateway (planned topology).
- Render internal service URLs are injected into the gateway; only the gateway is publicly exposed.
- Rollback: redeploy the previous green commit from GitHub.

## 6. Managed data infrastructure

- **MongoDB Atlas M10+**: one cluster, four databases (`orderflow_order`, `orderflow_inventory`,
  `orderflow_payment`, `orderflow_notification`). M10+ provides replica-set parity for future
  transactional work; current code uses no multi-document transactions. Each service receives only
  its own URI via hosted secrets.
- **Upstash Redis**: the catalogue cache is implemented locally; managed Redis and rate-limit
  counters remain planned, with a TLS endpoint in hosted environments.
- **Confluent Cloud**: application topics plus retry/DLQ topics will be created in Phase 4
  (see [../docs/event-driven-architecture.md](../docs/event-driven-architecture.md)). No Schema
  Registry is added.

## 7. Deployment flow

1. Developer pushes to a branch → CI validates → Vercel preview is created for `apps/web`.
2. PR merged to `main` → CI must pass → Vercel production deploys; hosted backend services would
   deploy automatically in the planned topology.
3. Verify `/api/v1/health/ready` on all five backend services, then smoke-test
   `GET /api/v1/gateway/routes`, `GET /api/v1/inventory/products` and `POST /api/v1/orders`
   against the gateway.
4. Secrets are rotated in the Vercel/Render/Atlas dashboards, never in repository files.
