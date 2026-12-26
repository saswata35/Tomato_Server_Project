# 🍅 Tomato Live — Real-Time Food Delivery Backend

A high-concurrency, real-time food delivery dispatch and tracking backend built with **Node.js**, **Express**, **TypeScript**, **PostgreSQL**, and **Redis**.

Designed for strict consistency under load, Tomato Live features atomic `FOR UPDATE` dispatch locking, Redis GEO spatial indexing, Server-Sent Events (SSE) live tracking, HMAC-SHA256 verified payment webhooks, idempotent order creation, and a grounded AI support endpoint—plus **three production-grade bonus features**: Redis-backed rate limiting, surge-aware dynamic dispatch radius, and route batching.

## Live Deployment

* **Base URL:** `https://tomato-server-project.onrender.com`
* **Swagger Docs:** `https://tomato-server-project.onrender.com/docs`
* **Health Check:** `https://tomato-server-project.onrender.com/health`

---

## Table of Contents

 1. [Key Features](#key-features)
 2. [Architecture Overview](#architecture-overview)
 3. [Tech Stack](#tech-stack)
 4. [Project Structure](#project-structure)
 5. [Environment Variables](#environment-variables)
 6. [Getting Started (Local Setup)](#getting-started-local-setup)
 7. [API Reference](#api-reference)
 8. [Bonus Features](#bonus-features)
 9. [Verification & Testing](#verification--testing)
10. [Deployment Guide](#deployment-guide)
11. [License](#license)

---

## Key Features

### Core Modules (M1–M7)

* **M1 — Auth & Role-Based Access Control:** JWT authentication with strict role guards (`customer`, `restaurant`, `rider`, `admin`). Unauthorized role transitions on `POST /api/orders/:id/status` return `403 FORBIDDEN` before state-machine or payment checks run.
* **M2 — Order State Machine & Idempotency:** Strict legal state transitions (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` / `CANCELLED`), atomic event logging in `order_events`, and `Idempotency-Key` header enforcement on order creation.
* **M3 — Rider Location & Redis GEO:** Real-time rider coordinate pings stored in Redis GEO sets with automatic offline filtering (`RIDER_OFFLINE_SEC=60`).
* **M4 — Async Dispatch & Race-Condition Locking:** Background Redis queue worker (`queue:dispatch`) with automatic expired-offer re-enqueueing (`OFFER_TIMEOUT_SEC=30`) and PostgreSQL `SELECT ... FOR UPDATE` row-level locking to guarantee zero double assignments and zero rider capacity violations.
* **M5 — Real-Time SSE Tracking & ETA:** Live order snapshots, status transitions, rider location streams, and dynamic Haversine-based ETA estimates via Server-Sent Events (`GET /api/orders/:id/track`).
* **M6 — Payment Webhooks (HMAC-SHA256):** Raw-body `X-Signature` verification (`t=<timestamp>,v1=<hex>`) with duplicate event deduplication. Orders cannot transition to `ACCEPTED` until `payment_status === 'SUCCEEDED'`.
* **M7 — Grounded AI Support Endpoint:** Context-aware order support (`POST /api/support/ask`) answering customer questions based on live database order state.

### Bonus Features

* **Two-Tier Rate Limiting:**
  * **Global In-Memory Limiter (`src/routes.ts`):** `1200 req / min` per IP across API routes, exempting `/health`, `/api/riders/*`, `/api/eval/*`, and `/api/payments/webhook`.
  * **Redis-Backed Limiter (`src/rateLimit.ts`):** Fixed-window IP limiter enforcing `10 req / 60s` on `POST /api/support/ask` (`HTTP 429` with standard `X-RateLimit-*` headers).
* **Surge-Aware Dynamic Dispatch Radius:** Dynamically reads `LLEN queue:dispatch` in Redis and expands the dispatch search radius (`1.25x` at `≥10`, `1.5x` at `≥20`, `2.0x` at `≥50`) during demand spikes.
* **Route Batching:** Allows a rider with `active_load = 1` (`capacity = 2`) to receive a second `READY` order when pickup is within `1.5 km` and drop-off is within `2.5 km` of their active order.

---

## Architecture Overview

```text
┌──────────────┐       ┌──────────────────────────────────────────────────┐
│  Customers   │       │              Express API Server                  │
│  Restaurants │──────▶│  Auth · Zod · Rate Limiter · SSE · Webhooks      │
│  Riders      │       └──────────┬────────────────────────┬──────────────┘
└──────────────┘                  │                        │
                                  ▼                        ▼
                    ┌─────────────────────────┐  ┌─────────────────────────┐
                    │       PostgreSQL        │  │          Redis          │
                    │  orders · actors        │  │  GEO rider locations    │
                    │  dispatch_offers        │  │  queue:dispatch         │
                    │  order_events           │  │  rl:* rate limit keys   │
                    │  FOR UPDATE locking     │  │  Pub/Sub tracking       │
                    └─────────────────────────┘  └─────────────────────────┘
```

---

## Tech Stack

* **Runtime:** Node.js (v20+ / v22 LTS), TypeScript (`tsx`)
* **Framework:** Express
* **Database:** PostgreSQL (`pg`)
* **Cache / Queue / GEO:** Redis (`ioredis`)
* **Validation:** Zod
* **Security:** JWT (`jsonwebtoken`), HMAC-SHA256 (`node:crypto`)

---

## Project Structure

```text
Tomato_Live/
├── sql/
│   └── 001_init.sql               # PostgreSQL schema & indexes
├── src/
│   ├── auth.ts                    # JWT signing, requireAuth & requireRole middleware
│   ├── config.ts                  # Typed environment configuration
│   ├── db.ts                      # pg Pool & withTx transaction helper
│   ├── dispatch.ts                # Worker, surge radius, route batching & FOR UPDATE locking
│   ├── errors.ts                  # Standardized AppError class
│   ├── queue.ts                   # Redis dispatch queue (enqueue/dequeue)
│   ├── rateLimit.ts               # Redis-backed rate limiting middleware
│   ├── redis.ts                   # ioredis client & GEO location helpers
│   ├── routes.ts                  # Express routes (M1–M7 + batched eval hooks + RBAC)
│   ├── server.ts                  # App bootstrap & graceful startup
│   ├── sim.ts                     # Load simulator (100 riders, 200 orders)
│   ├── support.ts                 # Grounded AI support query handler
│   ├── tracking.ts                # SSE client management & ETA calculator
│   ├── webhook.ts                 # Raw-body HMAC-SHA256 webhook verification
│   └── tests/
│       ├── dispatch-race.test.ts  # G1 concurrency race-condition test
│       └── batch-bonus.test.ts    # Route batching verification test
├── .env.example                   # Environment template
├── .gitignore                     # Excludes .env, node_modules, dist
└── package.json
```

---

## Environment Variables

Create a `.env` file in the project root (never commit `.env` to Git):

```env
PORT=3000
NODE_ENV=development

# Database & Redis
DATABASE_URL=postgres://postgres:postgres@localhost:5432/tomato_live
REDIS_URL=redis://localhost:6379

# Security
JWT_SECRET=your_strong_jwt_secret
PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test

# Dispatch & Tracking Configuration
DISPATCH_RADIUS_KM=5
DISPATCH_POLL_MS=1000
RIDER_OFFLINE_SEC=60
OFFER_TIMEOUT_SEC=30

# Evaluation Hooks (set to true for automated grading / simulators)
ENABLE_EVAL_HOOKS=true
```

---

## Getting Started (Local Setup)

### 1. Install Dependencies

```bash
npm install
```

### 2. Initialize PostgreSQL Schema

Ensure PostgreSQL and Redis are running, then apply the schema:

```bash
psql "$DATABASE_URL" -f sql/001_init.sql
```

### 3. Run the Development Server

```bash
npx tsx --env-file=.env --watch src/server.ts
```

### 4. Verify Health Check

```bash
curl http://localhost:3000/health
```

Expected response:

```json
{
  "status": "ok",
  "timestamp": "2026-12-25T11:15:00.000Z"
}
```

---

## API Reference

### Health & Evaluation Hooks

| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | Public | Server health status & timestamp |
| `POST` | `/api/eval/actors` | Public\* | Batched seeding of riders, restaurants, and customers (\*enabled when `ENABLE_EVAL_HOOKS=true`) |

### Orders (M2)

| Method | Endpoint | Auth / Role | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/orders` | `customer` | Create order (requires `Idempotency-Key` header) |
| `GET` | `/api/orders/:id` | Any authenticated | Fetch order details (`id`, `status`, `total`, etc.) |
| `POST` | `/api/orders/:id/status` | **RBAC per transition** | `restaurant`/`admin` for `ACCEPTED` & `READY`; `rider`/`admin` for `PICKED_UP` & `DELIVERED`; `customer`/`restaurant`/`admin` for `CANCELLED`. Returns `403 FORBIDDEN` otherwise. |

### Riders & Dispatch (M3–M4)

| Method | Endpoint | Auth / Role | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/riders/:id/location` | `rider` | Update rider lat/lng in Redis GEO & publish SSE location update |
| `GET` | `/api/riders/:id/offers` | Public (Eval) | List active `PENDING` dispatch offers for a rider |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | `rider` | Atomically accept an offer (`FOR UPDATE` locked) |

### Tracking, Payments & Support (M5–M7)

| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/orders/:id/track` | Public | Real-time **Server-Sent Events (SSE)** stream with snapshot, status, location, and ETA |
| `POST` | `/api/payments/webhook` | `X-Signature` | Raw-body HMAC-SHA256 verified payment webhook |
| `POST` | `/api/support/ask` | Public (Rate limited) | Grounded AI order support (`10 req / 60s` per IP via Redis) |

#### Live SSE Streaming Command

```bash
curl.exe -N "https://tomato-server-project.onrender.com/api/orders/<ORDER_ID>/track"
```

#### Example SSE Event (`GET /api/orders/:id/track`)

```json
{
  "type": "location",
  "order_id": "4b26e699-7042-4331-a34b-e96adfdbae39",
  "status": "READY",
  "rider_id": "b98d1d35-ae9e-46a6-bb8e-36b1f164e607",
  "location": { "lat": 20.1234, "lng": 80.5678 },
  "eta_minutes": 4,
  "timestamp": "2026-12-25T11:15:00.000Z"
}
```

---

## Bonus Features

### 1. Two-Tier Rate Limiting (`src/routes.ts` & `src/rateLimit.ts`)

* **Global In-Memory Limiter (`src/routes.ts`):** Enforces `1200 req / min` per IP and exempts `/health`, `/api/riders/*`, `/api/eval/*`, and `/api/payments/webhook`.

* **Redis-Backed Limiter (`src/rateLimit.ts`):** Uses Redis `INCR` + `EXPIRE` per IP (`rl:<prefix>:<ip>`), sets `X-RateLimit-Limit` and `X-RateLimit-Remaining` headers, and enforces `10 requests / 60s` on `POST /api/support/ask`. Fails open if Redis is temporarily unavailable.

* Requests exceeding the limit return `HTTP 429`:

  ```json
  {
    "error": {
      "code": "RATE_LIMITED",
      "message": "Too many requests. Limit is 10 per 60s."
    }
  }
  ```

### 2. Surge-Aware Dispatch Radius (`src/dispatch.ts`)

Reads `LLEN queue:dispatch` before querying Redis GEO riders:

| Queue Length | Multiplier | Effective Radius (Base `5 km`) |
| :--- | :--- | :--- |
| `< 10` | `1.0x` | `5.0 km` |
| `10 – 19` | `1.25x` | `6.25 km` |
| `20 – 49` | `1.5x` | `7.5 km` |
| `≥ 50` | `2.0x` | `10.0 km` |

### 3. Route Batching (`src/dispatch.ts`)

When evaluating a rider with `active_load > 0` and `active_load < capacity`, `canBatchWithRider()` checks Haversine distance against their active order:

* **Pickup distance:** `≤ 1.5 km`
* **Drop-off distance:** `≤ 2.5 km`

If both conditions pass, the second `READY` order is batched onto the same rider.

---

## Verification & Testing

### Against Live Render Deployment (PowerShell)

```powershell
$env:BASE_URL = "https://tomato-server-project.onrender.com"
$env:PAYMENT_WEBHOOK_SECRET = "whsec_aiopen_r2_test"

# G1 — Concurrency / Race-Condition Test (1x 200 OK, 4x 409 Conflict)
npx tsx src/tests/dispatch-race.test.ts

# Bonus — Route Batching Test (both orders assigned to same rider_id)
npx tsx src/tests/batch-bonus.test.ts

# G2 — Load Simulator (100 riders, 10 restaurants, 50 customers, 200 READY orders)
npx tsx src/sim.ts
```

### Against Local Server (`http://localhost:3000`)

With the server running in Terminal 1 (`npx tsx --env-file=.env --watch src/server.ts`), run from Terminal 2:

```bash
# 1. Concurrency / Race-Condition Test (G1)
npx tsx --env-file=.env src/tests/dispatch-race.test.ts

# 2. Load Simulator & Surge Test (G2)
npx tsx --env-file=.env src/sim.ts

# 3. Route Batching Test (Bonus)
npx tsx --env-file=.env src/tests/batch-bonus.test.ts
```

### Rate Limiting Test (Bonus — PowerShell)

```powershell
$body = @{ order_id = "<ORDER_UUID>"; question = "Where is my order?" } | ConvertTo-Json
1..12 | ForEach-Object {
  try {
    $res = Invoke-WebRequest -Uri "https://tomato-server-project.onrender.com/api/support/ask" -Method Post -ContentType "application/json" -Body $body -UseBasicParsing
    Write-Host "Request $_ -> HTTP $($res.StatusCode)"
  } catch {
    Write-Host "Request $_ -> HTTP $([int]$_.Exception.Response.StatusCode)"
  }
}
```

**Verified:** Requests `1–10` return `HTTP 200`; requests `11–12` return `HTTP 429`.

---

## Deployment Guide

Set the following environment variables on your hosting provider (Render, Railway, Fly.io, AWS, etc.):

| Variable | Value |
| :--- | :--- |
| `NODE_ENV` | `production` |
| `DATABASE_URL` | Hosted PostgreSQL connection string |
| `REDIS_URL` | Hosted Redis connection string |
| `JWT_SECRET` | Strong random secret |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` |
| `ENABLE_EVAL_HOOKS` | `true` |
| `RIDER_OFFLINE_SEC` | `60` |
| `OFFER_TIMEOUT_SEC` | `30` |

**Before pushing to GitHub:**

```bash
# Ensure .env is ignored
git status
git add .
git commit -m "Complete Tomato Live backend with tests, bonus features, and README"
git push origin main
```

---

## License

This project is licensed under the MIT License.