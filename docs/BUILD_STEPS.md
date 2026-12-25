# Build steps

How Tomato Live was built, in order, with the problems found and how each requirement is checked. The design is in [ARCHITECTURE.md](../ARCHITECTURE.md).

## Daily log

| Date | What was done |
| --- | --- |
| 22 Dec 2026 | Planned and built the backend, tests, simulator and documents. First push to GitHub. Added test logins, a feature status table and an AI usage log for the submission checklist. Cut idle database traffic to fit the free plans. Ran the app in Docker on a Windows PC, where two simulator runs passed. Moved the published database ports so the tests can run on a PC that already has Postgres. All 56 tests then passed on that PC. Deployed the app and Redis to Render and the database to Supabase, all in Singapore. Three runs of 300 orders passed on the live site. |
| 23 Dec 2026 | Closed the database tables to Supabase's own web API with row level security, and added a test for it. |
| 24 Dec 2026 | The live site was asleep when checked and took about 18 seconds to wake. Set up an UptimeRobot monitor that checks it every 5 minutes, with email alerts. Wrote [MANUAL_CHECK.md](MANUAL_CHECK.md), a set of steps to check the live site against the brief by hand, and ran every step on the live site: all gave the expected result. Refactored the code into smaller files (section 9) and pushed it as the commit "Split large files into smaller modules". Wrote [REQUIREMENTS_CHECK.md](REQUIREMENTS_CHECK.md), the same kind of steps for M1 to M7, G1 and G2, and ran them on the live site: all gave the expected result (section 11). Reduced database work per order and added two indexes (section 10). |
| 25 Dec 2026 | Ran the dispatch race tests on the Windows PC, following REQUIREMENTS_CHECK.md. All 16 passed, but the run ended with an error from the app shutting down. Fixed the shutdown and added a test for it (section 8). Ran M1 to M7 and the simulator on the live site again: all gave the expected result (section 11). |

The sections below give the detail.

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
- `POST /api/eval/actors` and one test login per role, which exist only when `EVAL_ENABLED=true`.
- Order creation that needs an `Idempotency-Key`. The key and the order commit together.
- The state machine, with a rule for who may make each move.
- The signed payment webhook, and a mock provider that calls it the way a real one would.

## 4. Rider locations and dispatch (M3, M4)

- One atomic Redis script per ping, and a nearest-rider search that ignores anyone silent for 60 seconds.
- A queue worker that locks the order, reserves the rider's slot and makes the offer in one transaction.
- Offer expiry after 30 seconds, then the next nearest rider.
- A sweep, every 2 seconds while there is work, that recovers anything a lost job or a crash leaves behind.

## 5. Live tracking and AI support (M5, M7)

- A Server-Sent Events stream with status, rider position and an ETA that changes as the rider moves.
- Support answers built from read-only tools. A model's reply is thrown away if it claims anything the tools did not return.
- Delay reasons for ops, worked out from recorded timestamps.

## 6. Bonus features

- **Batching:** two orders from one restaurant with nearby drops go to one rider.
- **Surge:** areas with too few riders search wider.
- **Rate limiting:** per signed-in user.

## 7. Tests and simulator (G1, G2)

- 59 tests that run against a real Postgres and Redis, because races do not show up against mocks.
- `npm run simulate`, which drives the public API with moving riders. It fails on any double assignment, capacity breach, unassigned order or failed request.

## 8. Problems found and fixed

| Problem | How it was found | Cause | Fix |
| --- | --- | --- | --- |
| "Duplicate key" errors under load. No order was assigned twice, because the unique index refused it | First simulator run | A query that waited for the order lock still judged the offers by data read before the wait | Lock first, then read again in a second query |
| New orders waited behind old ones nobody could reach | Running the tests again on a database full of old orders | The sweep handled the oldest orders first | New orders go first, and old ones retry less often |
| A rider coming online did not trigger a retry | Repeated test runs | While fixing the problem above, a query was written that Postgres rejected. The error was only logged | Corrected the query. The dispatch, API and tracking tests now also fail if any background error is logged |
| With Redis down, requests took 10 seconds or more | Stopping Redis on purpose while writing these docs | Each request kept waiting for Redis to come back | Redis commands now give up after 2 seconds |
| An idle app moved about 12 GB a month to and from the database. Render and Supabase each allow 5 GB | Measured the traffic, because the site has to stay up until 31 January | The queue and the sweep asked Postgres for work every second or two | Work now wakes the queue directly, and the database is checked every 30 seconds when idle. Idle traffic is about 0.8 GB a month |
| All tests were skipped on a Windows PC with "password authentication failed" | First `npm test` on that PC | Something else on the PC, most likely another Postgres, answered on port 5432 instead of the one in Docker | Compose now uses ports 15432 and 16379, and the tests follow |
| One test failed after many runs on the same database | Repeating the whole suite | It looked for its order in the list of late orders, which shows the 500 latest. Earlier runs had left more than that | The test now makes its order late enough to be near the top |
| The Supabase project was created in Tokyo, far from the app in Singapore | Reading the region on the project page | The website offered only "Asia-Pacific" and chose the city itself | Deleted the empty project and created it again from the Supabase command line with `--region ap-southeast-1` |
| Supabase marked every table "Unrestricted" | Looking at the tables in its dashboard | Row level security was off, so Supabase's own web API could have served the tables to anyone with the project's public key | `migrations/002_row_level_security.sql` turns it on for every table, and a test checks that no table is missed |
| The race tests passed, but the run was marked failed with "Cannot use a pool after calling end on the pool" | Running them by hand on the Windows PC | On shutdown the app stopped its 2-second sweep timer but did not wait for a sweep already running, then closed the database under it. No data was at risk: each change is one transaction, and the next sweep repeats missed work | `Dispatcher.stop` now waits for the running sweep before the database closes. A new test closes the app in the middle of a sweep |

## 9. Refactor

On 24 December 2026 the larger files were split, so that each one has a single job. No endpoint, JSON shape or rule changed.

| Before | After |
| --- | --- |
| `src/app.ts` held the error format, body parsing, plugins and health check | They are in `src/http`. `app.ts` only connects the parts |
| Registration and the test logins each had their own SQL to create an account | Both use `createAccount` in `auth/accounts.ts` |
| Order routes also held the menu routes, the response shape and the spelling fixes for request bodies | `menu-routes.ts`, `presenter.ts` and `order-body.ts` |
| The order service also priced items | `pricing.ts` |
| The dispatcher also ranked riders | `dispatch/candidates.ts`. The dispatcher is still the only place that creates an offer |
| The ops route held the SQL that takes an order off a rider | `releaseOrder` in `dispatch/offers.ts`, beside the other offer rules |
| The tracking route held the whole event stream | `tracking/stream.ts` |
| The support service held the AI calls, the answer texts and the check for invented claims | `model.ts` and `answers.ts` |
| Rupee and paise conversions were repeated in several files | `lib/money.ts` |

How it was checked: all 57 tests passed before and after, and the generated OpenAPI document and route list were identical before and after. The production build then took 300 orders with 100 riders in 1 minute, twice the rate in the brief, on a development machine at full speed: 300 of 300 delivered, no rule breaches, no failed requests, and every order accepted within 1.0 second.

## 10. Optimization

On 24 December 2026 the app was measured under load and the wasted work removed. No endpoint, JSON shape or rule changed: the generated OpenAPI document is identical before and after.

| Change | Where | Why |
| --- | --- | --- |
| Placing an order makes 7 trips to the database, not 11 | `orders/service.ts` | The order, its lines and its first event are one statement. The response reuses the lines it has just written |
| A status move writes the order row and its event in one statement | `orders/service.ts` | The row used to be written twice for ACCEPTED, READY and CANCELLED |
| Reserving a rider's slot and making the offer are one statement | `dispatch/dispatcher.ts` | The order lock is held for less time. The slot check, unique index and `CHECK` are unchanged |
| Accept, reject and expire lock the order without also reading all of it | `orders/repository.ts`, `dispatch/offers.ts` | They never used the result |
| The 30-second expiry job looks at the offer before it locks anything | `dispatch/offers.ts` | Most offers have been accepted by then, so there is nothing to do |
| The search for a batching partner is skipped when every nearby rider is idle | `dispatch/candidates.ts` | An idle rider has no order to batch with |
| A checked token is remembered until it expires | `http/plugins.ts` | A rider sends the same token every second. A new test checks that an expired token is still refused |
| Indexes for the order lists of riders and admins | `migrations/003_list_indexes.sql` | Both lists used to read the whole orders table |

Before and after, side by side on one development machine with about 1 ms of added delay each way to Postgres:

| Median time | Before | After |
| --- | --- | --- |
| Place an order | 35 ms | 24 ms |
| Payment webhook | 32 ms | 26 ms |
| Mark READY | 31 ms | 25 ms |
| READY to offer made | 45 ms | 35 ms |
| Accept an offer | 26 ms | 23 ms |
| Rider's order list, query only, 200,000 orders stored | 14.7 ms | 0.3 ms |
| Admin's order list, query only, 200,000 orders stored | 124.9 ms | 0.3 ms |

The simulator then ran 300 orders with 100 riders in 2 minutes against both versions, each limited to a tenth of a CPU, with `--ignore 0`:

| Measure | Before | After |
| --- | --- | --- |
| Orders delivered, rule breaches, failed requests | 300, 0, 0 | 300, 0, 0 |
| Database queries | 41,350 | 36,042 |
| CPU time used by the app | 11.6 s | 11.0 s |
| READY to accepted by a rider | median 0.8 s, 95% within 2.6 s | median 0.7 s, 95% within 2.7 s |
| API response time | median 5 ms, 95% within 287 ms | median 5 ms, 95% within 295 ms |

So single order requests are faster, but the overall times of this run did not change. Most of its requests are riders asking for offers once a second, which was already one short query, and the wait for a rider is mostly the time until that next request.

Tried and left out: keeping rate limit counters in the app instead of Redis used about 8% less CPU, but each copy of the app would then have its own limit. Two Node.js settings (`--always-sparkplug` and a larger `--max-semi-space-size`) did not help.

## 11. Results

Checked on a development machine on 22 December 2026.

| Check | Result |
| --- | --- |
| Type check | No errors |
| Tests | 57 of 57 passed. The 58th was added on 24 December, and all 58 passed then. The 59th was added on 25 December, and all 59 passed then |
| `npm audit` | 0 known vulnerabilities |
| Simulator: 300 orders in 2 minutes, 100 riders, app limited to a tenth of a CPU | Passed |

Simulator details:

| Measure | Value |
| --- | --- |
| Orders delivered | 300 of 300 |
| Double assignments or capacity breaches | 0 |
| Failed requests | 0 of 20,665 |
| READY to accepted by a rider | median 0.8 s, 95% within 4.6 s, longest 31.4 s |
| API response time | median 4 ms, 95% within 390 ms |
| Tracking streams that saw the delivery | 30 of 30 |

This is the latest of several runs. All complete runs passed. The slowest had 95% of orders accepted within 12.8 seconds, before the change that made the app quieter.

With `--ignore 0`, two runs of 200 and 400 orders at full speed had every order accepted within 1.0 second, and no offer expired.

Waits over 30 seconds are orders whose first offer was ignored until it timed out. The simulator ignores some offers on purpose.

### On a Windows PC with Docker

These runs used `docker compose up --build` on 22 December 2026, with 200 orders and 100 riders in 2 minutes.

| Measure | First run, some offers ignored | Second run, `--ignore 0` |
| --- | --- | --- |
| Orders delivered | 200 of 200 | 200 of 200 |
| Rule breaches | 0 | 0 |
| Failed requests | 0 of 20,699 | 0 of 18,219 |
| READY to accepted by a rider | median 0.7 s, 95% within 30.2 s, longest 31.5 s | median 0.6 s, 95% within 1.0 s, longest 1.1 s |
| API response time | median 10 ms, 95% within 26 ms | median 9 ms, 95% within 26 ms |
| Tracking streams that saw the delivery | 20 of 20 | 20 of 20 |

The 30-second waits in the first run raised the question of whether dispatch was slow. It was not: they went away once riders stopped ignoring offers. The simulator now reports how many offers were ignored.

`npm test` on the same PC, with Postgres and Redis from Docker: 56 of 56 tests passed in 33 seconds. The 57th test was added later.

### On the live site

Render and Supabase free plans, 22 December 2026, 300 orders and 100 riders in 2 minutes. The simulator ran from another network, so response times include the trip over the internet.

| Measure | Some offers ignored | `--ignore 0`, straight after another run | `--ignore 0`, after a 65-second wait |
| --- | --- | --- | --- |
| Orders delivered | 300 of 300 | 300 of 300 | 300 of 300 |
| Rule breaches | 0 | 0 | 0 |
| Failed requests | 0 of 18,257 | 0 of 16,027 | 0 of 16,388 |
| READY to accepted by a rider | median 1.4 s, 95% within 31.4 s, longest 32.1 s | median 1.6 s, 95% within 32.1 s, longest 62.5 s | median 1.3 s, 95% within 2.0 s, longest 2.4 s |
| API response time | median 258 ms, 95% within 586 ms | median 272 ms, 95% within 672 ms | median 253 ms, 95% within 501 ms |
| Tracking streams that saw the delivery | 30 of 30 | 30 of 30 | 30 of 30 |

The long waits in the first two runs came from the riders of the run just before. They had stopped, but the brief counts a rider as online until 60 seconds after the last ping, so they still received offers that nobody answered. Each such offer moved on after 30 seconds. After a 65-second wait they were gone, and so were the long waits. Leave a minute between runs when measuring speed.

### Requirement checks on 24 December 2026

After the refactor was pushed, every step in [REQUIREMENTS_CHECK.md](REQUIREMENTS_CHECK.md) was run. M1 to M7 and G2 ran against the live site. G1 ran on a development machine.

| Requirement | Main result |
| --- | --- |
| M1 | Four roles log in. Seven kinds of bad request all get the same error shape |
| M2 | Illegal moves get `409`. 10 identical requests at once made 1 order |
| M3 | Rider online after 50 seconds of silence, offline after 62, back with one ping |
| M4 | Offer moved to the next nearest rider after 30 seconds. 6 orders at once gave a capacity-2 rider exactly 2 |
| M5 | Every ping reached the tracking stream, and the ETA fell to 0 at delivery |
| M6 | False, altered and old signatures get `401`, a wrong amount gets `422`, a repeated event changes nothing |
| M7 | Answers matched the order each time, and an unpaid order was reported late with `PAYMENT_PENDING` |
| G1 | 16 of 16 dispatch tests passed |
| G2 | 200 orders, 100 riders: all delivered, 0 rule breaches, 0 of 15,382 requests failed, READY to accepted median 1.4 s and 95% within 2.2 s |

### Final check on 25 December 2026

After the optimization and the shutdown fix were pushed, every M1 to M7 step in [REQUIREMENTS_CHECK.md](REQUIREMENTS_CHECK.md) was run on the live site again, and every result matched. The simulator then ran 200 orders and 100 riders in 2 minutes on the live site, with some offers ignored:

| Measure | Value |
| --- | --- |
| Orders delivered | 200 of 200 |
| Rule breaches | 0 |
| Failed requests | 0 of 16,653 |
| READY to accepted by a rider | median 1.3 s, 95% within 2.0 s, longest 31.9 s |
| API response time | median 244 ms, 95% within 440 ms |
| Tracking streams that saw the delivery | 20 of 20 |

## 12. Still to do

- [x] First push to GitHub.
- [x] Build and run the Docker image.
- [x] Run the 56 tests on the Windows PC.
- [ ] Check that CI passes on GitHub.
- [x] Deploy to Render and Supabase, following the [README](../README.md#deploy-for-free).
- [x] Run the simulator against the live URL.
- [x] Set up the uptime monitor with email alerts.
- [ ] Check the real data use on Render and Supabase.
- [ ] Optional: set the `AI_` variables. Without them, support answers come from templates.

## Requirements and where they are checked

| Requirement | Code | Checked by |
| --- | --- | --- |
| M1 Auth, roles, validation, errors | `src/modules/auth`, `src/http` | `tests/api.test.ts`: auth and errors |
| M2 State machine, idempotent orders | `src/modules/orders` | `tests/api.test.ts`: order creation, state machine |
| M3 Rider locations | `src/modules/riders` | `tests/dispatch.test.ts`: choosing a rider |
| M4 Dispatch | `src/modules/dispatch` | `tests/dispatch.test.ts`: races, recovery |
| M5 Live tracking and ETA | `src/modules/tracking` | `tests/tracking.test.ts` |
| M6 Payments | `src/modules/payments` | `tests/api.test.ts`: payment webhook |
| M7 AI support, delay reasons | `src/modules/support`, `src/modules/ops` | `tests/support.test.ts` |
| G1 Tests for dispatch races | `tests/dispatch.test.ts` | The same file |
| G2 Simulator | `scripts/simulate.ts` | Results above |
| Bonus: batching, surge, rate limiting | `src/modules/dispatch`, `src/http/plugins.ts` | `tests/dispatch.test.ts`, `tests/api.test.ts` |
| OpenAPI docs at `/docs` | `src/http/plugins.ts` | `tests/api.test.ts`: contract |
