# Package install commands

**Prerequisites:** Node.js 20 LTS (or 22) with npm 10+, Git, Docker Desktop.
Run all commands from the repository root. Verify the toolchain with `node -v` and `npm -v`.
Dependencies are declared in the workspace `package.json` files and pinned by `package-lock.json`;
install them from the root before running the verification commands.

Versions below are compatible major ranges chosen to keep the stack stable. No relational
database driver, ORM/code generator, native bcrypt, CDC tool or test-container library is used.

## 1. Root tooling (already declared in root `package.json`)

```powershell
npm install
```

Installs TypeScript 5, ESLint 9, Prettier 3 and the TypeScript ESLint plugins for all workspaces.

## 2. Shared backend runtime packages (all five backend services)

```powershell
npm install @nestjs/common@^10 @nestjs/core@^10 @nestjs/config@^3 @nestjs/swagger@^7 rxjs@^7 reflect-metadata@^0.2 class-validator@^0.14 class-transformer@^0.5 --workspace=@orderflow/api-gateway --workspace=@orderflow/order-service --workspace=@orderflow/inventory-service --workspace=@orderflow/payment-service --workspace=@orderflow/notification-service
```

## 3. Service-specific runtime packages

### API Gateway (routing, JWT verification, assistant)

```powershell
npm install @nestjs/jwt@^10 --workspace=@orderflow/api-gateway
```

The gateway calls Inventory and Ollama with the Node.js global `fetch`; it does not depend on
`axios`, `@nestjs/axios` or `ioredis`.

### Order Service (identity, orders, JWT signing, `ORDER_CREATED` publisher)

```powershell
npm install @nestjs/jwt@^10 mongoose@^8 kafkajs@^2.2 bcryptjs@^2.4 --workspace=@orderflow/order-service
```

### Inventory Service (catalogue, stock, Redis cache)

```powershell
npm install mongoose@^8 kafkajs@^2.2 ioredis@^5 --workspace=@orderflow/inventory-service
```

### Payment Service

```powershell
npm install mongoose@^8 kafkajs@^2.2 --workspace=@orderflow/payment-service
```

### Notification Service

```powershell
npm install mongoose@^8 kafkajs@^2.2 --workspace=@orderflow/notification-service
```

`kafkajs` is present in several workspace manifests for compatibility, but only Order and
Notification use Kafka in the current implementation.

## 4. Backend test tooling (all five backend services)

```powershell
npm install -D jest@^29 ts-jest@^29 @types/jest@^29 @types/node@^20 supertest@^7 @types/supertest@^6 --workspace=@orderflow/api-gateway --workspace=@orderflow/order-service --workspace=@orderflow/inventory-service --workspace=@orderflow/payment-service --workspace=@orderflow/notification-service
```

Types for bcryptjs (Order Service only):

```powershell
npm install -D @types/bcryptjs@^2.4 --workspace=@orderflow/order-service
```

## 5. Frontend (`apps/web`)

Runtime:

```powershell
npm install react@^18 react-dom@^18 react-router-dom@^6 @tanstack/react-query@^5 --workspace=@orderflow/web
```

Build/test tooling:

```powershell
npm install -D vite@^5 @vitejs/plugin-react@^4 tailwindcss@^3 postcss@^8 autoprefixer@^10 typescript@^5 @types/node@^20 @types/react@^18 @types/react-dom@^18 --workspace=@orderflow/web
```

## 6. Verification commands

```powershell
npm ls --workspaces --depth=0
npm run typecheck
npm run lint
npm run format:check
```

## 7. Local infrastructure (single Compose file)

```powershell
copy .env.example .env
npm run dev:infra
```

`dev:infra` starts only the `mongo`, `mongo-init`, `redis` and `kafka` services from
`deploy/docker-compose.yml`. Compose will run MongoDB as a replica set `rs0`, Redis 7 and Kafka
KRaft.

## 8. Git commands (identity and GitHub push)

The repository already exists at the project root with an established history. Use your own GitHub
identity:

```powershell
git config user.name "<your-name>"
git config user.email "<you@example.com>"
git remote add origin https://github.com/kashyap801/orderflow.git
git push -u origin main
git log --oneline --decorate
```

If `origin` was already added, use `git remote set-url origin https://github.com/kashyap801/orderflow.git`
instead of `git remote add origin ...`.
