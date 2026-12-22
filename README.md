# Tomato Live

Order dispatch and live tracking backend. When food is ready, the nearest free rider gets an offer within seconds, no order goes to two riders, no rider carries more than their capacity, and the customer watches the rider move with an ETA.

TypeScript, Fastify, Postgres and Redis, in one deployable. API docs are at `/docs` and the raw spec at `/openapi.json`.

- [ARCHITECTURE.md](ARCHITECTURE.md): how the parts fit together, with diagrams
- [docs/BUILD_STEPS.md](docs/BUILD_STEPS.md): how it was built, the problems found, test results and where each requirement is checked

## Run it

With Docker:

```bash
docker compose up --build        # http://localhost:3000/docs
```

Without Docker you need Node 22.12 or newer, Postgres and Redis:

```bash
cp .env.example .env             # then edit the connection URLs
npm install
npm run dev                      # migrations run on boot
```

Tests need a real Postgres and Redis, because the races do not show up against mocks:

```bash
docker compose up -d postgres redis
docker compose exec postgres createdb -U tomato tomato_test
npm test
```

## Try the whole flow

1. `POST /api/eval/actors` with `{"riders":1,"restaurants":1,"customers":1,"near":{"lat":19.07,"lng":72.87}}`. Keep the ids and tokens.
2. Customer: `POST /api/orders` with an `Idempotency-Key` header and `{"restaurant_id":"..."}`.
3. Customer: `POST /api/payments/mock/pay` with `{"order_id":"..."}`. The order becomes ACCEPTED.
4. Customer: `curl -N -H "Authorization: Bearer <token>" <url>/api/orders/<id>/track`.
5. Restaurant: `POST /api/orders/:id/status` with `{"status":"READY"}`.
6. Rider: `POST /api/riders/:id/location`, then `GET /api/riders/:id/offers`, then `POST /api/riders/:id/offers/:offerId/accept`.
7. Rider: send `PICKED_UP`, then `DELIVERED`.

## Simulator

```bash
npm run simulate                                                   # 200 orders, 100 riders
npm run simulate -- --url https://your-app --orders 300 --minutes 2
```

It uses only the public API. Riders move, ping, ignore some offers and send every accept twice; every tenth order is sent twice. It exits with an error on any double assignment, capacity breach, unassigned order or failed request.

## How it works

```
customer / restaurant / payment webhook        rider app                customer tracking
              |                                    |                          ^
          Order API ---- job (same tx) ---.    Rider API                Realtime gateway
              |                           v        |                          ^
              v                    Dispatch worker |                          |
          Postgres  <-- lock, reserve, offer --'   '-- ping --> Redis -- pub/sub
     orders, offers, load, queue          ^------- nearest riders ---'
```

- **Postgres is the authority.** Orders, offers, rider load, payments and the job queue (pg-boss) live there. The job that dispatches an order commits in the same transaction that marks it READY.
- **Redis is fast and disposable.** It holds rider positions, last-seen times, pub/sub and rate limits. If it is emptied, riders reappear with their next ping.

| Folder in `src/modules` | Responsibility |
| --- | --- |
| `auth` | Registration, login, JWT, roles |
| `orders` | Creation, idempotency, state machine |
| `payments` | Signature check, webhook, mock provider |
| `riders` | Location store, offers endpoints |
| `dispatch` | Dispatcher, offers, surge |
| `tracking` | SSE stream, ETA |
| `support` | AI answers, delay reasons |
| `ops` | Delays, surge, releasing a stuck order |
| `eval` | Test hook |

### How is double assignment prevented?

1. A worker locks the order row, then checks it is READY with no rider and no live offer.
2. It reserves a slot with `UPDATE riders SET load = load + 1 WHERE id = $1 AND load < capacity`. A pending offer uses a slot, so a rider cannot accept their way past capacity.
3. It inserts the offer in the same transaction.

Two database constraints back this up even if the code is wrong: a unique index allows one `PENDING` or `ACCEPTED` offer per order, and `CHECK (load BETWEEN 0 AND capacity)` limits each rider. Every transaction locks order, then offer, then rider, so they cannot deadlock.

### What happens when a rider accepts after the timeout?

They get `409 OFFER_EXPIRED` and nothing changes. The deadline is compared with `clock_timestamp()` in the database after the order lock is held, so it is right even if the expiry job is late. If accept and expiry arrive together, whichever gets the lock first wins. Repeating an accept that succeeded returns 200.

### How do location writes scale?

A ping is one atomic Redis script that overwrites that rider's single entry. Postgres is not touched, and memory grows with riders, not pings. 5,000 riders pinging every 5 seconds is 1,000 small writes a second. API instances are stateless and can be added; past one Redis server, the index splits by city.

### Offline riders

Nearest-rider search ignores anyone not seen for 60 seconds, so the cutoff is exact. A sweep every 5 seconds removes them from the index. An accepted order is never reassigned automatically; an admin can release it with `POST /api/ops/orders/:id/release`.

### Finding a rider

The radius is 3 km, then 5 km, then 8 km on later attempts. Orders nobody can take are retried after 2 to 15 seconds (every 2 minutes once they have waited 30 minutes), and as soon as a rider nearby frees up. They are never dropped. If every nearby rider has let an offer lapse, the order can go back to one after 20 seconds.

- **Batching:** a rider about to collect from the same restaurant, with a drop within 2 km of this one, is chosen if they are at most 300 m farther than the nearest rider. The order then shows `batched_with`.
- **Surge:** where waiting orders reach 1.5 times the free slots, with at least 3 waiting, the search starts at 12 km. See `GET /api/ops/surge`.
- **Rate limits:** per signed-in user, not per address, with `Retry-After`. The limits are in `src/config.ts`.

## Order rules

| From | To | Who |
| --- | --- | --- |
| PLACED | ACCEPTED | The payment webhook, automatically |
| ACCEPTED | READY | Restaurant |
| READY | PICKED_UP | Assigned rider |
| PICKED_UP | DELIVERED | Assigned rider |
| PLACED, ACCEPTED | CANCELLED | Customer, restaurant |
| READY | CANCELLED | Restaurant |

Admin may make any legal move. Anything else returns `409 INVALID_TRANSITION`. Repeating the current status returns 200 and changes nothing.

`Idempotency-Key` is required on `POST /api/orders`. The same key and body returns the original order; the same key with a different body returns 422.

## Tracking stream

`GET /api/orders/:id/track` is Server-Sent Events. Send the token as a bearer header, or as `?access_token=` from a browser `EventSource`.

| Event | When |
| --- | --- |
| `snapshot` | On connect |
| `status` | The order or its offer changes |
| `location` | The assigned rider pings |
| `eta` | Every 15 seconds |

Every event has the same body:

```json
{"type":"location","order_id":"...","status":"PICKED_UP","dispatch_status":"ASSIGNED","rider":{"id":"...","lat":19.07,"lng":72.87},"eta_seconds":540,"eta_at":"...","updated_at":"..."}
```

The stream closes after DELIVERED or CANCELLED. The ETA is preparation time left, travel to the restaurant, travel to the customer and handover time. Travel is straight-line distance times 1.35 at the rider's recent speed, kept between 12 and 35 km/h.

## Payment webhook

`X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`

| Case | Response |
| --- | --- |
| Missing, malformed or wrong signature | 401 `INVALID_SIGNATURE` |
| Timestamp more than 5 minutes away | 401 `STALE_SIGNATURE` |
| Same event again | 200 with `duplicate: true`, no effect |
| Same event id, different body | 409 `EVENT_ID_REUSED` |
| Amount differs from the order total | 422 `AMOUNT_MISMATCH` |

`total` and `amount` are in rupees.

## AI support

`POST /api/support/ask` with `{"question":"where is my order?","order_id":"..."}`. The facts come from read-only tools over one order that the server has already checked the caller may see. A model reply is used only if it called the status tool and claims no status, time or lateness the tools did not return. Otherwise, and whenever no model is configured or it fails, the answer is a template filled from the same data. `source` says which one was used.

Any OpenAI-compatible API with tool calling works: set `AI_BASE_URL`, `AI_API_KEY` and `AI_MODEL`. Delay reasons for ops (`GET /api/ops/delays`) come from fixed rules over recorded timestamps, not from the model.

## Deploy for free

1. Create a Supabase project in Singapore and copy its **session pooler** connection string.
2. In Render, create a Blueprint from this repository. `render.yaml` sets up the app and Redis; paste the connection string as `DATABASE_URL` and choose an admin login.
3. Point a free uptime monitor at `/health` every 10 minutes. It keeps Render awake and Supabase active.
4. Run the simulator against the live URL.

## Choices the brief left open

- The order body is not specified, so only `restaurant_id` is required for test restaurants. Common spellings such as `restaurantId`, `delivery_location` and `qty` are accepted. Test restaurants also accept item names and prices that are not on their menu; real restaurants never do.
- Eval riders start online at a random point within 2 km of `near`. A rider who has really pinged is preferred over one who has not.
- A rider is "free" while they have spare capacity.
