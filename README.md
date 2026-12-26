# Tomato Live backend

Tomato Live is a Node.js/TypeScript API for order creation, payment-gated state transitions, asynchronous rider dispatch, live tracking, and grounded customer support. It supports a simple SQLite local-development mode and a shared PostgreSQL/PostGIS + Redis deployment mode.

## Requirements

- Node.js 22 recommended (Node.js 20+ supported)
- Docker Desktop with the Linux container engine running for the PostgreSQL/Redis Compose deployment
- Optional: an OpenAI-compatible API key for model-assisted support. The app does not need a model key to run.

## Test logins

There are no fixed passwords or seeded customer/rider/restaurant accounts. Use one of these supported account flows:

- **Evaluation actors:** with `ENABLE_EVAL_ACTORS=true`, `POST /api/eval/actors` creates temporary customers, restaurants, and riders and returns a JWT for each actor. The actors in the smoke test below are ephemeral and use generated IDs.
- **Customer registration:** `POST /api/auth/register` accepts an email and a password of at least 10 characters, then returns a customer JWT.
- **Admin bootstrap:** set `ADMIN_EMAIL` and `ADMIN_PASSWORD` before startup. The app creates the admin once and the account can sign in with `POST /api/auth/login`.
- **Admin-created restaurant/rider:** an admin can call `POST /api/admin/actors` with `role`, optional credentials, and rider capacity/location values. The response includes a usable JWT.

Example customer registration and login:

```powershell
$hostPort = if ($env:HOST_PORT) { $env:HOST_PORT } else { "3000" }
$apiBase = "http://localhost:$hostPort"
$credentials = @{ email = "test.customer@example.com"; password = "test-password-123" } | ConvertTo-Json

$registered = Invoke-RestMethod `
  -Uri "$apiBase/api/auth/register" `
  -Method Post -ContentType "application/json" -Body $credentials
$customerToken = $registered.token

# Registering already creates the customer; login is also available for later sessions.
$login = Invoke-RestMethod `
  -Uri "$apiBase/api/auth/login" `
  -Method Post -ContentType "application/json" -Body $credentials
$customerToken = $login.token
```

For evaluation, do not reuse a test database when capacity or dispatch isolation matters. The `/api/eval/actors` endpoint is disabled unless explicitly enabled and should remain disabled in production.

## Run locally with SQLite

This mode needs Node/npm but not Docker, PostgreSQL, or Redis. It is intended for local development and single-process testing.

```powershell
Set-Location C:\Users\arunk\Desktop\Tomato_AcioApp
npm install
$env:NODE_ENV = "development"
$env:DATABASE_PATH = ".\data\tomato.sqlite"
$env:JWT_SECRET = "replace-with-a-long-random-secret"
$env:PAYMENT_WEBHOOK_SECRET = "whsec_aiopen_r2_test"
$env:ENABLE_EVAL_ACTORS = "true"
$env:ENABLE_MOCK_PAYMENTS = "true"
$env:ENABLE_ORDER_BATCHING = "true"
npm run dev
```

The API listens on port `3000`; set `PORT` to change it. SQLite is the default when `DATABASE_URL` is unset. Start the dispatch worker with the server; it is not run inside order HTTP requests.

## Run with PostgreSQL/PostGIS and Redis

1. Start Docker Desktop and wait for its Linux engine to be ready.
2. Copy the example environment file and edit the placeholders:

   ```powershell
   Set-Location C:\Users\arunk\Desktop\Tomato_AcioApp
   Copy-Item .env.example .env
   notepad .env
   ```

   Set a strong `POSTGRES_PASSWORD` and `JWT_SECRET`. Keep `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test` for the evaluation webhook; use a different secret for a real deployment. For local evaluation, keep `ENABLE_EVAL_ACTORS=true` and `ENABLE_MOCK_PAYMENTS=true`; set both to `false` in production.
   `API_RATE_LIMIT_PER_MINUTE` defaults to `6000` requests per client IP and can be tuned for the expected traffic behind your proxy or NAT.

3. Build and start the application and its dependencies:

   ```powershell
   # Optional: use another host port if 3000 is already in use.
   # $env:HOST_PORT = "3001"
   docker compose up --build -d
   docker compose ps
   docker compose logs -f app
   ```

   Compose starts the app, a PostGIS-enabled PostgreSQL database, and Redis. PostgreSQL schema migrations run automatically on application startup. The database and Redis data are stored in named Docker volumes. The app listens on container port 3000; `HOST_PORT` selects its host port and defaults to 3000.

4. Check health and open the API docs:

   ```powershell
   $hostPort = if ($env:HOST_PORT) { $env:HOST_PORT } else { "3000" }
   $apiBase = "http://localhost:$hostPort"
   Invoke-RestMethod "$apiBase/health"
   Start-Process "$apiBase/docs"
   ```

5. To stop the services while retaining data:

   ```powershell
   docker compose down
   ```

   `docker compose down -v` also removes the database and Redis volumes; use it only when you intend to delete local data.

### Optional model-assisted support

Set `SUPPORT_AI_API_KEY`, `SUPPORT_AI_BASE_URL`, and `SUPPORT_AI_MODEL` in `.env`. The adapter uses the OpenAI-compatible Chat Completions tool-call format. It sends the customer's question to the configured model to select a tool; the server executes the tool against actual order data and builds the response itself. Order status and location data are not sent to the model. If the key is unset, the API uses grounded offline intent selection. A configured model failure returns an explicit error rather than silently pretending the model answered.

## Step-by-step API smoke test (PowerShell)

Run this with the local or Compose server available and `ENABLE_EVAL_ACTORS=true`.
Set `$env:HOST_PORT` to the Compose host port if you selected one; the following examples derive the URL from it.

1. Create test actors:

   ```powershell
   $hostPort = if ($env:HOST_PORT) { $env:HOST_PORT } else { "3000" }
   $apiBase = "http://localhost:$hostPort"
   $actorBody = @{
     riders = 2
     restaurants = 1
     customers = 1
     near = @{ lat = 40.71; lng = -74.01 }
     rider_capacity = 2
   } | ConvertTo-Json -Depth 4

   $actors = Invoke-RestMethod `
     -Uri "$apiBase/api/eval/actors" `
     -Method Post -ContentType "application/json" -Body $actorBody
   $customerToken = $actors.customers[0].token
   $restaurantToken = $actors.restaurants[0].token
   $riderToken = $actors.riders[0].token
   ```

2. Create an order. The `Idempotency-Key` is required; retrying with the same customer and key returns the existing order:

   ```powershell
   $orderBody = @{
     restaurant_id = $actors.restaurants[0].id
     delivery_address = @{ lat = 40.72; lng = -74.01 }
     items = @(@{ name = "Meal"; quantity = 1; unit_price = 1200 })
   } | ConvertTo-Json -Depth 5

   $order = Invoke-RestMethod `
     -Uri "$apiBase/api/orders" `
     -Method Post `
     -Headers @{ Authorization = "Bearer $customerToken"; "Idempotency-Key" = "manual-check-001" } `
     -ContentType "application/json" -Body $orderBody
   $order
   ```

3. In local evaluation mode, run the mock provider. It creates a signed event and sends it through the same webhook endpoint used by an external provider:

   ```powershell
   Invoke-RestMethod `
     -Uri "$apiBase/api/payments/mock/charge" `
     -Method Post -Headers @{ Authorization = "Bearer $customerToken" } `
     -ContentType "application/json" -Body (@{ order_id = $order.id } | ConvertTo-Json)
   ```

   The production/test hook itself is `POST /api/payments/webhook`; it checks the exact raw-body HMAC, five-minute timestamp window, event ID, and order amount.

4. Let the restaurant accept and mark the order ready:

   ```powershell
   $restaurantHeaders = @{ Authorization = "Bearer $restaurantToken" }
   Invoke-RestMethod -Uri "$apiBase/api/orders/$($order.id)/status" `
     -Method Post -Headers $restaurantHeaders -ContentType "application/json" -Body '{"status":"ACCEPTED"}'
   Invoke-RestMethod -Uri "$apiBase/api/orders/$($order.id)/status" `
     -Method Post -Headers $restaurantHeaders -ContentType "application/json" -Body '{"status":"READY"}'
   ```

5. Send the rider's current location, list its offer, and accept it:

   ```powershell
   $riderId = $actors.riders[0].id
   $riderHeaders = @{ Authorization = "Bearer $riderToken" }
   Invoke-RestMethod -Uri "$apiBase/api/riders/$riderId/location" `
     -Method Post -Headers $riderHeaders -ContentType "application/json" `
     -Body '{"lat":40.71,"lng":-74.01}'
   $offers = Invoke-RestMethod -Uri "$apiBase/api/riders/$riderId/offers" -Headers $riderHeaders
   $offer = $offers.offers | Where-Object { $_.order_id -eq $order.id } | Select-Object -First 1
   Invoke-RestMethod -Uri "$apiBase/api/riders/$riderId/offers/$($offer.offer_id)/accept" `
     -Method Post -Headers $riderHeaders
   ```

   With batching enabled, one offer can list two nearby orders from the same restaurant. The rider's capacity must cover both.

6. Read the order and ask grounded support:

   ```powershell
   Invoke-RestMethod -Uri "$apiBase/api/orders/$($order.id)" `
     -Headers @{ Authorization = "Bearer $customerToken" }
   Invoke-RestMethod -Uri "$apiBase/api/support/ask" `
     -Method Post -Headers @{ Authorization = "Bearer $customerToken" } `
     -ContentType "application/json" `
     -Body (@{ question = "Where is my order?"; order_id = $order.id } | ConvertTo-Json)
   ```

   Operations can call `GET /api/admin/ops/delays` with an admin JWT to see delay classifications for active orders. For SSE, run:

   ```powershell
   curl.exe -N -H "Authorization: Bearer $customerToken" "$apiBase/api/orders/$($order.id)/track"
   ```

## Test, build, and simulator

From the project directory:

```powershell
npm run build
npm test
npm audit
```

The integration tests use a fresh temporary SQLite database and cover payment gating and forgery/replay rejection, idempotency, illegal transitions, concurrent offer acceptance, rider capacity, timeout/reassignment, live SSE tracking, batching, rate limiting, and the OpenAI-compatible tool-call adapter using a local mock endpoint.

The simulator requires a running server with `ENABLE_EVAL_ACTORS=true` and the same webhook secret. Defaults are 200 orders, 100 moving riders, and 200 customers. It supports up to 50,000 order workflows, reports request and workflow p50/p95 latency, and can pace arrivals with `ORDERS_PER_SECOND`:

```powershell
$env:BASE_URL = "http://localhost:3000"
$env:PAYMENT_WEBHOOK_SECRET = "whsec_aiopen_r2_test"
$env:ORDERS = "50000"
$env:ORDERS_PER_SECOND = "1"
$env:RIDERS = "100"
$env:CUSTOMERS = "500"
npm run simulate
```

`ORDERS_PER_SECOND=1` exercises an arrival rate above the 50,000/day average of 0.58 orders/second; that full 50,000-order run takes about 13.9 hours. Use a smaller `ORDERS` count for a shorter smoke/soak test. Optional simulator environment variables: `ORDERS`, `ORDERS_PER_SECOND`, `RIDERS`, `CUSTOMERS`, `CONCURRENCY`, and `PING_INTERVAL_MS`. The simulator reports request/order success and failures and exits nonzero if any workflow failed. It exercises creation, payment, and restaurant-ready processing; riders are location-pinged. Set `SIMULATE_RIDER_ACCEPTANCE=true` to have simulated riders poll, accept offers, pick up orders, and deliver them, allowing dispatch assignment and capacity behavior to be tested under load.

To exercise the evaluation dispatch workload with simulated rider acceptance:

```powershell
$env:BASE_URL = "http://localhost:3001"
$env:PAYMENT_WEBHOOK_SECRET = "whsec_aiopen_r2_test"
$env:ORDERS = "300"
$env:ORDERS_PER_SECOND = "3"
$env:RIDERS = "100"
$env:CUSTOMERS = "300"
$env:SIMULATE_RIDER_ACCEPTANCE = "true"
npm run simulate
```

An isolated Postgres/PostGIS + Redis verification of that workload completed 300/300 order workflows in 111.34 seconds: 5,899 successful API requests, zero failed requests, and 300 assignments and deliveries. This is a short local benchmark, not a production capacity guarantee. The simulator limits offer acceptance to orders created and readied by that run; use a fresh database when comparing runs so historical orders do not affect dispatch.

The PostgreSQL dispatch worker uses `DISPATCH_WORKERS` independent queue consumers (default 4; allowed 1–32), claims jobs with `SKIP LOCKED`, and polls every 100 ms. Tune worker count alongside `DATABASE_POOL_SIZE` and the database instance size; the worker setting is not a substitute for measuring production peak traffic.

## Modules and requirement coverage

| Module | Responsibility | Brief coverage |
|---|---|---|
| [src/server.ts](./src/server.ts) | HTTP routes, actor provisioning, order state machine, signed/mock payments, support tool orchestration, SSE endpoint, OpenAPI `/docs` with request/response and event schemas, startup/shutdown. | M1, M2, M5–M7 and evaluation hooks |
| [src/http.ts](./src/http.ts) | JWT signing/verification, role guards, and the common error envelope. | M1 |
| [src/db.ts](./src/db.ts) | SQLite local adapter and asynchronous query/transaction layer; PostgreSQL connection pool, migrations, transaction context, and rider location persistence. | M2–M4, M6 |
| [src/migrations.ts](./src/migrations.ts) | Versioned PostGIS schema, spatial index, durable dispatch tables, and one-pending-offer constraints. | M3, M4, M6 |
| [src/dispatch.ts](./src/dispatch.ts) | Background durable queue worker, configurable concurrent `SKIP LOCKED` claims in PostgreSQL, nearest-eligible-rider selection, offer timeout/retry, capacity checks, batching, and dispatch-latency events. | M4; batching and surge bonuses |
| [src/tracking.ts](./src/tracking.ts) | Persisted order events, SSE subscription helpers, distance/ETA calculations, and post-commit event publication. | M5 |
| [src/redis.ts](./src/redis.ts) | Cross-instance order-event fanout and shared Redis rate-limit counters; in-memory event/rate-limit path for local SQLite development. | M5; rate limiting bonus |
| [src/rate-limit.ts](./src/rate-limit.ts) | API, login/register, and rider-location rate-limit middleware. | Rate limiting bonus |
| [src/server.test.ts](./src/server.test.ts) | End-to-end tests for dispatch races, state/payment validation, batching, SSE, support, and rate limits. | G1 |
| [scripts/simulate.ts](./scripts/simulate.ts) | Configurable 200-order/100-rider traffic and location-ping simulator. | G2 |
| [compose.yaml](./compose.yaml), [Dockerfile](./Dockerfile), [.env.example](./.env.example) | Local multi-service deployment and configuration template. | Deployability |

## AI usage log

This project uses AI assistance during development and keeps AI-related runtime behavior optional and constrained. The support model never reads or writes order state directly: it may select a predefined tool, while the application performs the database lookup and builds the answer.

| Date | Tool/assistant | Usage | Outcome |
|---|---|---|---|
| 2026-12-26 | GitHub Copilot / Copilot SDK in VS Code | README and environment-template audit; documentation of setup, test logins, feature status, and AI usage | README and `.env.example` updated and included in repository documentation |
| 2026-12-26 | OpenAI-compatible support adapter (optional application feature) | Customer support question intent/tool selection via `SUPPORT_AI_API_KEY`, `SUPPORT_AI_BASE_URL`, and `SUPPORT_AI_MODEL` | Implemented; server-side tools remain authoritative and an offline grounded fallback is used when no key is configured |

### Core requirement status

- **M1 — Implemented:** customer, restaurant, rider, and admin JWT roles, validation, and common errors. `ADMIN_EMAIL`/`ADMIN_PASSWORD` bootstrap an admin on startup.
- **M2 — Implemented:** legal transitions, cancellation rules, idempotent order creation, and payment-gated acceptance.
- **M3 — Implemented:** current rider location in SQLite R*Tree or PostGIS, indexed nearby lookup, and 60-second offline cutoff.
- **M4 — Implemented:** asynchronous durable dispatch, nearest eligible rider offers (load is only a distance-tie-breaker), 30-second expiration/reassignment, capacity checks, and transactional single assignment. PostgreSQL workers use configurable concurrent `FOR UPDATE SKIP LOCKED` consumers; unique pending-offer indexes backstop races. `offer.created` tracking events include milliseconds elapsed from READY to offer creation.
- **M5 — Implemented:** SSE snapshot and live status/location/payment/assignment events across instances through Redis. ETA updates on rider-location pings using a road-adjusted straight-line approximation; it is not a road-routing ETA.
- **M6 — Implemented:** signed raw-body webhook verification, timestamp/event replay protection, amount validation, and a local mock provider that calls the webhook.
- **M7 — Implemented with an optional model:** an OpenAI-compatible model selects an allowed support tool; the server executes it and composes the final answer from real order state. Without a model key, grounded offline intent selection is used. Delay classification is deterministic and also available to operations.
- **G1/G2 — Implemented:** race/behavior integration tests and a configurable simulator that supports 50,000 workflows, arrival pacing, moving riders, and latency summaries. A 50,000-order run is intentionally an explicit long-duration soak, not a quick test.
- **Bonuses — Implemented:** max-two-order batching for the same restaurant when delivery points are within 2 km and rider capacity allows it; load-aware surge tie-breaking (nearest distance remains the primary choice) with a reported multiplier capped at 2x; rate limiting.

### Deployment and verification notes

SQLite mode is for local development and single-process testing. For multiple app instances, use the Compose PostgreSQL/PostGIS + Redis mode so orders, offers, durable jobs, and event fanout are shared. Do not deploy multiple instances against independent SQLite files.

The TypeScript build and SQLite integration suite can be checked locally without Docker. For capacity claims, run the paced simulator against an isolated/staging PostgreSQL/PostGIS + Redis deployment with production-like CPU, memory, pool, rider, and peak-arrival settings; do not treat a short local run as a 50,000-order/day guarantee. Replace all placeholder passwords/secrets before any non-local deployment, disable evaluation/mock endpoints in production, and keep `.env` out of version control.
