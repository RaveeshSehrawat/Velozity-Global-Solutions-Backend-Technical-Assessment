# Velozity Global Solutions — Backend Technical Assessment

Multi-Tenant REST API with Rate Limiting, Queue-Based Email Engine & Tamper-Evident Audit Trail.

---

## Quick Start (Docker)

```bash
# 1. Clone and configure
cp .env.example .env
# Edit .env — set INTERNAL_API_KEY to a secure random string

# 2. Start all services
docker-compose up --build

# 3. Apply the audit log immutable trigger
docker-compose exec app npx prisma db execute --file prisma/migrations/audit_immutable_trigger.sql

# 4. Seed the database
docker-compose exec app npm run seed

# 5. Run tests
docker-compose exec app npm test
```

### Local Development Setup

**Requirements:**
- PostgreSQL 12+ (with credentials: user `postgres`, password `123`)
- Redis 6.2.0+ (or use system Redis, though older versions work with a warning)
- Node.js 18+

**Steps:**

```bash
# 1. Install dependencies
npm install

# 2. Generate Prisma client
npx prisma generate

# 3. Create database and run migrations
npx prisma migrate deploy

# 4. Start the development server (hot-reload enabled)
npm run dev
```

**Available Scripts:**
```bash
npm run dev              # Start development server with hot-reload
npm run build           # Build TypeScript to dist/
npm start               # Run compiled app
npm test                # Run Jest tests
npm run test:coverage   # Run tests with coverage report
npm run seed            # Seed database with sample data
npm run prisma:migrate  # Create new migration
npm run prisma:studio   # Open Prisma Studio (GUI)
```

The app will start on `http://localhost:3000` and automatically reload when files change.

---

## Environment Variables

**Local Development (.env):**
```env
NODE_ENV=development
PORT=3000
DATABASE_URL=postgresql://postgres:123@localhost:5432/velozity
REDIS_URL=redis://localhost:6379
INTERNAL_API_KEY=dev-internal-key-change-in-prod
```

**Configuration Table:**

| Variable | Required | Default | Description |
|---|---|---|---|
| `NODE_ENV` | ❌ | `development` | Environment (development/production) |
| `PORT` | ❌ | `3000` | Server port |
| `DATABASE_URL` | ✅ | — | PostgreSQL connection string |
| `REDIS_URL` | ✅ | — | Redis connection string |
| `INTERNAL_API_KEY` | ✅ | — | Key for `/health` and `/metrics` endpoints |
| `SMTP_HOST` | ❌ | — | SMTP host (auto-uses Ethereal if blank) |
| `SMTP_PORT` | ❌ | `587` | SMTP port |
| `SMTP_USER` | ❌ | — | SMTP username |
| `SMTP_PASS` | ❌ | — | SMTP password |
| `EMAIL_FROM` | ❌ | `noreply@velozity.dev` | Sender address |

---

## API Endpoints

### Root Endpoint
| Method | Path | Description |
|---|---|---|
| `GET` | `/api/v1/` | API info and available endpoints |

### Authentication
All protected routes require: `Authorization: Bearer <api_key>`

Internal routes (`/health`, `/metrics`) require: `X-Internal-Key: <INTERNAL_API_KEY>`

### Tenant & User Management

| Method | Path | Auth | Role | Description |
|---|---|---|---|---|
| `POST` | `/api/v1/tenants` | None | — | Create tenant + owner |
| `GET` | `/api/v1/tenants/me` | Bearer | Any | Current tenant info |
| `GET` | `/api/v1/tenants/me/users` | Bearer | Any | List users in tenant |
| `POST` | `/api/v1/tenants/me/users` | Bearer | OWNER | Invite user |
| `POST` | `/api/v1/tenants/me/keys/rotate` | Bearer | OWNER | Rotate API key |

### Audit Trail

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/api/v1/audit` | Bearer | Query audit logs (paginated) |
| `GET` | `/api/v1/audit/verify` | Bearer | Verify chain integrity |

**Audit query params:** `userId`, `action`, `resourceType`, `from`, `to`, `after` (cursor), `limit`

### Observability

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/api/v1/health` | X-Internal-Key | System health |
| `GET` | `/api/v1/metrics` | X-Internal-Key | Per-tenant usage stats |

---

## Architectural Decisions

### Framework: Express over Fastify

Express was chosen for this assessment due to its ecosystem maturity, broad middleware support, and near-universal recognition by developers evaluating the code. Fastify would be the production choice for raw throughput (especially for high-QPS APIs) due to its schema-based serialization and async-first design. For a B2B SaaS platform at typical scale, Express is entirely sufficient and easier to onboard new engineers to.

### Queue Library: BullMQ over legacy Bull

BullMQ was chosen over the original Bull library for the following reasons:
- **TypeScript-native**: Full type safety on job data without hacks
- **Active maintenance**: Bull is in maintenance mode; BullMQ is the successor
- **Better concurrency model**: Worker isolation, better handling of Redis disconnects
- **Modern Redis Streams support**: More reliable than the older BRPOPLPUSH pattern
- **Built-in rate limiting and priority queues** for future extensibility

### Database: Prisma over raw `pg`

Prisma was chosen because it provides type-safe query builders (schema-to-TypeScript codegen) without hiding query structure the way Sequelize does. Every Prisma query maps directly to predictable SQL — there's no magic aggregation or N+1 hiding. The `$queryRaw` and `$executeRaw` escapes are available when raw SQL is genuinely needed (used for the audit trigger and seed cleanup).

### API Key Storage: Argon2id over bcrypt

Argon2id is the 2015 Password Hashing Competition winner and is recommended by OWASP for new systems. It is memory-hard (resistance against GPU/ASIC attacks) and has better security properties than bcrypt for key storage. The `keyPrefix` field (first 12 chars of the raw key) is stored in plaintext to enable efficient candidate lookup before the expensive Argon2 verification — this is safe because the prefix alone reveals no secret and cannot be used to authenticate.

---

## Sliding Window Rate Limiter

### Why sliding window?

A fixed window counter resets at the boundary of each window. This allows an attacker to send `limit` requests at `00:00:59` and another `limit` requests at `00:01:00` — effectively `2 × limit` requests in 2 seconds.

A sliding window tracks individual request timestamps. The window "slides" with every request, always counting only the requests in the last N milliseconds relative to now.

### Implementation (Redis Sorted Sets + Lua)

```
Key:   rl:global:<tenantId>
Score: Unix timestamp in milliseconds
Member: UUID (unique per request)

On each request (atomic Lua script):
  1. ZREMRANGEBYSCORE key 0 (now - windowMs)   → evict stale entries
  2. ZCARD key                                   → count current entries
  3. if count >= limit: return blocked
  4. ZADD key now uuid                           → record this request
  5. EXPIRE key windowSeconds
```

The entire operation is wrapped in a Lua script executed atomically on Redis. This prevents TOCTOU (time-of-check/time-of-use) race conditions where two concurrent requests both see `count = limit - 1` and both proceed.

### Three tiers

| Tier | Key pattern | Limit | Window | Scope |
|---|---|---|---|---|
| Burst | `rl:burst:<apiKeyId>` | 50 req | 5s | Per API key |
| Endpoint | `rl:endpoint:<tenantId>:<method>:<path>` | Configurable | 60s | Per tenant per route |
| Global | `rl:global:<tenantId>` | 1000 req | 60s | Per tenant |

Tiers are checked in order: burst → endpoint → global. Short-circuits on first failure.

---

## Audit Chain Mechanism

### Structure

Each audit log entry contains a `chainHash` field computed as:

```
chainHash_N = SHA256( JSON(entry_N_content) + chainHash_N-1 )
```

The first entry uses a known genesis constant:
```
GENESIS_HASH = SHA256("VELOZITY_GENESIS")
```

This creates a cryptographic linked list. If any entry's content is modified, its hash changes. Because the next entry's hash is derived from the tampered entry's hash, all subsequent hashes also become invalid. The `GET /audit/verify` endpoint recomputes the entire chain from scratch and reports the first entry where the computed hash diverges from the stored hash.

### Append-only enforcement (database trigger)

A PostgreSQL trigger prevents UPDATE and DELETE on the `audit_logs` table at the database level:

```sql
CREATE TRIGGER audit_logs_immutable_update
  BEFORE UPDATE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION prevent_audit_log_modification();
```

This means even if application code is compromised and attempts to modify an audit entry directly via Prisma or raw SQL (outside of privileged DBA access), the database will reject it with an exception. The application layer is a second enforcement mechanism; the database is the authoritative guard.

### Transactional integrity

`createAuditEntry` is always called within the same database transaction as the state change it records. If the state change rolls back, the audit entry rolls back with it. If the audit entry insertion fails, the entire transaction rolls back. This ensures the audit log is never missing an entry.

---

## Known Limitations

1. **Audit chain verification is O(n)** — for large tenants with millions of entries, this endpoint will be slow. Production fix: periodic Merkle checkpoints stored separately, verify from last checkpoint.

2. **API key lookup scans by prefix** — if two keys share the same prefix (first 12 chars), both are loaded and Argon2-verified. The probability is negligible with 32-byte random keys but could be tightened by using a separate fast index (e.g., SHA-256 of the full key as a lookup column, alongside the Argon2 hash for verification).

3. **Email recipient resolution in `enqueueEmail`** — for `ratelimit.warning`, the owner email should be fetched from the database rather than passed in the payload. Currently falls back to a system address if not provided.

4. **No refresh token / session system** — this API is key-only. A production system would add short-lived JWTs issued against API keys for stateless verification.
