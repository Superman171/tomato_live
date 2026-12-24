# Architecture

Tomato Live is one Node.js deployable with separate modules, backed by Postgres and Redis. This file explains how the parts fit and why. To run it, see the [README](README.md). For how it was built and tested, see [docs/BUILD_STEPS.md](docs/BUILD_STEPS.md).

## System overview

```mermaid
flowchart LR
  customer[Customer]
  restaurant[Restaurant]
  rider[Rider app]
  pay[Payment provider]
  ops[Admin / ops]

  subgraph app[One Node.js process]
    orderApi[Order API]
    webhook[Payment webhook]
    riderApi[Rider API]
    gateway[Realtime gateway, SSE]
    support[AI support]
    worker[Dispatch worker]
    sweep[Sweeps: orders and offers, offline riders]
  end

  subgraph pg[Postgres: the authority]
    tables[(Orders, offers, rider load, payments)]
    queue[(Job queue, pg-boss)]
  end

  subgraph redis[Redis: fast and disposable]
    geo[(Rider positions, GEO)]
    pubsub([Pub/sub])
  end

  customer --> orderApi
  customer --> support
  customer <--> gateway
  restaurant --> orderApi
  pay -->|signed event| webhook
  rider -->|ping every 5 s| riderApi
  rider -->|poll and accept offers| riderApi
  ops --> orderApi

  orderApi --> tables
  orderApi -->|job, same transaction| queue
  webhook --> tables
  riderApi --> geo
  riderApi --> tables
  queue --> worker
  sweep --> worker
  worker -->|nearest riders| geo
  worker -->|lock, reserve, offer| tables
  orderApi -.->|order changed| pubsub
  worker -.->|order changed| pubsub
  geo -.->|rider moved| pubsub
  pubsub -.-> gateway
  support --> tables
```

Every API route, including the rider and support routes, is rate limited through Redis, except `/health` and the payment webhook.

### Two rules that shape everything

1. **Postgres is the authority.** Every fact that must not be lost or contradicted lives there: orders, offers, rider load, payments and queued jobs. It is the only place assignment is decided.
2. **Redis is disposable.** It holds only what can be rebuilt: positions, last-seen times, pub/sub messages and rate limit counters. If it is emptied, riders reappear with their next ping.

## Modules

| Folder | Responsibility | Talks to |
| --- | --- | --- |
| `src/app.ts` | Connects the parts: services, routes, workers, shutdown | Everything |
| `src/http` | What every request shares: JSON bodies, error format, CORS, JWT, rate limits, docs, health check | Postgres, Redis |
| `src/lib` | Database, migrations, queue, geometry, money, errors, shared schemas | Postgres |
| `src/modules/auth` | Accounts, registration, login, JWT, role checks | Postgres |
| `src/modules/orders` | Creation, pricing, menus, idempotency, state machine | Postgres, queue |
| `src/modules/payments` | Signature check, webhook, mock provider | `orders` |
| `src/modules/riders` | Location store, offer endpoints | Redis, `dispatch` |
| `src/modules/dispatch` | Choosing a rider (`candidates.ts`), offers and releasing an order (`offers.ts`), surge, sweeps | Postgres, Redis, queue |
| `src/modules/tracking` | SSE stream (`stream.ts`), ETA | Redis pub/sub, Postgres |
| `src/modules/support` | Tools, AI provider calls (`model.ts`), checked and template answers (`answers.ts`), delay reasons | Postgres, Redis, AI provider |
| `src/modules/ops` | Late orders, surge view, releasing a stuck order | `support`, `dispatch` |
| `src/modules/eval` | Test hook and test logins, only when `EVAL_ENABLED=true` | Postgres, Redis |

## Order lifecycle

```mermaid
stateDiagram-v2
  [*] --> PLACED: customer orders
  PLACED --> ACCEPTED: payment webhook
  ACCEPTED --> READY: restaurant
  READY --> PICKED_UP: assigned rider
  PICKED_UP --> DELIVERED: assigned rider
  PLACED --> CANCELLED: customer or restaurant
  ACCEPTED --> CANCELLED: customer or restaurant
  READY --> CANCELLED: restaurant
  DELIVERED --> [*]
  CANCELLED --> [*]
```

The table in `src/modules/orders/state-machine.ts` is the only list of legal moves. Anything not in it returns `409 INVALID_TRANSITION`. Each move updates the order, writes a row to `order_events` and queues any follow-up job in one transaction.

## Dispatch

No HTTP request ever searches for a rider. Marking an order READY commits a job, and a worker does the rest.

```mermaid
sequenceDiagram
  autonumber
  participant Rest as Restaurant
  participant API as Order API
  participant PG as Postgres
  participant W as Dispatch worker
  participant R as Redis
  participant Rider

  Rest->>API: status READY
  API->>PG: update order and add job, one transaction
  API-->>Rest: 200
  PG->>W: dispatch-order job
  W->>R: riders within 3 km, nearest first
  W->>PG: which of them have a free slot?
  rect rgba(120, 160, 220, 0.15)
    Note over W,PG: one transaction
    W->>PG: lock order, check it is still waiting
    W->>PG: load + 1 only if load is below capacity, and insert the offer
    W->>PG: add expiry job for 30 s
  end
  Rider->>API: GET offers
  API-->>Rider: offer_id, order_id
  alt accepts in time
    Rider->>API: accept
    API->>PG: lock order, check deadline, set rider
    API-->>Rider: 200 ACCEPTED
  else rejects, or 30 s pass
    W->>PG: lock order, close offer, give the slot back
    W->>W: dispatch again to the next nearest rider
  end
```

### Choosing the rider

1. Search 3 km, then 5 km, then 8 km on later attempts. In a surging area, start at 12 km.
2. Keep riders seen in the last 60 seconds who have a free slot.
3. Put riders who have not already let this order go first, then riders who have really pinged, then the nearest.
4. Prefer a rider already collecting from the same restaurant, if their other drop is within 2 km of this one and they are at most 300 m farther than the nearest rider.
5. If nobody is free, try again after 2 to 15 seconds, or as soon as a nearby rider frees up. The order is never dropped.

### Why an order cannot go to two riders

| Layer | What it does |
| --- | --- |
| Row lock on the order | Only one worker, accept, expiry or cancel can act on an order at a time |
| Conditional update on the rider | `load = load + 1 WHERE load < capacity` lets only as many offers through as there are slots |
| Unique index `one_live_offer_per_order` | The database refuses a second live offer for the same order |
| `CHECK (load BETWEEN 0 AND capacity)` | The database refuses to overload a rider |

The first two make the code correct. The last two still hold if the code is wrong. A pending offer already uses a slot, so a rider holding several offers cannot accept past their capacity.

Locks are always taken in the same order (order, offer, rider), so these transactions cannot deadlock one another.

### Accepting after the timeout

The deadline is compared with the database clock **after** the order lock is held. A late accept gets `409 OFFER_EXPIRED` even if the expiry job has not run yet. If accept and expiry arrive together, whichever takes the lock first wins and the other sees the result.

## Rider locations

One ping runs one atomic Redis script, and Postgres is not touched.

| Redis key | Type | Holds |
| --- | --- | --- |
| `riders:geo` | GEO set | Position of every online rider, for nearest-rider search |
| `riders:seen` | Sorted set | Last ping time, for offline detection |
| `rider:<id>` | Hash | Position, time and smoothed speed |
| `rider:<id>:location` | Channel | Live movement, for tracking streams |

Each ping overwrites the last one, so memory grows with the number of riders, not the number of pings. A rider silent for 60 seconds is ignored by searches at once, and a sweep every 5 seconds removes them from the index.

## Live tracking

```mermaid
sequenceDiagram
  participant C as Customer
  participant G as Realtime gateway
  participant R as Redis pub/sub
  participant PG as Postgres
  participant Rider

  C->>G: GET /api/orders/:id/track
  G->>R: subscribe to the order
  G->>PG: read the order
  G-->>C: snapshot
  R-->>G: order changed
  G->>PG: read the order again
  G-->>C: status
  Rider->>R: ping
  R-->>G: rider moved
  G-->>C: location, with a new ETA
  loop every 15 s
    G-->>C: eta
  end
```

- The gateway subscribes **before** the first read, so a change in between is not missed.
- An "order changed" message carries no data. The gateway reads the order again, so a lost message delays an update but never shows a wrong one.
- Each process shares one Redis subscriber connection between all its streams, so any instance can serve any customer.
- The ETA adds preparation time, the trip to the restaurant, the trip to the customer, handover, and any stops before this one. It uses the rider's own recent speed.

## Payments

1. Check the HMAC over the exact bytes received, in constant time, then check the timestamp is within 5 minutes. The body is parsed only after that.
2. In one transaction, claim the event id, check the amount, record the payment and move the order to ACCEPTED.

A repeated event finds its id already claimed and changes nothing. If the transaction fails, the claim is undone too, so the provider can retry. A payment for a cancelled order is recorded as `REFUND_PENDING`.

## AI support

```mermaid
flowchart LR
  q[Question] --> access{May this user<br/>see the order?}
  access -->|no| deny[403 or 404]
  access -->|yes| tools[Read-only tools:<br/>status, ETA, delay reason]
  tools --> model[Model, if configured]
  model --> check{Every claim matches<br/>the tool results?}
  check -->|yes| answer[Model's answer]
  check -->|no| template[Template filled<br/>from the same data]
  tools -->|no model, or it failed| template
```

The server fixes which order the tools read, so no wording in a question can reach another customer's order. Delay reasons come from rules over recorded timestamps, not from the model, so the same order always gets the same reason.

## Data model

```mermaid
erDiagram
  users ||--o| riders : "is"
  users ||--o| restaurants : "is"
  users ||--o{ orders : "places"
  restaurants ||--o{ menu_items : "sells"
  restaurants ||--o{ orders : "prepares"
  riders |o--o{ orders : "delivers"
  orders ||--|{ order_items : "contains"
  orders ||--|{ order_events : "history"
  orders ||--o{ offers : "offered as"
  riders ||--o{ offers : "receives"
  webhook_events ||--o| payments : "records"
  orders ||--o{ payments : "paid by"
  users ||--o{ idempotency_keys : "sends"
```

Money is stored as whole paise, so there are no rounding errors. The schema is in [migrations](migrations). Row level security is on for every table with no policies, so only the app, which owns the tables, can read them. This matters on Supabase, which can publish tables through its own web API.

## When something fails

| Failure | What happens |
| --- | --- |
| App crashes during dispatch | The transaction is undone. The sweep, every 2 seconds while there is work and every 30 seconds when idle, finds the order and tries again |
| A queue job is lost or late | The same sweep dispatches overdue orders and expires overdue offers |
| Redis is emptied | Riders reappear with their next ping, and waiting orders are then assigned |
| Redis is down | Pings, tracking and dispatch stop until it returns. Orders and payments keep working without rate limits, up to 2 seconds slower |
| Postgres is down | Requests that need it fail with a 500 in the normal error format. Nothing is half-written |
| Rider's phone dies after accepting | The order stays with them. An admin can release it with `POST /api/ops/orders/:id/release` |
| AI provider is down or invents something | The answer comes from the template |
| Tracking connection drops | The client reconnects and gets a fresh snapshot |

## Scaling

50,000 orders a day is about 0.6 a second on average. The test of 300 orders in 2 minutes is 2.5 a second.

- **App:** instances share nothing that matters, so more can be added. Workers and sweeps are safe to run in parallel because every decision is made under a database lock.
- **Locations:** 5,000 riders pinging every 5 seconds is 1,000 small Redis writes a second. Past one Redis server, split the index by city.
- **Postgres:** it sees orders and offers but never pings, so its load follows orders, not riders. The exception is riders polling for offers, which is one short indexed query each time. The most used order lists each have an index, so they stay fast as orders pile up.

## Deployment

```mermaid
flowchart LR
  internet[Clients] --> web
  monitor[Uptime monitor] -->|/health every 5 min| web
  subgraph render[Render free plan, Singapore]
    web[App container] --> kv[(Key Value, Redis)]
  end
  subgraph supabase[Supabase free plan, Singapore]
    db[(Postgres)]
  end
  web -->|TLS, session pooler| db
```

Every part has a free plan. Render and Supabase each include 5 GB of outbound data a month, so the app goes quiet when there is nothing to do: jobs are started by a wake-up call inside the app, and the queue and sweep check the database only every 30 seconds (`IDLE_POLL_SECONDS`). The monitor stops the free app from sleeping. The setup is in [render.yaml](render.yaml), and the steps are in the [README](README.md#deploy-for-free).

## Trade-offs

| Decision | Why | Cost |
| --- | --- | --- |
| Job queue in Postgres, not Redis | A job commits together with the change that caused it, and free Redis plans do not save data to disk | More load on Postgres, and polling has to be slow when idle |
| One deployable | The brief allows it, and it is simpler to run for free | The API and workers share one CPU |
| Offers reserve a slot | Capacity cannot be exceeded by accepting several offers | A rider who ignores an offer holds a slot for up to 30 seconds |
| SSE, not WebSocket | Tracking only flows one way, and it works over plain HTTP | Browsers must send the token in the URL |
| Handwritten SQL, no ORM | The locks and conditional updates are the core of the design and should be visible | More typing |
| Accepted orders are never moved automatically | A rider may be carrying the food while their phone is offline | An admin must step in |
