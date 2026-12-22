# Build steps

How Tomato Live was built, in order, with the problems found and how each requirement is checked. The design is in [ARCHITECTURE.md](../ARCHITECTURE.md).

## 1. Read the brief and planned

- Listed every route, JSON shape, header and rule in the brief. The test hooks were copied exactly, because automated tests depend on them.
- Decided Postgres would be the authority and Redis only a fast, disposable store.
- Set a limit of zero hosting cost. Chose Render's free plan for the app and Redis, and Supabase's free plan for Postgres. Render's free plan gives a tenth of a CPU, so the load test was planned at that speed.

## 2. Set up the project

- TypeScript, Fastify, Zod, `pg`, `ioredis` and `pg-boss`.
- One configuration file that refuses to start if a setting is missing or invalid.
- One error format for every failure: `{"error": {"code", "message", "details", "request_id"}}`.
- The database schema in `migrations/001_init.sql`, applied on boot.

## 3. Auth, test hook, orders and payments (M1, M2, M6)

- JWT login with four roles. Nobody can register as an admin.
- `POST /api/eval/actors`, which exists only when `EVAL_ENABLED=true`.
- Order creation that needs an `Idempotency-Key`. The key and the order commit together.
- The state machine, with a rule for who may make each move.
- The signed payment webhook, and a mock provider that calls it the way a real one would.

## 4. Rider locations and dispatch (M3, M4)

- One atomic Redis script per ping, and a nearest-rider search that ignores anyone silent for 60 seconds.
- A queue worker that locks the order, reserves the rider's slot and makes the offer in one transaction.
- Offer expiry after 30 seconds, then the next nearest rider.
- A sweep every 2 seconds that recovers anything a lost job or a crash leaves behind.

## 5. Live tracking and AI support (M5, M7)

- A Server-Sent Events stream with status, rider position and an ETA that changes as the rider moves.
- Support answers built from read-only tools. A model's reply is thrown away if it claims anything the tools did not return.
- Delay reasons for ops, worked out from recorded timestamps.

## 6. Bonus features

- **Batching:** two orders from one restaurant with nearby drops go to one rider.
- **Surge:** areas with too few riders search wider.
- **Rate limiting:** per signed-in user.

## 7. Tests and simulator (G1, G2)

- 55 tests that run against a real Postgres and Redis, because races do not show up against mocks.
- `npm run simulate`, which drives the public API with moving riders. It fails on any double assignment, capacity breach, unassigned order or failed request.

## 8. Problems found and fixed

| Problem | How it was found | Cause | Fix |
| --- | --- | --- | --- |
| "Duplicate key" errors under load. No order was assigned twice, because the unique index refused it | First simulator run | A query that waited for the order lock still judged the offers by data read before the wait | Lock first, then read again in a second query |
| New orders waited behind old ones nobody could reach | Running the tests again on a database full of old orders | The sweep handled the oldest orders first | New orders go first, and old ones retry less often |
| A rider coming online did not trigger a retry | Repeated test runs | While fixing the problem above, a query was written that Postgres rejected. The error was only logged | Corrected the query. The dispatch, API and tracking tests now also fail if any background error is logged |
| With Redis down, requests took 10 seconds or more | Stopping Redis on purpose while writing these docs | Each request kept waiting for Redis to come back | Redis commands now give up after 2 seconds |

## 9. Results

Checked on a development machine on 22 December 2026.

| Check | Result |
| --- | --- |
| Type check | No errors |
| Tests | 55 of 55 passed |
| `npm audit` | 0 known vulnerabilities |
| Simulator: 300 orders in 2 minutes, 100 riders, app limited to a tenth of a CPU | Passed |

Simulator details, from the final code:

| Measure | Value |
| --- | --- |
| Orders delivered | 300 of 300 |
| Double assignments or capacity breaches | 0 |
| Failed requests | 0 of 19,789 |
| READY to accepted by a rider | median 1.0 s, 95% within 12.8 s, longest 41.8 s |
| API response time | median 7 ms, 95% within 909 ms |
| Tracking streams that saw the delivery | 30 of 30 |

This run began seconds after the app first started on a new, empty database, and its first 30 seconds were slow. An earlier run on a database already in use had 95% of orders accepted within 4.6 seconds. It is worth sending the live deployment a short simulator run before any timed test.

Waits over 30 seconds are orders whose first offer was ignored until it timed out. The simulator ignores some offers on purpose.

## 10. Still to do

- [ ] Push to GitHub and check that CI passes. CI also builds the Docker image, which has not been built yet.
- [ ] Deploy to Render and Supabase, following the [README](../README.md#deploy-for-free).
- [ ] Run the simulator against the live URL and add the result here.
- [ ] Optional: set the `AI_` variables. Without them, support answers come from templates.

## Requirements and where they are checked

| Requirement | Code | Checked by |
| --- | --- | --- |
| M1 Auth, roles, validation, errors | `src/modules/auth`, `src/app.ts` | `tests/api.test.ts`: auth and errors |
| M2 State machine, idempotent orders | `src/modules/orders` | `tests/api.test.ts`: order creation, state machine |
| M3 Rider locations | `src/modules/riders` | `tests/dispatch.test.ts`: choosing a rider |
| M4 Dispatch | `src/modules/dispatch` | `tests/dispatch.test.ts`: races, recovery |
| M5 Live tracking and ETA | `src/modules/tracking` | `tests/tracking.test.ts` |
| M6 Payments | `src/modules/payments` | `tests/api.test.ts`: payment webhook |
| M7 AI support, delay reasons | `src/modules/support`, `src/modules/ops` | `tests/support.test.ts` |
| G1 Tests for dispatch races | `tests/dispatch.test.ts` | The same file |
| G2 Simulator | `scripts/simulate.ts` | Results above |
| Bonus: batching, surge, rate limiting | `src/modules/dispatch`, `src/app.ts` | `tests/dispatch.test.ts`, `tests/api.test.ts` |
| OpenAPI docs at `/docs` | `src/app.ts` | `tests/api.test.ts`: contract |
