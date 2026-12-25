# Architecture

Tomato Live is a TypeScript/Express API for order lifecycle management, payment
webhooks, asynchronous rider dispatch, live order tracking, and order support.
The app runs as one deployable service; in PostgreSQL mode, each app instance
also runs dispatch workers.

## System diagram

```mermaid
flowchart LR
    Client[Customers, restaurants, riders, admins]
    Provider[Payment provider]
    App[Express API]
    Auth[JWT roles and request validation]
    Orders[Order and payment workflows]
    Support[Grounded support tools]
    Worker[Dispatch workers]
    DB[(SQLite or PostgreSQL + PostGIS)]
    Redis[(Redis)]
    SSE[Order tracking over SSE]

    Client --> App
    Provider -->|signed payment webhook| App
    App --> Auth
    Auth --> Orders
    Auth --> Support
    Orders --> DB
    Support --> DB
    Orders -->|ready order: durable job| DB
    Worker -->|claim jobs, create offers| DB
    Worker -->|persist event, then publish| DB
    Orders -->|persist event, then publish| DB
    DB -->|snapshot and current state| SSE
    SSE --> Client
    Orders -->|live event fanout| Redis
    Worker -->|live event fanout| Redis
    Redis -->|cross-instance Pub/Sub| SSE
    App -->|shared rate-limit counters| Redis
```

In local development, SQLite replaces PostgreSQL and in-process listeners and
rate-limit buckets replace Redis. The supported multi-instance deployment uses
PostgreSQL/PostGIS and Redis; all instances must use the same database and Redis
service.

## Main flows

### Order lifecycle and payment

1. An authenticated customer creates an order with an idempotency key. The
   order, its items, the key mapping, and the initial status event are written
   in a transaction.
2. Payment is recorded only after the webhook validates the timestamped HMAC
   over the exact raw request body, event shape, event uniqueness, and order
   amount. The mock provider uses the same webhook path.
3. The restaurant can accept an order only after payment succeeds, then marks
   it ready. Role checks and allowed state transitions guard all status changes.
4. Marking an order ready enqueues a durable dispatch job in the same
   transaction as the status and event update.

### Dispatch and assignment

The background worker claims ready jobs, finds online riders with sufficient
capacity near the restaurant, and creates a short-lived offer. In PostgreSQL,
independent workers claim jobs with `FOR UPDATE SKIP LOCKED`; unique partial
indexes and transactional order claims protect against duplicate pending
offers and concurrent assignment. Offers expire after 30 seconds and are
requeued for retry. A rider acceptance transaction validates the offer, rider
freshness/capacity, and every included order before assigning them.

When enabled, dispatch may bundle two ready orders from the same restaurant
whose delivery points are within 2 km, if a rider has capacity. Nearby rider
selection prioritizes distance; load is a tie-breaker. The stored surge
multiplier is capped at 2x and is used in that tie-break calculation; it does
not change the order total or payment.

### Tracking and support

Order status and payment events are stored in `order_events`. Event publication
is registered for after the surrounding SQL transaction commits. Authenticated
clients receive an initial order snapshot and then server-sent events (SSE);
rider location pings update active-order tracking and estimated arrival time.
Redis Pub/Sub fans live events out to subscribers connected to other app
instances.

Support tool selection can use an OpenAI-compatible model or a deterministic
offline intent matcher. The server, not the model, reads order data and
constructs the response. Delay classifications are computed from order state
and timestamps.

## Data model

| Entity | Purpose and important relationships |
|---|---|
| `users` | Customer, restaurant, rider, and admin identities. Rider rows also hold capacity, latest coordinates, and `last_seen_at`. |
| `orders` | Order state, payment state, amount in integer minor currency units, delivery coordinates, actor references, assigned rider, and lifecycle timestamps. References a customer and restaurant, and optionally an assigned rider. |
| `order_items` | Item name, quantity, and unit price for an order. Deleted with its order. |
| `idempotency_keys` | Maps `(customer_id, key)` to the created order, preventing duplicate orders on retried create requests. |
| `payments` | Accepted webhook event IDs, order, amount, and receipt time. The event ID is unique to prevent replay. |
| `dispatch_jobs` | Durable retryable queue keyed by order, with next available time and attempt count. |
| `offers` | A rider's time-limited offer and its lifecycle (`pending`, `accepted`, `expired`, or `declined`); stores the calculated surge multiplier. |
| `offer_orders` | Associates an offer with one or more orders, supporting bundled offers and per-order claim state. |
| `order_events` | Persisted order event type, JSON payload, and creation time, used for durable event history and audit. |
| `rider_geo_keys` / `rider_geo` | SQLite-only mapping and R*Tree index for nearby rider candidates. PostgreSQL instead stores rider points on `users.geo` with a GiST spatial index. |

```mermaid
erDiagram
    USERS ||--o{ ORDERS : places
    USERS ||--o{ ORDERS : fulfills
    USERS o|--o{ ORDERS : assigned_to
    ORDERS ||--|{ ORDER_ITEMS : contains
    USERS ||--o{ IDEMPOTENCY_KEYS : owns
    ORDERS ||--o{ IDEMPOTENCY_KEYS : resolves_to
    ORDERS ||--o{ PAYMENTS : paid_by_events
    ORDERS ||--o| DISPATCH_JOBS : queued_as
    USERS ||--o{ OFFERS : receives
    OFFERS ||--|{ OFFER_ORDERS : includes
    ORDERS ||--o{ OFFER_ORDERS : offered_in
    ORDERS ||--o{ ORDER_EVENTS : records
```

The diagram abstracts role-specific `users` relationships: an order has one
customer and one restaurant, and may have one assigned rider. An offer's
`offer_orders` rows connect it to one or two orders.

## Trade-offs and guarantees

- **Two database modes:** SQLite keeps setup simple for development and
  single-process testing. It uses WAL, a serialized transaction/query path, and
  an R*Tree location index. It is not a shared multi-instance database.
  PostgreSQL/PostGIS is the deployment path for concurrent workers, pooled
  connections, transactional row locks, and geographic queries. Schema
  migrations are versioned and applied at startup.
- **Durable work, polling workers:** Dispatch jobs and offers live in SQL, so
  work survives process restarts. Workers poll the queue (100 ms by default)
  rather than requiring a separate broker. This is operationally simple, but
  polling and worker count should be tuned with database capacity and measured
  traffic.
- **Database state plus Redis Pub/Sub:** SQL is the source of truth; Redis
  distributes live events and shares rate-limit counters across instances.
  Pub/Sub is not a durable event transport. Events are persisted before
  publication, but there is no automatic reconnect replay or SSE cursor
  protocol; a reconnecting client gets a fresh snapshot rather than guaranteed
  delivery of every missed event.
- **Approximate ETA:** ETA uses straight-line distance adjusted by a fixed road
  factor and speed, not a routing provider. It is inexpensive and predictable
  but should not be treated as a route-aware arrival commitment.
- **Bounded dispatch policies:** Rider eligibility uses a 60-second location
  freshness window, an 8 km default search radius, capacity checks, and a
  30-second offer expiry. Orders retry when no rider is eligible. These
  thresholds are configuration/policy choices, not guarantees of assignment
  latency.
- **Constrained AI support:** The optional model selects from allowed tools;
  the backend performs the lookup and composes an answer from current order
  data. This keeps model output from being the source of truth. If the model is
  configured but unavailable or returns an unsupported tool, the request
  fails explicitly rather than silently switching to offline intent selection.
