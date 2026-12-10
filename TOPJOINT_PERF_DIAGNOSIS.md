# TopJoint — Pre-Optimization Performance Diagnosis & Instrumentation Runbook

**Status:** Temporary diagnostic instrumentation implemented (`PERF_DIAG=1`, **OFF by default**); **major optimizations have NOT been applied yet**, pending measurement results on the 4-vCPU VPS and approval.

**Benchmark Context (200 VUs):**
- `21,372` HTTP requests (~`44.38 req/s`)
- `P95`: `6,650 ms` | `Max`: `~15,000 ms` | `Failures`: `~0.41%`
- Application container CPU: `119.57%` (out of `400%` across 4 cores)
- PostgreSQL container CPU: `16.14%` (out of `400%` across 4 cores)

---

## 1. Confirmed Findings vs. Hypotheses (Tasks 1–8)

### Confirmed Findings (Directly Verified in Code, Configs & Build Artifacts)

1. **Single Node.js Process Architecture (Tasks 1 & 2):**
   - `Dockerfile:60` runs `CMD ["node", "server.js"]` inside `node:24-slim` (`ENTRYPOINT ["docker-entrypoint.sh"]`, which executes `prisma migrate deploy` then `exec "$@"`, so PID 1 is a single `node server.js` process).
   - `docker-compose.prod.yml:17-40` runs one `app` service container without `replicas`, PM2, or `cluster` workers.
   - `src/proxy.ts` (Next.js 16 replacement for `middleware.ts`) executes in the same Node.js runtime (`proxy.md:255-257`).
   - **CPU implication on 4 cores:** JavaScript execution inside `node server.js` is bounded to **1 CPU core (`100%`)**; the remaining **~19.57%** above `100%` represents background native threads (V8 GC/compilation threads, libuv `zlib` threadpool, and Prisma's Rust query engine Tokio threads) spilling onto other cores. Roughly `~265%` of the `400%` VPS CPU capacity sat unused during the test.

2. **All High-Traffic Storefront Pages Are Forced Dynamic (Task 8):**
   - Verified in `.next/prerender-manifest.json`: **only** `/fr/confidentialite`, `/ar/confidentialite`, `/admin/login`, `/_not-found`, `/_global-error`, and static metadata/icon routes are prerendered.
   - Every main storefront page explicitly exports `export const dynamic = "force-dynamic"`:
     - `src/app/[lang]/page.tsx:11` (homepage)
     - `src/app/[lang]/produits/page.tsx:16` (catalogue)
     - `src/app/[lang]/produits/[slug]/page.tsx:17` (product detail)
     - `src/app/[lang]/commande/page.tsx:8` (checkout shell)
     - `src/app/sitemap.ts:5`, `src/app/robots.ts:4`, `src/app/llms.txt/route.ts:8`
   - As a result, every request executes full React 19 server rendering + RSC Flight payload construction (`self.__next_f.push(...)`) on the single JS thread.

3. **In-Process Node.js Gzip Compression While Nginx `gzip_proxied` Is Off (Task 8):**
   - `next.config.ts` does not set `compress: false`, so Next.js compresses HTML/RSC/JSON responses inside Node.js (`compress.md:8`).
   - `deploy/nginx.conf:61-75` enables `gzip on;` **without `gzip_proxied`** (defaulting to `off` in Nginx), so Nginx does not compress responses from `proxy_pass http://127.0.0.1:3000`.
   - `deploy/nginx.conf:74-88` also lacks an `upstream` `keepalive` block and `proxy_cache` / static location bypasses, sending every request (including `/_next/static/*`, `/products/*`, `/hero.jpg`) over a fresh TCP connection to `node server.js`.

4. **Locale Redirects Exist for Unlocalized Paths `/` and `/produits` (Task 7):**
   - `src/proxy.ts:17-26` issues a `307 Temporary Redirect` (`/` → `/fr` or `/ar`; `/produits` → `/fr/produits` or `/ar/produits`) whenever the first segment is not `fr` or `ar`.

5. **RSC Client-Boundary Over-Serialization & Uncached Catalogue Queries (Tasks 5 & 8):**
   - Verified in `.next/server/app/fr/confidentialite.rsc` line `24`: `CartDrawer` (`src/app/[lang]/layout.tsx:79`) serializes **3,730 bytes** of dictionary props (`t.cart` + full `t.product`) on every storefront page even though `CartDrawer.tsx` reads only 2 keys from `t.product` (`comboBadge`, `perUnit`).
   - `ProductCard.tsx:82-95` duplicates the 8-key `labels` object across all 12 cards on `/produits`, and `produits/[slug]/page.tsx:276` passes the entire `t.product` object to `ProductBuyBox`.
   - `src/app/[lang]/produits/page.tsx:87-101` runs uncached `db.product.count` + `db.product.findMany` (fetching full `@db.Text` `descriptionFr`/`descriptionAr` columns) on every catalogue request, and `src/lib/db.ts:19-21` runs `ILIKE '%q%'` across 5 `OR` columns when `q` is set.
   - `docker-compose.prod.yml:30` sets no `connection_limit` or `pool_timeout` on `DATABASE_URL` (Prisma 6 defaults to ~9 connections and 10 s timeout on 4 vCPUs).
   - `src/lib/catalogCache.ts:43-84` and `src/lib/settings.ts:37-86` cache `catalogFacets`, `featuredProducts`, and `shopSettings` for 60 s in `globalThis` with in-flight coalescing (though lacking a generation guard on invalidation).

6. **Latent Permission Blocker for Future Next.js Caching (Task 1):**
   - `Dockerfile:37-48` leaves `/app/.next` owned by `root:root` and only `chown`s `/app/storage` before switching to `USER nextjs`. Any future change enabling filesystem ISR (`revalidate`) or `use cache` disk writes will fail with `EACCES` unless `/app/.next/cache` is made writable.

---

### Hypotheses Requiring Live Measurement via `PERF_DIAG=1`

1. **Event-Loop Pinning Breakdown (Task 3 & 4):**  
   *Hypothesis:* During the 200-VU run, main JS thread utilization (`eventLoop.eluPct` and `nodeThreads.mainThreadCpuPct`) approaches `90–100%`, causing `eventLoop.delayMs.p95` to spike into hundreds of milliseconds or seconds while V8/libuv/Prisma worker threads consume the ~20% overflow.
2. **Exact Redirect Inflation in the 200-VU Benchmark (Task 7):**  
   *Hypothesis:* Because the tested routes were reported as `/` and `/produits`, k6 followed `307` redirects (`/` → `/fr` and `/produits` → `/fr/produits`), making ~50% of the `21,372` requests redirects, cutting actual rendered page throughput to `~22 pages/s`, and skewing `P50` downward relative to `P95`. *(Note: the checked-in `stress-test.js` only hits `/api/health` at 5–20 VUs, so `http.redirects` in `[perf-diag]` will immediately prove redirect volume during the 200-VU script.)*
3. **Slowest Route Contributor — `/[lang]/produits` vs `/[lang]` (Task 6):**  
   *Hypothesis:* `GET /[lang]/produits` (uncached `count` + `findMany` + 12× `ProductCard`/`AddToCart`/`QtyStepper` SSR) has materially higher `p50Ms`/`p95Ms` and event-loop cost than `GET /[lang]` (whose 4 featured products are served from `globalThis` memory when warm).
4. **Cause of the `0.41%` Failures & `~15 s` Max Latency (Tasks 5 & 6):**  
   *Hypothesis:* Primarily event-loop/accept-queue stalls hitting k6's timeout or Nginx `proxy_connect_timeout 10s`, potentially compounded by Prisma `P2024` connection-pool waits (`db.poolTimeouts` / `estimatedPoolOrLoopWaitMs`) during cold `catalogFacets` misses or `/produits` bursts.

---

## 2. Supporting Evidence Map

| Area | Evidence in Repository | What Live `[perf-diag]` Adds |
| :--- | :--- | :--- |
| **Single process** | `Dockerfile:60` (`CMD ["node", "server.js"]`), `docker-compose.prod.yml:17-40` | `containerProcesses` + `nodeThreads` (main thread vs worker/Tokio threads) |
| **Event loop** | `119.57%` CPU vs `400%` VPS capacity, `P95/P50 = 6650 / 632.71 = 10.51×` | `eventLoop.eluPct`, `delayMs.{p50,p95,p99,max}` via `node:perf_hooks` |
| **Dynamic SSR & RSC** | `.next/prerender-manifest.json`, `force-dynamic` exports, `.next/server/app/fr/confidentialite.rsc` (3,730 B `CartDrawer` line) | `http.routes` per-route `p50Ms`/`p95Ms`/`maxMs`, `nextCacheHit`/`nextDynamicNoStore`, `rscRequests` |
| **Redirects** | `src/proxy.ts:17-26` | `http.s3xx` and `http.redirects` (`GET / -> /[lang]`, `GET /produits -> /[lang]/produits`) |
| **Compression** | `next.config.ts` (`compress` default `true`), `deploy/nginx.conf:61-75` (no `gzip_proxied`) | `http.gzippedResponses` vs `http.uncompressedResponses` inside Node |
| **DB & Pool Waits** | `docker-compose.prod.yml:30` (no `connection_limit`), `src/lib/db.ts:19-21` (`ILIKE`), `produits/page.tsx:87-101` | `db.maxInFlight`, `db.poolTimeouts`, `db.sql` vs `db.prismaOps`, `estimatedPoolOrLoopWaitMs`, `db.slowSql` (sanitized shapes only) |
| **App Caches** | `src/lib/catalogCache.ts`, `src/lib/settings.ts` | `caches.{catalogFacets,featuredProducts,shopSettings}.{hit,miss,coalesced,invalidate}` |

---

## 3. Top 3 Bottlenecks (Ranked by Measured / Expected Impact)

1. **Rank #1 — Uncached `force-dynamic` SSR + RSC Flight Serialization on a Single Node.js Event Loop**  
   - **Why #1:** Eliminates Next.js Full Route Cache / ISR for `/[lang]`, `/[lang]/produits`, and `/[lang]/produits/[slug]`, forcing React 19 to re-render the full component tree and serialize Flight payloads on 1 JS thread for every single visitor. Directly explains `119.57%` container CPU with `16.14%` DB CPU.  
   - **Confirming `[perf-diag]` signals:** `eventLoop.eluPct > 85%`, `nodeThreads.mainThreadCpuPct ~90–100%`, `http.nextDynamicNoStore` matching ~100% of HTML/RSC responses, and `http.routes` showing high `p95Ms` on `GET /[lang]` and `GET /[lang]/produits` even when `db.sql.p95Ms` is low.
2. **Rank #2 — In-Process Node.js Gzip Compression + Missing Nginx `keepalive` & Static Bypass**  
   - **Why #2:** Because `deploy/nginx.conf` omits `gzip_proxied`, `node server.js` gzips every dynamic ~56–80+ KB HTML/RSC response in-process while also handling TCP accept/teardown per request (`upstream keepalive` absent) and static asset serving.  
   - **Confirming `[perf-diag]` signals:** `http.gzippedResponses` high inside Node, elevated `nodeThreads` worker/libuv CPU alongside main JS thread saturation.
3. **Rank #3 — Unlocalized Route Redirect Double-Hops (`src/proxy.ts`) + Uncached Catalogue DB/Payload Overhead**  
   - **Why #3:** `/` and `/produits` incur an extra `307` round-trip through Node.js (`proxy.ts`) before SSR begins; `/[lang]/produits` performs uncached `count` + full-row `findMany` (with `@db.Text` descriptions) + 12× client-component label serialization, and risks Prisma pool queueing (`connection_limit` unset) or `ILIKE` sequential scans as catalog size grows.  
   - **Confirming `[perf-diag]` signals:** `http.redirects` showing high counts for `GET / -> /[lang]` and `GET /produits -> /[lang]/produits`, `GET /[lang]/produits` topping `http.routes` latency, and `db.maxInFlight` / `estimatedPoolOrLoopWaitMs` / `db.poolTimeouts` rising under concurrent bursts.

*(Note: After running `PERF_DIAG=1` under the 200-VU test, re-rank based on observed `eventLoop.eluPct`, `http.routes`, `http.redirects`, and `db` fields before implementing fixes.)*

---

## 4. Recommended Fixes, Ranked by Priority (Proposed — Not Implemented Yet)

| Priority | Proposed Fix | Target Bottleneck | Prerequisite / Safety Note |
| :--- | :--- | :--- | :--- |
| **P0** | Make `/app/.next/cache` writable by `nextjs:nodejs` in `Dockerfile` | Unblocks safe Next.js ISR/caching | Required before turning on ISR/`use cache` |
| **P0** | Enable `gzip_proxied any;` (+ `upstream` `keepalive 32;` + `proxy_set_header Connection "";`) in `deploy/nginx.conf`, and set `compress: false` in `next.config.ts` | Rank #2 (Node.js CPU & TCP churn) | Apply Nginx `gzip_proxied` **before or simultaneously with** `compress: false` |
| **P0** | Remove `force-dynamic` from `[lang]/page.tsx`, `[lang]/produits/[slug]/page.tsx` (move `?fromCombo` to client/Suspense), `[lang]/commande/page.tsx`, `sitemap.ts`, `robots.ts`, `llms.txt/route.ts`; adopt ISR / Next.js 16 `use cache` + tag invalidation (`revalidateTag(tag, 'max')` / `updateTag`) | Rank #1 (Event-loop SSR saturation) | Fix `Footer.tsx:85` `new Date()` if adopting `cacheComponents`; replace `revalidatePath("/", "layout")` with granular tags; fix invalidation generation race in `catalogCache.ts`/`settings.ts` |
| **P1** | Offload `/_next/static/*`, `/products/*`, `/hero.jpg`, `/fonts/*` and add `proxy_cache` for `/api/uploads/*` in Nginx | Rank #2 (Node I/O offload for real browsers) | Ensure any HTML/RSC micro-cache keys on `$http_rsc` and `$arg__rsc` and bypasses `/admin`, `/api`, `POST`, `Next-Action` |
| **P1** | Trim over-serialized props in `CartDrawer`, `ProductBuyBox`, `ProductCard`; add `prefetch={false}` on `/admin` link; exclude `@db.Text` descriptions from catalogue/search `select`s | Rank #1 & #3 (Flight size & GC pressure) | Pure presentation/serialization reduction; zero business logic impact |
| **P1** | Point k6 canonical storefront tests directly at `/fr`, `/fr/produits`, `/fr/produits/[slug]` (measuring `/` redirect separately) & optionally handle `/` → `/fr` default redirect at Nginx or edge | Rank #3 (Benchmark clarity & extra RTT) | Preserve `Accept-Language: ar` → `/ar` behavior if moved to Nginx |
| **P2** | Set explicit Prisma `connection_limit` & `pool_timeout` in `DATABASE_URL`; add generation-token guard to `catalogCache.ts`/`settings.ts`; collapse `fetchCatalogFacets` counts into 1 query; replace redundant `ProductThickness_productId_idx` | Rank #3 (DB pool stability) | Keep total `Product` index count lean; defer `pg_trgm` GIN until catalog ≥ 2k–5k SKUs |

---

## 5. Temporary Instrumentation: Enable, Measure, Disable & Rollback

### What Was Added (All Inactive Unless `PERF_DIAG=1`)

- `src/lib/perfDiag.ts`: Periodic metrics aggregator using `node:perf_hooks` (`eventLoopUtilization`, `monitorEventLoopDelay`), `process.cpuUsage()`, `process.memoryUsage()`, non-blocking Linux `/proc` process/thread stats, `node:diagnostics_channel` (`http.server.request.start` / `response.finish`), SQL shape sanitizer, and cache counters.
- `src/instrumentation.ts`: Registers `startPerfDiag()` and `onRequestError` **only** when `NEXT_RUNTIME === "nodejs"` and `process.env.PERF_DIAG === "1"`.
- `src/lib/db.ts`: When `PERF_DIAG === "1"`, enables Prisma `query`/`warn`/`error` events and `$extends` operation timing + `P2024` pool-timeout tracking; when unset, executes the exact original `new PrismaClient()`.
- `src/lib/catalogCache.ts` & `src/lib/settings.ts`: Calls `recordCacheEvent(...)` (immediate no-op when `PERF_DIAG !== "1"`).

**Privacy & Safety Guarantees:**
- Zero public diagnostic HTTP routes.
- Logs only structural route keys (e.g., `GET /[lang]/produits?filtered`, `GET /[lang]/produits?q`) and SQL shapes (e.g., `SELECT "Product" [ILIKE]`). Never logs query parameter values, dynamic slugs, IDs, SQL `params`, headers, cookies, passwords, tokens, customer info, or order/payment details.
- Bounded in-memory reservoirs (`MAX_SAMPLES = 2000`, capped route/SQL maps) flushed once per interval (default `10,000 ms`) via `console.info("[perf-diag] ...")`.

### How to Enable on the VPS (Temporary Measurement)

1. Rebuild/deploy the `app` image containing these diagnostic files (while `PERF_DIAG` is NOT set yet, overhead is disabled).
2. Add the temporary environment variables to `.env` on the VPS (read by `docker-compose.prod.yml` via `env_file: - .env`):
   ```env
   PERF_DIAG=1
   PERF_DIAG_INTERVAL_MS=10000
   PERF_DIAG_SLOW_DB_MS=50
   PERF_DIAG_SLOW_ROUTE_MS=500
   ```
3. Recreate only the `app` container (do **not** remove volumes):
   ```bash
   docker compose -f docker-compose.prod.yml up -d app
   ```
4. Stream diagnostic JSON logs in one terminal while running the 200-VU k6 test in another:
   ```bash
   docker logs -f topjoint-app-1 | grep '\[perf-diag\]' | tee perf-diag-200vu.log
   ```
5. Also run these read-only host/container checks during the load test:
   ```bash
   # Task 2 & 4: Verify exact processes and thread CPU inside topjoint-app-1
   docker exec topjoint-app-1 ps -eo pid,ppid,nlwp,pcpu,pmem,comm,args
   docker exec topjoint-app-1 top -b -n 1 -H

   # Task 7 & 8: Inspect redirect status, Cache-Control, Vary, and Content-Encoding headers
   curl -sI https://topjoint.shop/
   curl -sI https://topjoint.shop/fr
   curl -sI https://topjoint.shop/produits
   curl -sI https://topjoint.shop/fr/produits
   ```

### How to Disable Immediately (Zero Code Rebuild)

1. Remove `PERF_DIAG=1` (or set `PERF_DIAG=0`) in `.env` on the VPS.
2. Recreate the `app` container:
   ```bash
   docker compose -f docker-compose.prod.yml up -d app
   ```
   Verify `[perf-diag]` startup banner no longer appears in `docker logs --tail 50 topjoint-app-1`.

### Complete Rollback Procedure (Per File)

Once diagnosis is complete (or if reverting all instrumentation commits/files):

1. Delete the new files:
   ```bash
   rm src/instrumentation.ts src/lib/perfDiag.ts TOPJOINT_PERF_DIAGNOSIS.md
   ```
2. Restore the 3 modified source files to their exact pre-diagnosis state:
   ```bash
   git checkout -- src/lib/db.ts src/lib/catalogCache.ts src/lib/settings.ts
   ```
3. Verify clean working tree and clean build:
   ```bash
   git status --short
   npx tsc --noEmit && npm run build
   ```
