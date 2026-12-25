# Tomato Live

Order dispatch and live tracking backend. When food is ready, the nearest free rider gets an offer within seconds, no order goes to two riders, no rider carries more than their capacity, and the customer watches the rider move with an ETA.

TypeScript, Fastify, Postgres and Redis, in one deployable. API docs are at `/docs` and the raw spec at `/openapi.json`.

**Live:** https://tomato-live-87ag.onrender.com ([API docs](https://tomato-live-87ag.onrender.com/docs), [health](https://tomato-live-87ag.onrender.com/health))

- [ARCHITECTURE.md](ARCHITECTURE.md): how the parts fit together, with diagrams
- [docs/BUILD_STEPS.md](docs/BUILD_STEPS.md): how it was built, the problems found, test results and where each requirement is checked
- [docs/REQUIREMENTS_CHECK.md](docs/REQUIREMENTS_CHECK.md): steps to check requirements M1 to M7, G1 and G2 by hand, with the output of each
- [docs/MANUAL_CHECK.md](docs/MANUAL_CHECK.md): steps to check the architecture, contract and test hooks by hand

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
npm install
docker compose up -d postgres redis
docker compose exec postgres createdb -U tomato tomato_test   # first time only
npm test
```

Compose publishes Postgres on port 15432 and Redis on 16379, so they do not clash with copies already installed on your computer. To test against other servers, set `TEST_DATABASE_URL` and `TEST_REDIS_URL`.

## Try the whole flow

1. Sign in with the [test logins](#test-logins), or create fresh actors: `POST /api/eval/actors` with `{"riders":1,"restaurants":1,"customers":1,"near":{"lat":19.07,"lng":72.87}}`. Keep the ids and tokens.
2. Customer: `POST /api/orders` with an `Idempotency-Key` header and `{"restaurant_id":"..."}`.
3. Customer: `POST /api/payments/mock/pay` with `{"order_id":"..."}`. The order becomes ACCEPTED.
4. Customer: `curl -N -H "Authorization: Bearer <token>" <url>/api/orders/<id>/track`.
5. Restaurant: `POST /api/orders/:id/status` with `{"status":"READY"}`.
6. Rider: `POST /api/riders/:id/location`, then `GET /api/riders/:id/offers`, then `POST /api/riders/:id/offers/:offerId/accept`.
7. Rider: send `PICKED_UP`, then `DELIVERED`.

## Test logins

Where `EVAL_ENABLED=true`, including `docker compose` and the Render setup, these accounts exist from the first start. The password for all four is `tomato-demo`.

| Role | Email |
| --- | --- |
| Customer | `customer@tomato.test` |
| Restaurant | `restaurant@tomato.test` |
| Rider, carries 2 orders | `rider@tomato.test` |
| Admin | `admin@tomato.test` |

Send `{"email":"...","password":"tomato-demo"}` to `POST /api/auth/login`. The reply has the account's `id` and `token`; the restaurant's `id` is the `restaurant_id` for an order. The rider needs to send a location ping near `{"lat":12.97,"lng":77.59}` before they get offers. These are public test accounts, so never turn them on where real data is kept.

## Simulator

```bash
npx tsx scripts/simulate.ts                  # 200 orders, 100 riders, local app
npx tsx scripts/simulate.ts --ignore 0       # the same, with no ignored offers
npx tsx scripts/simulate.ts --url https://your-app --orders 300 --minutes 2
```

Start the app first. `npm run simulate` also works when you need no options. It uses only the public API. Riders move, ping, ignore 3% of offers and send every accept twice; every tenth order is sent twice. An ignored offer makes its order wait about 30 seconds, as the brief requires, so use `--ignore 0` to see dispatch speed alone. It exits with an error on any double assignment, capacity breach, unassigned order or failed request.

## Feature status

| Feature | Status |
| --- | --- |
| M1 Auth, roles, validation, one error format | Done |
| M2 State machine, idempotent order creation | Done |
| M3 Rider locations in Redis GEO, offline after 60 seconds | Done |
| M4 Dispatch, 30-second offers, no double assignment | Done |
| M5 Live tracking over SSE with a changing ETA | Done |
| M6 Signed payment webhook, mock provider | Done |
| M7 AI support and delay reasons | Done. Answers come from templates unless an AI model is configured. The model path is tested with a stand-in, not yet with a real provider |
| G1 Tests for dispatch races | Done |
| G2 Simulator | Done |
| Bonus: batching, surge, rate limiting | Done |
| Live deployment | Done: https://tomato-live-87ag.onrender.com |
| Frontend | Not built. The brief makes it optional |

Test results are in [docs/BUILD_STEPS.md](docs/BUILD_STEPS.md#11-results).

## AI usage log

I used Claude (Opus 5.6) throughout. In short: **Claude wrote the code, the tests and the documents. I set the constraints, questioned the choices, ran it on real machines, and deployed it.** Several of the fixes below exist because of what I asked or ran.

### What I did, and what it changed

| Date | What I did | What changed because of it |
| --- | --- | --- |
| 22 Dec 2026 | Set the rule that hosting must cost nothing, and asked whether Postgres and Redis could sit on different platforms | The design moved to Render for the app and Redis, and Supabase for Postgres |
| 22 Dec 2026 | Proposed Vercel, then chose Render after comparing them | The dispatch worker and tracking streams run all the time, in one deployable |
| 22 Dec 2026 | Questioned whether free hosting would really last until 31 January | Claude measured the idle traffic: about 12 GB a month against limits of 5 GB. It is now about 0.8 GB |
| 22 Dec 2026 | Built and ran the Docker image for the first time, and ran the simulator twice against it | Confirmed that the image works. The long waits in my first run led to the ignored-offers line in the simulator report |
| 22 Dec 2026 | Ran the full test suite on my Windows PC, where it failed to connect | Showed a port clash that Claude's own runs had missed. The published ports changed, and all the tests then passed |
| 22 Dec 2026 | Asked for a separate architecture file and a record of every build step | [ARCHITECTURE.md](ARCHITECTURE.md) and [docs/BUILD_STEPS.md](docs/BUILD_STEPS.md) |
| 22 Dec 2026 | Created the repository, added the CI workflow and pushed every version | Tests are set to run on GitHub for each push |
| 22 Dec 2026 | Set up Supabase and Render and deployed the app. The database first landed in Tokyo, so I created it again in Singapore | The [live site](https://tomato-live-87ag.onrender.com), with the app and its data in one region |
| 23 Dec 2026 | Checked the live database and questioned the "Unrestricted" label on every table | Row level security on every table, and a test that keeps it on |
| 24 Dec 2026 | Set up an UptimeRobot monitor that checks the site every 5 minutes and emails me if it goes down | The free app no longer goes to sleep between visits |
| 25 Dec 2026 | Ran the dispatch race tests by hand on my PC. They passed, but I noticed the run still ended with an error | It was a real fault in how the app shuts down, now fixed and covered by a test |

### What Claude did

| Date | Work |
| --- | --- |
| 22 Dec 2026 | Wrote the plan, the design, all the code, the tests, the simulator and the documents. Ran the tests and the load tests, including on the live site. Committed the first version, and fixed the problems listed in [docs/BUILD_STEPS.md](docs/BUILD_STEPS.md#8-problems-found-and-fixed) |
| 23 Dec 2026 | Wrote the row level security migration and its test |
| 24 Dec 2026 | Rewrote this log at my request, from the record of our work. Wrote the steps in [docs/MANUAL_CHECK.md](docs/MANUAL_CHECK.md) and [docs/REQUIREMENTS_CHECK.md](docs/REQUIREMENTS_CHECK.md) and tried them on the live site. Refactored the code into smaller files at my request, with no change to the API. Optimized it at my request: fewer database trips per order and two new indexes, measured before and after in [docs/BUILD_STEPS.md](docs/BUILD_STEPS.md#10-optimization) |
| 25 Dec 2026 | Found the cause of the shutdown error, fixed it, and added the test. Ran the M1 to M7 checks and the simulator on the live site again |

The app itself can also use an AI model to word support answers. See [AI support](#ai-support).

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
| `orders` | Creation, pricing, menus, idempotency, state machine |
| `payments` | Signature check, webhook, mock provider |
| `riders` | Location store, offers endpoints |
| `dispatch` | Dispatcher, offers, surge |
| `tracking` | SSE stream, ETA |
| `support` | AI answers, delay reasons |
| `ops` | Delays, surge, releasing a stuck order |
| `eval` | Test hook and test logins |

What every request shares (JSON bodies, error format, sign-in, rate limits, docs) is in `src/http`. `src/app.ts` connects the parts.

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

The radius is 3 km, then 5 km, then 8 km on later attempts. Orders nobody can take are retried after 2 to 15 seconds (less and less often once they have waited 30 minutes), and as soon as a rider nearby frees up. They are never dropped. If every nearby rider has let an offer lapse, the order can go back to one after 20 seconds.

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

1. Create a Supabase project in Singapore. The website may only offer "Asia-Pacific" and pick Tokyo, so name the region from a terminal: `npx supabase login`, then `npx supabase projects create tomato-live --region ap-southeast-1`. In the project settings, turn off the Data API, which this app does not use. Copy its **session pooler** connection string (port 5432).
2. In Render, create a Blueprint from this repository. `render.yaml` sets up the app and Redis; paste the connection string as `DATABASE_URL`. The `AI_` settings are optional.
3. Point a free uptime monitor at `/health` every 5 minutes and turn on its email alerts. It keeps Render awake and Supabase active, and tells you if the site goes down.
4. Run the simulator against the live URL.

## Choices the brief left open

- The order body is not specified, so only `restaurant_id` is required for test restaurants. Common spellings such as `restaurantId`, `delivery_location` and `qty` are accepted. Test restaurants also accept item names and prices that are not on their menu; real restaurants never do.
- Eval riders start online at a random point within 2 km of `near`. A rider who has really pinged is preferred over one who has not.
- A rider is "free" while they have spare capacity.
