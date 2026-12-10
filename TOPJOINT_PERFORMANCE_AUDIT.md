# TopJoint Performance & Scalability Audit Report

**Target Application:** TopJoint (`topjoint-web` / `https://topjoint.shop`)  
**Audit Scope:** Read-only static code, database schema/migration, Next.js build artifact, Docker/Nginx deployment, and Grafana k6 load-test correlation audit  
**Tech Stack Verified in Repo:** Next.js `^16.4.6` (App Router, `proxy.ts`), React `^19.3.1`, Prisma `^6.19.3`, PostgreSQL (`postgres:18-alpine` / 18.7), `node:24-slim`, Tailwind CSS `3.4.19`, Nginx reverse proxy  
**Audit Posture:** Strictly read-only. No source code, configuration, schema, database, Docker containers, or production state were modified, and no `EXPLAIN ANALYZE` or load queries were executed.

> **Evidence Notation Used Throughout This Report**  
> - **Confirmed Finding:** Directly verified in repository files, Prisma migrations, `.next` build artifacts, Next.js 16.4.6 bundled documentation (`node_modules/next/dist/docs/`), or observed k6/Docker test metrics.  
> - **Hypothesis:** Engineering inference consistent with confirmed code and test metrics that requires runtime profiling, Nginx/PostgreSQL log inspection, or controlled staging load tests to quantify conclusively.

---

## 1. Executive Summary

### SLO Verdict: **FAIL**

| Metric | Target / Reference | Observed (200 VUs, ~8 min) | Status |
| :--- | :--- | :--- | :--- |
| **P95 Latency** | `< 1,500 ms` | **6,650 ms** (4.43× target) | **FAIL** |
| **Median Latency (P50)** | — | **632.71 ms** | Degraded under load |
| **Mean Latency** | — | **1,610 ms** | Skewed by queuing tail |
| **P90 / Max Latency** | — | **4,550 ms / 15,000 ms** | Severe tail saturation |
| **Throughput** | — | **44.38 req/s** (21,372 reqs) | Single-core ceiling reached |
| **Failed HTTP Requests** | `< 1%` | **0.41%** (~88 requests) | Borderline / tail errors |
| **Checks Failed** | — | **0.82%** (99.17% succeeded) | Timeout / non-200 breach |
| **Next.js Container (`topjoint-app-1`)** | 400% VPS CPU budget | **119.57% CPU / 244.2 MiB RAM** | **Bottleneck (1 JS event loop saturated)** |
| **PostgreSQL Container (`topjoint-db-1`)** | 400% VPS CPU budget | **16.14% CPU / 49.86 MiB RAM** | **Healthy / Not saturated** |
| **Host VPS Memory** | 7.8 GB total | **6.8 GB available, 0 swap used** | **Ample headroom** |

### Core Diagnosis

1. **Confirmed Bottleneck — Single-Process Node.js SSR & Serialization Saturation (`topjoint-app-1`):**  
   The application runs as a single Node.js process (`CMD ["node", "server.js"]` in `Dockerfile:60`) on a 4-vCPU VPS. Because every high-traffic storefront page (`src/app/[lang]/page.tsx:11`, `src/app/[lang]/produits/page.tsx:16`, `src/app/[lang]/produits/[slug]/page.tsx:17`) exports `export const dynamic = "force-dynamic"`, Next.js cannot serve cached HTML or RSC payloads. Every single request enters the single JavaScript event loop for React 19 SSR, RSC Flight payload serialization, and **in-process Node.js gzip compression** (`compress` defaults to `true` because `next.config.ts` omits `compress: false`, while `deploy/nginx.conf:61-72` omits `gzip_proxied`, leaving Nginx compression inactive for proxied traffic). At `119.57%` single-core-relative CPU (essentially 100% of the Node.js main JS thread plus ~20% libuv/V8 GC/Prisma Rust engine background threads), the M/G/1 request queue builds rapidly—producing the classic `P95/P50 = 10.51×` tail blow-up while 3 of the 4 VPS CPU cores and 6.8 GB of RAM sit largely idle.
2. **Confirmed Secondary Amplifier — Locale Redirect Double-Hops (`src/proxy.ts`):**  
   Requests to `/` and `/produits` hit `src/proxy.ts:17-25` and trigger a `307 Temporary Redirect` to `/fr` or `/fr/produits` (or `/ar/...`). If the k6 test targeted `/` and `/produits` directly, roughly half of the 21,372 HTTP requests were 307 redirects—meaning true full-page SSR throughput was ~22 pages/s and true page-load P95 was even worse than the blended HTTP request P95.
3. **Database Is Not Today's Bottleneck, But Latent Scaling Cliffs Exist:**  
   At `16.14%` CPU and `49.86 MiB` RAM, PostgreSQL 18.7 easily absorbed the current dataset (warm `globalThis` caches in `src/lib/catalogCache.ts` and `src/lib/settings.ts` reduced `/` to 0 DB queries after warmup). However, static inspection identified critical scaling cliffs as catalog size and concurrency grow: `ILIKE '%q%'` multi-column `OR` searches (`src/lib/db.ts:19-21`), un-tuned default Prisma pool size (`9` connections vs. a 20-query admin dashboard burst), `OFFSET` pagination, `LoginLimit` write amplification on checkout/quotes, and **a confirmed cache-invalidation race condition** in `catalogCache.ts` and `settings.ts`.
4. **Latent Deployment Blocker Before Turning On Next.js Caching:**  
   `Dockerfile:37-48` leaves `/app/.next` owned by `root:root` while running as `USER nextjs` (UID 1001). Enabling Next.js ISR, `use cache` disk persistence, or `next/image` optimization without `chown`-ing `/app/.next/cache` (or mounting a writable cache directory) will fail with `EACCES` at runtime.

### Top Prioritized Findings Summary

| Priority | Finding | Classification | Location | Primary Impact |
| :--- | :--- | :--- | :--- | :--- |
| **P0** | All storefront pages (`/[lang]`, `/produits`, `/produits/[slug]`, `/commande`), `/sitemap.xml`, `/robots.txt`, `/llms.txt` forced dynamic | **Confirmed** | `src/app/[lang]/page.tsx:11`, `produits/page.tsx:16`, `produits/[slug]/page.tsx:17`, `commande/page.tsx:8`, `sitemap.ts:5`, `robots.ts:4`, `llms.txt/route.ts:8` | Prevents static/ISR reuse; forces full React 19 SSR + Flight serialization on every request |
| **P0** | Node.js performs in-process gzip while Nginx `gzip_proxied` is disabled (`off` by default) | **Confirmed** | `next.config.ts`, `deploy/nginx.conf:61-75` | Burns scarce Node.js event-loop CPU compressing HTML/RSC/JSON on every response |
| **P0** | `/app/.next` owned by `root:root` under non-root `USER nextjs` | **Confirmed** | `Dockerfile:37-48` | Blocks writable Next.js filesystem ISR/image cache until fixed |
| **P1** | No Nginx `upstream` `keepalive` or static asset offloading (`/products/*`, `/hero.jpg`, `/_next/static/*`) | **Confirmed** | `deploy/nginx.conf:74-88`, `next.config.ts:74-77` | TCP socket churn per request; Node.js serves public images with weak cache headers |
| **P1** | Cache invalidation race condition in `catalogCache.ts` and `settings.ts` | **Confirmed** | `src/lib/catalogCache.ts:43-84`, `src/lib/settings.ts:37-86` | Clearing `__*InFlight` without a generation token allows stale pre-mutation DB reads to re-poison cache for 60 s |
| **P1** | `CartDrawer` & `ProductBuyBox` / `ProductCard` serialize large i18n dictionaries (`3,730 B` per page for `CartDrawer` alone) & dual-language strings | **Confirmed** | `src/app/[lang]/layout.tsx:79`, `.next/server/app/fr/confidentialite.rsc`, `ProductCard.tsx:82-95`, `[slug]/page.tsx:276` | Inflates RSC Flight JSON and React serialization CPU across every route |
| **P1** | `proxy.ts` locale redirect (`/` → `/fr`, `/produits` → `/fr/produits`) adds an extra Node.js round-trip | **Confirmed** | `src/proxy.ts:17-26` | Doubles HTTP hops for unlocalized landing URLs; skews k6 stats (Hypothesis) |
| **P1** | Over-fetching `@db.Text` descriptions + `ILIKE '%...%'` sequential scans + default Prisma pool (9 conns) vs. 20-query admin bursts | **Confirmed** | `produits/page.tsx:89-99`, `src/lib/db.ts:19-21`, `docker-compose.prod.yml:30`, `admin/(panel)/page.tsx:85-153` | Scales poorly at ≥5,000 products; admin dashboard bursts can cause `P2024` pool timeouts |
| **P2** | Guest checkout lacks idempotency key, silently drops unavailable items, and uses DB `LoginLimit` (2 queries/order + CGNAT risk) | **Confirmed** | `src/app/[lang]/actions.ts:82-183`, `src/lib/rateLimit.ts:65-73` | Risk of duplicate COD orders on slow retries, silent cart-line loss, and false 429s behind mobile CGNAT |
| **P2** | Unauthenticated quote upload runs `sharp` on up to 10 MB / 40 MP images + unbounded `LoginLimit` table growth | **Confirmed** | `src/lib/storage.ts:92-109,144-171`, `src/lib/rateLimit.ts:76-83` | CPU/RAM exhaustion vector via multipart quote spam; slow table bloat without manual cleanup |

---

## 2. Current Architecture

### Deployment & Request Topology (Verified)

```text
Internet / Grafana k6 (200 VUs)
        │ HTTPS (HTTP/2, TLS 1.2/1.3)
        ▼
Host Nginx (deploy/nginx.conf)
  - Gzip ON, gzip_proxied MISSING (defaults to OFF)
  - No proxy_cache, no static location bypass, no upstream keepalive
  - Overwrites X-Forwarded-For with $remote_addr
        │ HTTP/1.1 -> 127.0.0.1:3000 (new TCP socket per request)
        ▼
Docker Container: topjoint-app-1 (Dockerfile, docker-compose.prod.yml)
  - Base: node:24-slim, USER nextjs (UID 1001), single process: node server.js
  - Next.js 16.4.6 (output: "standalone") + React 19.3.1
  - In-process Node.js gzip (default compress: true)
  - src/proxy.ts runs on all non-dot/non-api/non-_next routes
  - Global in-memory caches (globalThis): catalogFacets, featuredProducts, shopSettings (60 s TTL)
  - /app/.next owned by root:root; /app/storage mounted volume (nextjs:nodejs)
        │ Prisma Client 6.19.3 (default pool: ~9 conns on 4 vCPUs, 10s pool_timeout)
        ▼
Docker Container: topjoint-db-1 (postgres:18-alpine / PostgreSQL 18.7)
  - Volume: pgdata:/var/lib/postgresql
  - Default PostgreSQL config (no custom postgresql.conf or shared_buffers tuning)
```

### Application Surface & Build Output Analysis

Inspection of `.next/prerender-manifest.json` and `.next/server/app-paths-manifest.json` confirms the exact runtime rendering behavior of the production build present in the workspace:

| Route / Endpoint | Type | Rendering Mode (Verified) | Why |
| :--- | :--- | :--- | :--- |
| `/` and `/produits` (no locale) | `proxy.ts` redirect | **Dynamic (`307` redirect)** | `src/proxy.ts:17-26` inspects `Accept-Language` and redirects to `/fr` or `/ar` |
| `/[lang]` (`src/app/[lang]/page.tsx`) | App Page | **Dynamic (`force-dynamic`)** | Line 11: `export const dynamic = "force-dynamic"` |
| `/[lang]/produits` (`produits/page.tsx`) | App Page | **Dynamic (`force-dynamic`)** | Line 16: `export const dynamic = "force-dynamic"` + `searchParams` |
| `/[lang]/produits/[slug]` | App Page | **Dynamic (`force-dynamic`)** | Line 17: `export const dynamic = "force-dynamic"` + `searchParams` (`fromCombo`) |
| `/[lang]/commande` | App Page | **Dynamic (`force-dynamic`)** | Line 8: `export const dynamic = "force-dynamic"` |
| `/[lang]/confidentialite` | App Page | **Static (SSG)** | Only storefront route in `prerender-manifest.json` (`/fr` 56,482 B HTML / 31,241 B RSC; `/ar` 59,591 B HTML) |
| `/admin/login` | App Page | **Static (SSG)** | In `prerender-manifest.json` (10,520 B HTML) |
| `/admin/(panel)/*` | App Pages | **Dynamic (`force-dynamic`)** | `src/app/admin/(panel)/layout.tsx:10` + `cookies()` auth |
| `/api/search` | Route Handler | **Dynamic (Node)** | Query-string search; sets `Cache-Control: public, max-age=30, stale-while-revalidate=60` |
| `/api/uploads/[name]` | Route Handler | **Dynamic (Stream)** | Streams `storage/public/*` with `ETag`, `304`, and `max-age=31536000, immutable` |
| `/api/health` | Route Handler | **Dynamic (`force-dynamic`)** | Executes `SELECT 1` + `mkdir`/`access` on `storage/` |
| `/sitemap.xml`, `/robots.txt`, `/llms.txt` | Metadata / Route | **Dynamic (`force-dynamic`)** | All three explicitly export `export const dynamic = "force-dynamic"` |

**Observation on Documentation Drift:** `DOCUMENTATION.md:167,205` states PostgreSQL has 6 tables (`4` or `6` migrations), whereas `prisma/schema.prisma` and `prisma/migrations/` actually contain **11 models** (`QuoteRequest`, `Product`, `ProductThickness`, `Order`, `OrderItem`, `OrderEvent`, `Setting`, `StaffUser`, `RevokedToken`, `LoginLimit`, `AuditLog`), **2 enums** (`QuoteStatus`, `OrderStatus`), and **11 migrations** (including `20261116130000_auth_hardening`, `20261116140000_audit_and_secret_storage`, and `20261116150000_scalability_indexes`).

---

## 3. Load Test Analysis

### Observed k6 & Resource Telemetry

- **Load Profile:** 200 virtual users over ~8 minutes (`21,372 / 44.38 ≈ 481.6 s`), main routes `/` and `/produits`. *(Note: The checked-in `stress-test.js:5-26` only ramps 5 → 10 → 20 VUs against `/api/health`; the exact 200-VU script executed against `/` and `/produits` is not committed in the repository.)*
- **Throughput:** `44.38 req/s` (`21,372` requests total).
- **Latency Distribution:**
  - Median (`P50`): `632.71 ms`
  - Average (`Mean`): `1,610 ms` (**2.54× P50**)
  - `P90`: `4,550 ms` (**7.19× P50**)
  - `P95`: `6,650 ms` (**10.51× P50** — **4.43× above the 1,500 ms threshold**)
  - Max: `15,000 ms`
- **Reliability:** `0.41%` HTTP request failures (~88 failed requests), `99.17%` checks succeeded, `0.82%` checks failed.
- **Container & Host Telemetry:**
  - `topjoint-app-1`: `119.57%` CPU (single-core relative, i.e., ~29.9% of total 4-core VPS capacity), `244.2 MiB` RAM.
  - `topjoint-db-1`: `16.14%` CPU (~4.0% of total 4-core capacity), `49.86 MiB` RAM.
  - Host VPS: 4 CPU cores, 7.8 GB RAM (`6.8 GB` available after testing), 2 GB swap (unused).

### Quantitative & Queueing Interpretation

1. **Single-Core Event-Loop Saturation (Confirmed Mechanism + Quantitative Correlation):**  
   In a 4-core Docker host, `docker stats` reports CPU normalized to 1 core (`400%` max). Node.js executes JavaScript on a single event-loop thread, while background C++/Rust threads (`libuv` I/O, V8 GC/TurboFan, `zlib` gzip, and Prisma's Rust query engine) run on worker threads. Reaching **119.57% CPU** means the main JS event loop was pinned near 100% of one core while helper threads consumed another ~20%.  
   Under M/G/1 queueing ($W_q \propto \frac{\rho}{1 - \rho}$), once utilization $\rho \to 0.95\text{--}1.0$, latency does not rise linearly—it explodes super-linearly. The observed **P95/P50 ratio of 10.51×** (`6,650 ms` vs. `632.71 ms`) and **Mean/P50 ratio of 2.54×** (`1,610 ms` vs. `632.71 ms`) are the classic signature of event-loop queue buildup rather than a slow external dependency or database lock.

2. **Little's Law & Think Time Check:**  
   By Little's Law ($L = \lambda W$), with $L = 200$ VUs and $\lambda = 44.38\text{ req/s}$, average cycle time per request was $W = \frac{200}{44.38} \approx 4.51\text{ s}$. Subtracting mean server response time (`1.61 s`) leaves `~2.90 s` per HTTP request—consistent with a `sleep()` between iterations or multi-hop requests.

3. **Critical Methodology Caveat — Redirect Hop Distortion (Confirmed Code Behavior, Hypothesis on k6 Metrics):**  
   The prompt specifies the tested routes were `/` and `/produits`. Neither URL has a locale prefix. In `src/proxy.ts:17-25`, every request to `/` or `/produits` returns a **`307 Temporary Redirect`** to `/fr` or `/fr/produits` (unless `Accept-Language: ar...` is sent, in which case `/ar`).  
   - **If k6 requested `/` and `/produits` directly with default redirect-following (`redirects > 0`):** k6 counted each `307` and its subsequent `200` SSR response as **two separate HTTP requests** inside `http_req_duration`.
   - **Consequences:**
     1. Actual full-page throughput was closer to **~22 pages/s** (`44.38 / 2`), not 44.38 pages/s.
     2. Fast `307` hops artificially pulled down `P50` (`632.71 ms`) and `Mean` (`1,610 ms`), whereas `P90` (`4,550 ms`) and `P95` (`6,650 ms`) predominantly reflect the saturated SSR `200` responses—meaning the true `P95` of `/fr` and `/fr/produits` page loads may be closer to **7–9 seconds** (plus the extra redirect RTT for real users!).
   - **Action to verify:** Check the k6 script URLs and `k6` `http_req_waiting` broken down by status code (`307` vs `200`).

4. **Analysis of `Max = 15,000 ms`, `0.41%` Failed Requests, and `0.82%` Failed Checks (Hypotheses):**  
   - **Why `Max = 15,000 ms` exactly:** Default k6 `http.get()` timeout is 60 s unless overridden, so an exact `15,000 ms` max strongly points to an explicit `{ timeout: '15s' }` option in the k6 script (or an external client/network cutoff). Those ~88 timed-out requests (`0.41%`) trigger failed HTTP status checks (`0.82%` checks failed, e.g., 2 checks per failing request or 1 check per multi-request iteration).
   - **Why `topjoint-app-1` was able to stall requests for 10–15 s:**
     - **Hypothesis A (Event-loop queueing + TCP accept backlog):** With `server.js` saturated at `119.57%` CPU, requests queued in Node's HTTP server/OS socket queue or timed out at Nginx (`proxy_connect_timeout 10s` in `deploy/nginx.conf:85`) or k6's 15 s timeout.
     - **Hypothesis B (Prisma pool contention on `/produits` bursts):** On `/produits`, each request runs `Promise.all` with `count` + `findMany` + up to 3 batched relation queries (+6 queries whenever the 60 s `catalogFacets` cache expires), while Prisma's default pool on a 4-vCPU container is ~9 connections with a 10 s `pool_timeout`. If 10+ `/produits` requests hit simultaneously during a cache miss or GC pause, queued queries can throw `P2024` (HTTP 500) after 10 s.
   - **Verification without touching production:** Inspect Nginx error logs (`/var/log/nginx/error.log` for `upstream timed out` / `connect() failed`) and `docker logs topjoint-app-1` for `P2024` or unhandled rejections during the test timestamp.

5. **Why `0.41%` Failures Could Have Been Worse (and Will Be with Real Browsers):**  
   Grafana k6 by default fetches HTML only—not CSS chunks (`47.8 KB` + `16.5 KB`), JS chunks (`227.9 KB` + `134.5 KB` + ...), Google Fonts/Material Symbols (`8.8 KB`), or product JPEGs (`121–170 KB` each). Real browsers loading `/fr/produits` request the HTML **plus** ~12 product images and static assets, all currently routed through the same single Node.js container because `deploy/nginx.conf` has no static file or cache bypass.

---

## 4. Next.js Performance Findings

### 4.1 Dynamic Rendering vs. Static Generation (`force-dynamic` Audit)

Every explicit `export const dynamic = "force-dynamic"` in the codebase was audited:

| File & Line | Current Mode | Actually Needs Per-Request Rendering? | Findings & Next.js 16 Assessment |
| :--- | :--- | :--- | :--- |
| `src/app/[lang]/page.tsx:11` | `force-dynamic` | **No** | Confirmed unnecessary. Homepage reads only `getCachedFeaturedProducts()` (`60s` TTL) + static dictionary `getDictionary(lang)` + layout `getShopSettings()` (`60s` TTL). No `cookies()`, `headers()`, or user state. Ideal for ISR (`revalidate = 300` or `'use cache'`) + tag revalidation (`products` / `settings`). |
| `src/app/[lang]/produits/[slug]/page.tsx:17` | `force-dynamic` | **Mostly No** | Reads `searchParams` (`fromCombo`, line 84–85) only to show the "Retour au combo" banner (lines 218–241). Because `searchParams` is awaited at top level, Next.js cannot cache the page. Moving `fromCombo` lookup to a small Client Component (`useSearchParams`) or `<Suspense>` slot + removing `force-dynamic` allows ISR/static caching per product slug (`generateStaticParams` + `revalidate` or `'use cache'`). |
| `src/app/[lang]/produits/page.tsx:16` | `force-dynamic` | **Partial (Filtered Views Yes, Data Cacheable)** | Must read `searchParams` (`q`, `cat`, `app`, `kind`, `cc`, `stock`, `sort`, `page`), so arbitrary query combinations are dynamic SSR. However, default `/produits` (no query params) and popular category/page combinations could be cached via `'use cache'` / `unstable_cache` (or Nginx micro-cache), and the static shell (breadcrumbs, header, sidebar structure) can prerender under Next.js 16 `cacheComponents`. |
| `src/app/[lang]/commande/page.tsx:8` | `force-dynamic` | **No** | Confirmed unnecessary despite comment at line 7. Renders zero user-specific SSR data; it only passes `{ deliveryFeeMillimes, freeDeliveryFromMillimes }` from `getShopSettings()` into `<CheckoutView>` (`"use client"`). Real pricing/delivery enforcement happens inside `placeOrder` Server Action (`src/app/[lang]/actions.ts:161`). Can be ISR-cached and revalidated via `saveSettings`. |
| `src/app/sitemap.ts:5` | `force-dynamic` | **No** | Queries **every active product** (`db.product.findMany` with no `take` limit, lines 9–15) on every crawler hit. Should use `revalidate = 3600` (or `unstable_cache` + tag `'products'`). |
| `src/app/robots.ts:4` | `force-dynamic` | **No** | Pure static config reading `getSiteUrl()` env var. Forcing dynamic execution wastes SSR invocations on bot traffic. |
| `src/app/llms.txt/route.ts:8` | `force-dynamic` | **No** | Contradicts its own line 81 header `Cache-Control: public, max-age=3600, stale-while-revalidate=86400`: `force-dynamic` disables Next.js Full Route Cache, forcing a 50-product DB query + variant resolution whenever an uncached request arrives (and Nginx has no `proxy_cache` to honor `Cache-Control`). |
| `src/app/admin/(panel)/layout.tsx:10` | `force-dynamic` | **Yes (Legitimate)** | Auth-gated admin layout reading cookies/DB badges (`requireAdmin()`). |
| `src/app/api/health/route.ts:7` | `force-dynamic` | **Yes (Legitimate)** | Live DB (`SELECT 1`) + storage writability probe (`Cache-Control: no-store`). |

> **Next.js 16 Build/Prerender Caveat (`Footer.tsx:85`):**  
> `src/components/site/Footer.tsx:85` calls `new Date().getFullYear()` directly inside a Server Component. Under the current model (`force-dynamic` everywhere else, static only on `/confidentialite`), `/confidentialite` baked `2026` at build time. If the application enables Next.js 16 `cacheComponents: true` (per `node_modules/next/dist/docs/01-app/01-getting-started/08-caching.md:329-390`), calling `new Date()` in a non-cached layout component throws a `blocking-prerender-current-time` build error unless wrapped in `'use cache'` or pushed into a tiny Client Component / `<Suspense>` + `connection()`.

### 4.2 RSC Serialization & Layout Payload Overhead

1. **Confirmed `CartDrawer` Dictionary Over-Serialization (`src/app/[lang]/layout.tsx:79`):**  
   `LocaleLayout` passes the entire `t.cart` and `t.product` dictionary objects into `<CartDrawer lang={lang} t={t.cart} productT={t.product} />` (`"use client"`).  
   - **Verified in `.next/server/app/fr/confidentialite.rsc`:** Flight line `24` serializes **`3,730 bytes`** of JSON props for `CartDrawer` on **every single storefront page** (homepage, catalogue, product details, checkout, privacy), even though the drawer is closed!
   - **Code inspection (`src/components/cart/CartDrawer.tsx:15-141`):** Out of 61 keys in `t.product` (`src/i18n/fr.ts:247-313`), `CartDrawer` uses **only 2 keys** (`productT.comboBadge` at line 70 and `productT.perUnit` at line 91). Out of `t.cart`, it leaves out checkout-only keys (`checkoutTitle`, `summary`, `editCart`, `name`, `phone`, `address`, `consentLabel`, `consentLink`, `place`, `placing`, `success`, `errors`, `delivery`, `freeDelivery`, `discountApplied`, `freeDeliveryFrom`).
   - That means ~2.5–3 KB of redundant JSON is serialized by React Flight (`JSON.stringify`-equivalent + escaping), embedded inline in SSR HTML `<script>self.__next_f.push(...)</script>`, compressed, and parsed on the client on every request.

2. **Confirmed `ProductCard` → `AddToCart` Repeated Serialization (`src/components/site/ProductCard.tsx:82-95`):**  
   - On `/[lang]/produits`, 12 `ProductCard` instances render per page; on `/[lang]`, 4 render.
   - Each card calls `toCartProduct(product)` (`src/lib/cartProduct.ts:7-22`), serializing **both** `nameFr` and `nameAr`, `slug`, `category`, `application`, `cc`, etc., plus **duplicating the 8-key `labels` object 12 times** in the RSC payload (`labels={{ add: t.add, thickness: ..., chooseThickness: ..., ... }}`). While `nameFr`+`nameAr` are used if the user switches language mid-session with items in `localStorage`, the 8 static `labels` strings are identical across all 12 cards on a page and could be passed once or read from a tiny locale lookup.

3. **Confirmed `ProductBuyBox` Dictionary Over-Serialization (`src/app/[lang]/produits/[slug]/page.tsx:276`):**  
   `<ProductBuyBox lang={lang} product={toCartProduct({ ...product, variants })} t={t.product} />` serializes **all 61 keys** of `t.product` into the client boundary (`src/components/cart/ProductBuyBox.tsx`), even though `ProductBuyBox` does not use `specs`, `description`, `perks`, `related`, `seeAll`, `customTitle`, `customText`, `customCta`, `dimensions`, `compatibility`, `material`, `application`, `category`, etc.

4. **Confirmed Root Layout Font Preloading & Unconditional Client Providers (`src/app/[lang]/layout.tsx:15-18,75-81`):**  
   - `LocaleLayout` instantiates `Geist`, `Hanken_Grotesk`, `Cairo`, and `IBM_Plex_Sans_Arabic` with default `preload: true` on both `/fr` and `/ar` (unlike `src/app/admin/layout.tsx:8-9`, which sets `preload: false` on the Arabic fonts). As a result, French visitors preload Arabic font files and Arabic visitors preload Latin display fonts unnecessarily.
   - `Header.tsx:74-81` renders `<Link href="/admin" ...>` without `prefetch={false}`. When Next.js `<Link>` enters the viewport, the client router issues background prefetch requests to `/admin`, which pass through `src/proxy.ts:8-15` and redirect to `/admin/login` on unauthenticated storefront visitors.
   - `Footer.tsx:23-31` and `Header.tsx:108-112` render `<Link href={.../produits?cat=...}>` with default prefetching enabled (7+ category/nav links in header + 5 in footer = ~12 prefetchable links per page on real browsers). Under Next.js App Router, default viewport prefetching against `force-dynamic` routes still hits the server for the static/loading boundary (or triggers RSC requests on hover/navigation).

5. **Confirmed Data Consistency Issue on Product Detail Cross-Sells (`src/app/[lang]/produits/[slug]/page.tsx:92-119`):**  
   The `related` and `componentCombos` queries include `variantsOrder`, but **omit `comboCulasse`/`comboChemise` selects and never call `resolveProductVariants()`**, unlike `CatalogPage` (`produits/page.tsx:94-104`) and `getCachedFeaturedProducts()` (`catalogCache.ts:24-30`). If a combo listed in `related` or `componentCombos` relies on derived component variants, `ProductCard` displays only `product.priceMillimes` and omits the derived variants.

### 4.3 Duplicate Data Fetching & Proxy Overhead

1. **Confirmed Duplicate Auth Verification in Admin (`src/lib/auth.ts:133-150`, `src/app/admin/(panel)/layout.tsx:13`):**  
   `getVerifiedAdminSession()` is **not** wrapped with `React.cache()`. Every admin page under `(panel)` calls `requireAdmin()` inside `PanelLayout` AND calls `requireOwner()` or `requireAdmin()` inside the page component itself. That executes `verifySessionToken()`, `db.revokedToken.findUnique()`, and (for staff) `db.staffUser.findUnique()` **twice per admin request**. (Note: `src/app/[lang]/produits/[slug]/page.tsx:40` *does* properly use `React.cache()` to deduplicate `load(slug)` between `generateMetadata` and `ProductPage`.)
2. **Confirmed Duplicate `getShopSettings()` Lookups:**  
   During a checkout POST (`placeOrder`) or `/[lang]/commande` GET, `LocaleLayout` (`layout.tsx:70`), `CheckoutPage` (`commande/page.tsx:21`), and `placeOrder` (`actions.ts:161`) all call `getShopSettings()`. Because `settings.ts` caches in `globalThis` for 60 s, cache hits are free in-memory shallow copies (`{ ...cached.value }`), though on a cold cache miss within the same render pass `LocaleLayout` and `CheckoutPage` share `__shopSettingsInFlight` correctly.
3. **Confirmed `src/proxy.ts` Execution Path:**  
   `proxy.ts` runs on every non-API, non-`_next`, non-dot route. The JWT verification (`verifySessionToken`) only runs on `/admin/*` (excluding `/admin/login`), so storefront requests incur only a fast regex/split check—**except** for unlocalized paths like `/` and `/produits`, where `proxy.ts:20-25` emits a `307` redirect, doubling HTTP requests before SSR begins.

### 4.4 Server Actions & Revalidation Overhead (`src/app/admin/actions.ts`)

- **Confirmed Over-Broad Cache Invalidation:** `revalidatePath("/", "layout")` is called at **8 places** (`actions.ts:195, 256, 276, 448, 460, 473, 494, 556`) on every product edit, stock tweak, order status change, or setting save. While routes are `force-dynamic`, `revalidatePath("/", "layout")` has minimal visible effect on storefront SSR—**however, the moment ISR or `use cache` is enabled, calling `revalidatePath("/", "layout")` on every `changeOrder` / `updateStock` will wipe the entire site's Next.js Full Route Cache (both `/fr` and `/ar`, all product slugs, etc.), causing severe cache stampedes.** It must be replaced with granular tags (`updateTag` / `revalidateTag(tag, 'max')`) or targeted `revalidatePath` calls only for affected paths.
- **Confirmed Sequential Transaction Loop (`bulkSetOrderStatus`, `actions.ts:245-258`):** Loops `for (const id of batch) await changeOrder(...)` sequentially for up to 200 orders (up to 200 separate DB transactions × ~5 queries each = up to 1,000 serial DB round-trips in one Server Action).

### 4.5 Client-Side JavaScript & Component Weight

Verified production chunks in `.next/static/chunks/`:
- Largest JS chunks: `227.9 KB` (`10dmy87c5rcto.js`), `134.5 KB` (`2vn820lt_jxd0.js`), `110 KB` (`0cz1d0mv5g_q7.js` — `noModule` polyfill), `31.6 KB`, `31.2 KB`, `27.9 KB`, `20.8 KB`, `15.4 KB`, `13.7 KB`, `12.3 KB`, `10.9 KB` (Turbopack runtime). CSS chunks: `47.8 KB` + `16.5 KB`.
- **Positive Architecture Observation:** The codebase has **zero** bloated UI libraries (`lodash`, `moment`, `framer-motion`, `lucide-react`, icon SVGs, etc.); `package.json` runtime dependencies are minimal (`next`, `react`, `react-dom`, `@prisma/client`, `jose`, `server-only`, `sharp`). `CartProvider` cleanly wraps `{children}` (`layout.tsx:75-80`) without marking `Header`, `Footer`, or page children as `"use client"`.
- **Client Component Bottlenecks:**
  1. `AddToCart` + `QtyStepper` (`src/components/cart/AddToCart.tsx`, `QtyStepper.tsx`) are hydrated 12 times on `/[lang]/produits` (`useState` ×3 per card = 36 hooks + effects).
  2. `CartDrawer` (`layout.tsx:79`) mounts and hydrates on every page load even when empty/closed; `CheckoutView` (`commande/page.tsx:25`) includes `CartProvider` + `MetaPixel` tracking logic (`useEffect` timers).
  3. `MetaViewContent.tsx:10-12` and `CheckoutView.tsx:55-63` schedule `1500 ms` `setTimeout` fallbacks if `window.fbq` isn't loaded yet, and `MetaPixel.tsx:35-42` sends `/api/meta/event` POSTs on every view/add-to-cart/checkout when CAPI is active.
  4. `produits/page.tsx:299` renders `Array.from({ length: pages })` pagination buttons with no ellipsis/windowing—if the catalog reaches 10,000 products (~834 pages), the server renders and serializes 834 `<Link>` elements per catalogue page load!

### 4.6 Image Handling Audit

- **Confirmed Absence of `next/image`:** All 12 `<img>` locations across the codebase use raw HTML `<img>` tags (`src/app/[lang]/page.tsx:134,175`, `produits/[slug]/page.tsx:247,292`, `ProductCard.tsx:33`, `Logo.tsx:6`, `SearchBox.tsx:132`, `CartDrawer.tsx:63`, `CheckoutView.tsx:154`, plus 3 admin pages).
- **Trade-off Analysis (Crucial Nuance):**
  - *Why raw `<img>` avoided worse CPU failure here:* Built-in Next.js `/_next/image` runs `sharp` on the same Node.js container (`topjoint-app-1`) on cache misses (and `sharp` is already noted in Next.js 16 `self-hosting.md:25` for glibc memory-allocator overhead). Enabling uncached `next/image` without resizing/caching could spike RAM and CPU under load.
  - *Current real-browser bottlenecks with raw `<img>`:*
    1. **Unoptimized sizes & formats:** `public/products/p01.jpg`–`p41.jpg` are `121.1 KB` to `170.2 KB` JPEGs (~`5.6 MB` total; `p40.jpg` is `47.4 KB`, `hero.jpg` is `29.5 KB`). Serving 12 JPEGs per catalogue page transfers ~`1.7 MB` of un-WebP/AVIF imagery on initial browser loads.
    2. **No long-lived Cache-Control on `/products/*` or `/hero.jpg`:** `next.config.ts:74-77` sets `Cache-Control: public, max-age=31536000, immutable` **only** on `/fonts/:path*`. Files in `public/products/*` and `public/hero.jpg` are served by Node.js with default Next.js `public/` caching (requiring ETag revalidation) rather than directly by Nginx!
    3. **Oversized uploads served through Node.js (`/api/uploads/[name]`):** `src/lib/storage.ts:86,96-102` resizes uploaded product photos only up to **1600×1600 px** (`PUBLIC_MAX_DIMENSION = 1600`). When `SearchBox` (`44×44 px`), `CartDrawer` (`64×64 px`), or `ProductCard` renders an uploaded photo, Node.js streams the full 1600×1600 asset via `createReadStream` (`src/app/api/uploads/[name]/route.ts`).
    4. **`sharp` DoS vector on `submitQuote` (`src/lib/storage.ts:92-109`):** `sanitizeRasterImage()` runs `sharp(buf, { limitInputPixels: 40_000_000 }).rotate()` + `.png()` / `.webp()` / `.jpeg({ mozjpeg: true })` for unauthenticated quote attachments (up to 10 MB per upload, 5 uploads per 15 min per IP). Distributed attackers can pin Node.js/libvips worker threads and spike RAM.

### 4.7 In-Process Compression Overhead

- **Confirmed (`next.config.ts` vs `deploy/nginx.conf`):** `next.config.ts` does not set `compress: false`. Per `node_modules/next/dist/docs/01-app/03-api-reference/05-config/01-next-config-js/compress.md:8`, Next.js gzips all rendered HTML, RSC payloads, and JSON inside the Node.js process unless `compress: false` is set. Meanwhile, `deploy/nginx.conf:61-72` enables `gzip on;` **without `gzip_proxied`**, which in Nginx defaults to `gzip_proxied off`—meaning Nginx refuses to compress responses coming from `proxy_pass http://127.0.0.1:3000`. Thus, Node.js is bearing 100% of gzip CPU compression cost inside the saturated `topjoint-app-1` container!

---

## 5. PostgreSQL and Prisma Findings

### 5.1 Schema & Existing Index Inventory (Verified)

The schema (`prisma/schema.prisma`) defines **11 tables** and **31 explicit non-PK indexes** across 11 migrations (including `20261116150000_scalability_indexes`):

- **`Product` (12 non-PK indexes):** `@unique` on `ref`, `slug`; `@@index` on `(category, active)`, `(application, active)`, `(kind, active)`, `(comboCulasseId)`, `(comboChemiseId)`, `(active, featured)`, `(active, createdAt)`, `(active, priceMillimes)`, `(active, stock)`, `(cc)`.
- **`ProductThickness` (2 non-PK indexes):** `@@unique([productId, mm])`, `@@index([productId])`.
- **`Order` (5 non-PK indexes):** `(status, createdAt)`, `(status, updatedAt)`, `(status, lastCallAt)`, `(createdAt)`, `(phone)`.
- **`OrderItem` (2), `OrderEvent` (1), `QuoteRequest` (3), `StaffUser` (1), `RevokedToken` (1), `LoginLimit` (1), `AuditLog` (3).**

### 5.2 Connection Pooling & PostgreSQL Runtime Configuration

1. **Confirmed Missing Pool Parameters (`src/lib/db.ts:6`, `docker-compose.prod.yml:30`):**  
   `DATABASE_URL` omits `connection_limit` and `pool_timeout`. On a 4-vCPU container, Prisma 6's default connection pool formula (`num_physical_cpus * 2 + 1`) allocates **9 connections** with a **10-second `pool_timeout`**.
2. **Confirmed Query-Burst Amplification vs. Pool Size:**  
   - **Admin Dashboard (`src/app/admin/(panel)/page.tsx:85-153`):** Fires **`Promise.all` of 18 queries** simultaneously (followed by 2 `groupBy` queries), on top of `PanelLayout`'s `Promise.all` of 2 counts + auth checks (**~22 queries per page load**). Even a single owner refreshing `/admin` consumes all 9 Prisma pool connections and queues the remaining ~10 queries behind them—starving concurrent storefront `/produits` queries!
   - **Catalogue Page (`src/app/[lang]/produits/page.tsx:87-101`):** On a cold cache, fires `count` + `findMany` + `6` facet queries = **8 concurrent queries**, followed by Prisma's batched `IN (...)` fetches for `variants`, `comboCulasse`, `comboCulasse.variants`, `comboChemise`, `comboChemise.variants`.
3. **Confirmed Un-tuned `postgres:18-alpine` Container (`docker-compose.prod.yml:2-15`):**  
   Runs with stock defaults (typically `max_connections = 100`, `shared_buffers = 128MB`, `work_mem = 4MB`, no `log_min_duration_statement` slow-query logging). Observed `49.86 MiB` RAM confirms the current active dataset fits comfortably inside default shared buffers, but default `work_mem = 4MB` will spill sorts/hashes to disk once order/audit tables grow into hundreds of thousands of rows.

### 5.3 Query Patterns & Scaling Cliffs

| Area | Verified Query Pattern | Current Behavior (Small Catalog) | Scaling Risk (10k–50k+ Products / High Traffic) |
| :--- | :--- | :--- | :--- |
| **Catalogue Listing** (`produits/page.tsx:88-99`) | `db.product.count({ where })` + `db.product.findMany({ where, orderBy, skip, take: 12, include: { variants, comboCulasse, comboChemise } })` | Fast (<5 ms), uncached per page/filter | 1. Runs `count(*)` unconditionally on every filter/page click.<br>2. Fetches full `Product` row including `@db.Text` `descriptionFr` and `descriptionAr` (`produits/page.tsx:89-99`, `catalogCache.ts:20-29`, `/api/search/route.ts:31-36`) even though cards only display `ref`, `slug`, `nameFr/Ar`, `category`, `application`, `cc`, `compatibility`, `priceMillimes`, `stock`, `image`, `kind`, `variants`. |
| **Search (`q`)** (`src/lib/db.ts:19-21`, `produits/page.tsx:75-84`, `/api/search/route.ts:20-37`) | `contains: q, mode: Prisma.QueryMode.insensitive` across 5 columns (`ref`, `nameFr`, `nameAr`, `compatibility`, `dimensions`) joined by `OR` | Sequential scan finishes in single-digit ms on ~41 products | **Severe cliff (`O(N)`):** PostgreSQL compiles `mode: insensitive` `contains` to `ILIKE '%q%'`. Standard B-tree indexes (including `Product_ref_key`) **cannot be used** for leading-wildcard `ILIKE` + `OR` across 5 columns. On `/produits?q=...`, PostgreSQL performs **two full table sequential scans** per request (one for `count`, one for `findMany`), and up to two on `/api/search`. At 15,000+ SKUs ("+15 000 références" cited in `fr.ts:41`), concurrent searches will saturate PostgreSQL CPU (`topjoint-db-1`) and cause disk/buffer thrashing. |
| **Pagination** (`produits/page.tsx:64,92`) | `skip: (page - 1) * 12`, `page` capped at `10_000` | Negligible on few pages | Deep pages (`OFFSET` up to `119,988`) scan and discard `skip` rows every request. |
| **Facets** (`src/lib/catalogCache.ts:7-17`) | 6 parallel queries: 3 `count` (`stock > 0`, `stock = 0`, `kind = 'combo'`) + 3 `groupBy` (`category`, `application`, `cc`) | Cached 60 s in `globalThis` | Can be collapsed from 6 round-trips to 1 `COUNT(*) FILTER (...)` query + 3 `groupBy` (or 1 single table pass via SQL `GROUPING SETS`), and `Product(category, active)` / `(application, active)` have `active` *second* instead of *first* for `WHERE active = true GROUP BY ...`. `Product(cc)` omits `active`. |
| **Combo Options** (`src/lib/comboOptions.ts:20-50`) | `findMany({ where: { kind: "standard", category: { in: ["culasse", "chemise"] } } })` without `take` or cache | Fast on small catalog | Unbounded load of all `culasse` and `chemise` rows + variants into `ProductForm` props on every `/admin/produits/[id]` or `/nouveau` load. At 5,000+ gaskets, this will blow up admin RSC payload and client memory. |
| **Rate Limiter** (`src/lib/rateLimit.ts:65-83`) | `consumePublicLimit` runs `checkLimitLocked` (`SELECT`) + `bumpRateLimit` (`$queryRaw` `INSERT ... ON CONFLICT DO UPDATE`) on `LoginLimit` | 2 queries per `placeOrder` and `submitQuote` | **Write amplification + unbounded table growth:** `order_ip:*` and `quote_ip:*` rows are **never pruned** by `consumePublicLimit` (`clearRateLimits` is only called on successful admin login at `actions.ts:61`, or manually via `/admin/reglages` privacy cleanup). Over months, `LoginLimit` accumulates stale IP rows; every order/quote performs a write transaction with index maintenance. |
| **Admin Dashboard** (`admin/(panel)/page.tsx:111-124`) | Raw SQL `to_char("createdAt" AT TIME ZONE 'Africa/Tunis', ...)` and `JOIN "OrderItem" i ON o.id = i."orderId"` | Fast on low order volume | `to_char` grouping scans all non-lost orders in window (`7d`/`30d`/`12m`). Missing composite `(orderId)` covering columns `ref, name, productId, unitPriceMillimes, quantity` is fine now, but at 100k+ orders, `Order(createdAt, status)` vs `(status, createdAt)` matters (range on `createdAt` with `status NOT IN (...)` uses `Order_createdAt_idx`). |
| **N+1 Queries** | Storefront & API routes | **None on storefront** (Prisma batches `include` relations via `WHERE id IN (...)`). | **Confirmed N+1 transaction loop in Admin:** `bulkSetOrderStatus` (`src/app/admin/actions.ts:254`) executes `await changeOrder(...)` in a serial loop up to **200 times** (`FOR UPDATE` + `findUnique` + `product.findMany` + `$executeRaw` updates + `order.update` + `orderEvent.createMany` per order). |
| **Transactions & Locks** (`admin/actions.ts:125-196`) | `changeOrder` & `deleteOrder` lock `Order` row with `SELECT id FROM "Order" WHERE id = $1 FOR UPDATE` and sort `productIds` ascending (`deltas.entries().sort`) before `UPDATE "Product"` | Deadlock-free design | Good concurrency hygiene (`FOR UPDATE` + deterministic lock ordering prevents deadlocks). Note: `adjustStock` updates indexed column `Product.stock` (`Product_active_stock_idx`), which disables PostgreSQL HOT (Heap-Only Tuple) updates on stock changes—acceptable because stock only mutates on admin confirm/cancel/edit, **not** on storefront browsing or checkout `placeOrder`. |

### 5.4 Index Recommendations (With Explicit Benefits & Trade-offs)

Do **not** add indexes blindly: `Product` already carries **12 non-PK indexes**, which means every `Product` insert/update/stock-change already updates up to 12 B-tree structures and disables HOT updates whenever indexed columns (`stock`, `priceMillimes`, `active`, `featured`, `category`, `application`, `kind`, `cc`, etc.) change.

| Priority / Condition | Index Change | Expected Query Benefit | Explicit Write, Storage & Maintenance Trade-offs |
| :--- | :--- | :--- | :--- |
| **Immediate (Safe cleanup)** | Replace `@@index([productId])` on `ProductThickness` with `@@index([productId, position])` | `ProductThickness_productId_idx` is **100% redundant** with `ProductThickness_productId_mm_key` (`@@unique([productId, mm])` already has `productId` as its leading column!). Replacing it with `(productId, position)` eliminates redundant index maintenance AND allows ordered variant reads (`orderBy: { position: "asc" }`) without sorting. | **Net positive / near-zero cost:** Same index count on `ProductThickness` (2), tiny additional key width (4 bytes `position`), faster variant joins, zero added write amplification. |
| **Conditional (When catalog ≥ 2,000–5,000 SKUs)** | Enable `pg_trgm` extension + add a generated `tsvector` or concatenated lowercase text column (or expression) indexed with **GIN (`gin_trgm_ops`)** `WHERE active = true` across `ref`, `nameFr`, `nameAr`, `compatibility`, `dimensions` | Converts `/produits?q=...` and `/api/search?q=...` from **O(N) full sequential scans** (under `ILIKE '%...%' OR ...`) into indexed trigram lookups (sub-10 ms even at 50k+ rows). Also note `pg_trgm` supports Arabic & French substrings cleanly (`ILIKE '%q%'`) when query length ≥ 3 (for 1–2 char queries, combine prefix/exact `ref`/`cc` match). | **Significant trade-offs:** Requires raw SQL migration (`CREATE EXTENSION IF NOT EXISTS pg_trgm` + raw Prisma query or generated column); GIN trigram indexes are **2×–4× larger** than B-tree indexes, slow down `Product` `INSERT`/`UPDATE` writes (GIN pending list / posting tree updates), and require `gin_pending_list_limit` / autovacuum maintenance. Do **not** deploy while catalog is <1,000 SKUs. |
| **Conditional (When catalog ≥ 5,000 SKUs)** | Replace `(category, active)`, `(application, active)`, `(kind, active)`, `(cc)` with partial indexes tailored to storefront sorts: e.g., `(category, createdAt DESC) WHERE active = true`, `(application, createdAt DESC) WHERE active = true`, `(category, updatedAt DESC) WHERE active = true`, and `(cc) WHERE active = true AND cc IS NOT NULL` | Storefront `findMany` filters `active = true` + `category`/`application` and orders by `createdAt DESC` (catalogue) or `updatedAt DESC` (related products on `[slug]`), while `getCachedCatalogFacets()` groups `WHERE active = true`. Current `(category, active)` cannot satisfy `ORDER BY createdAt DESC` without an extra sort/heap fetch, and partial `WHERE active = true` excludes hidden products and allows `(active, ...)` prefix alignment. | **Trade-off:** Partial indexes (`WHERE active = true`) are smaller and avoid indexing inactive rows, **but** updating `active` moves rows in/out of the index, and queries that omit `active = true` (like `/admin/produits`) will NOT use partial indexes. Keeping total `Product` index count ≤12 by *replacing* existing suboptimal indexes avoids worsening write amplification. |
| **Do NOT Add Now** | Index on `Product(nameFr)` or `Product(nameAr)` alone; index on `Order.email` | `sort=name` is a secondary sort option and single-column B-tree doesn't help `contains` search; `Order.email` is never collected at checkout (`DOCUMENTATION.md:401`). | Adding low-utility indexes increases `Product` / `Order` write latency, RAM footprint (`shared_buffers`), and vacuum overhead with no measurable gain. |

---

## 6. Caching Analysis

### 6.1 Current Caching Inventory

| Data / Asset | Cached Today? | Mechanism & Location | Scope / Sharing | TTL / Invalidation | Verdict |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Catalog facets** (`inStock`, `onOrder`, `comboCount`, `byCategory`, `byApplication`, `byCc`) | **Yes** | `globalThis.__catalogFacetsCache` + `__catalogFacetsInFlight` (`src/lib/catalogCache.ts:36-66`) | In-memory, **per Node.js process** | `60_000 ms` (60 s); invalidated by `invalidateCatalogCache()` in `admin/actions.ts` | Singleflight coalescing works, **has invalidation race bug** |
| **Featured products** (4 items + variants + combo refs) | **Yes** | `globalThis.__featuredProductsCache` + `__featuredProductsInFlight` (`src/lib/catalogCache.ts:39-40,68-84`) | In-memory, **per Node.js process** | `60_000 ms` (60 s); invalidated by `invalidateCatalogCache()` | Same invalidation race bug |
| **Shop settings** (`deliveryFee`, `freeDeliveryFrom`, `logoImage`, `metaPixelId`, decrypted `metaAccessToken`, `metaTestEventCode`) | **Yes** | `globalThis.__shopSettingsCache` + `__shopSettingsInFlight` (`src/lib/settings.ts:31-86`) | In-memory, **per Node.js process** | `60_000 ms` (60 s); invalidated by `saveShopSettings()` | Same invalidation race bug; decrypts `AES-256-GCM` once per 60 s |
| **HKDF encryption key** | **Yes** | Module-level `cachedKey` (`src/lib/crypto.ts:26-35`) | Per process | Process lifetime (or key change) | Good |
| **Private upload quota** | **Yes** | Module-level `privateQuotaCache` (`src/lib/storage.ts:89,111-125`) | Per process | `300_000 ms` (5 min); cleared on `deleteUpload` | Good |
| **Product slug lookup** (`/produits/[slug]`) | **Per-request only** | `React.cache()` (`src/app/[lang]/produits/[slug]/page.tsx:40-42`) | Single RSC render pass | End of HTTP request | Deduplicates `generateMetadata` + page render only |
| **`/api/search` response** | **Browser-only** | HTTP `Cache-Control: public, max-age=30, stale-while-revalidate=60` (`api/search/route.ts:52`) | Client browser (Nginx has no `proxy_cache`) | 30 s + 60 s SWR | Zero cross-user hit rate on server |
| **`/api/uploads/[name]` & `/fonts/*`** | **Browser-only** | `Cache-Control: public, max-age=31536000, immutable` (`uploads/[name]/route.ts:16,26`, `next.config.ts:76`) | Client browser (no Nginx proxy/static cache) | 1 year | First hit still hits Node.js |
| **Homepage HTML/RSC (`/fr`, `/ar`)** | **NO** | `force-dynamic` (`src/app/[lang]/page.tsx:11`) | None | None | **Major gap** |
| **Catalogue listing (`count` + `findMany` + HTML/RSC)** | **NO** | `force-dynamic` (`src/app/[lang]/produits/page.tsx:16`) | None | None | **Major gap** |
| **Product detail pages HTML/RSC/DB** | **NO** | `force-dynamic` (`src/app/[lang]/produits/[slug]/page.tsx:17`) | None | None | **Major gap** |
| **Static `public/` images (`/hero.jpg`, `/products/*.jpg`)** | **NO long-TTL** | Served by Next.js `server.js` without custom `Cache-Control` | Browser revalidation only | Default | Wastes Node.js I/O & bandwidth |
| **SEO / AI endpoints (`/sitemap.xml`, `/robots.txt`, `/llms.txt`)** | **NO** | `force-dynamic` on all three | None | None | Unbounded DB scans on bot traffic |

### 6.2 Confirmed Invalidation & Correctness Findings

1. **Confirmed Invalidation Race Condition (`src/lib/catalogCache.ts:43-84` & `src/lib/settings.ts:37-86`):**  
   Suppose request $A$ hits a cache miss at $t = 0\text{ ms}$ and starts `fetchCatalogFacets()` (saved in `__catalogFacetsInFlight`). At $t = 5\text{ ms}$, an admin updates product stock or pricing and calls `invalidateCatalogCache()`, which sets `__catalogFacetsCache = undefined` and `__catalogFacetsInFlight = undefined`. At $t = 12\text{ ms}$, request $A$'s already-running DB query finishes and executes `.then((value) => { globalForCatalog.__catalogFacetsCache = { value, expiresAt: Date.now() + 60_000 }; })`—**writing pre-mutation stale data back into the cache for a full 60 seconds**.  
   *Fix pattern:* Track a monotonic generation counter (`let generation = 0`); increment `generation` in `invalidate*()` and only populate `__*Cache` if `myGen === generation` at resolution time.

2. **Process Isolation Risk:**  
   Because `globalForCatalog` and `globalForSettings` live in V8 process memory (`globalThis`), they work only with **1 Node.js process**. Adding PM2 cluster workers or Docker replicas breaks cache invalidation: an admin mutation hitting worker #1 invalidates only worker #1's cache, leaving workers #2–#4 serving stale prices/delivery fees for up to 60 s (or indefinitely if TTLs are increased).

3. **TTL Evaluation & COD Freshness / Correctness:**  
   - **Why `60_000 ms` is conservative for `catalogFacets`, `featuredProducts`, and `shopSettings`:** All product/order/setting mutations go through `src/app/admin/actions.ts` and immediately invoke `invalidateCatalogCache()` or `saveShopSettings()`. In a single-process deployment (once the generation-counter race above is fixed), a longer TTL (e.g., 5–15 minutes or tag-based `unstable_cache` / `'use cache'`) is completely safe because mutations trigger immediate invalidation.
   - **Important COD Stock Model Nuance (`DOCUMENTATION.md:723-725` & `admin/actions.ts:157-196`):** In TopJoint's Cash-On-Delivery workflow, **`placeOrder` does NOT deduct `Product.stock`**—stock is only deducted when staff confirms the order by phone (`CONFIRMED` / `SHIPPED` / `DELIVERED`), and `stock = 0` products remain purchasable as *"Sur commande"*. Therefore, brief (e.g., 30–300 s) stale-while-revalidate caching of stock display badges (`En stock` vs `Sur commande`) on `/[lang]` and `/[lang]/produits` does **not** break checkout correctness, as long as confirmation (`changeOrder`) invalidates product/catalog caches immediately.
   - **What MUST NEVER Be Cached:**
     - `placeOrder` product lookup (`src/app/[lang]/actions.ts:125-132`): Always read live `active`, `priceMillimes`, `variants`, and `comboCulasse`/`comboChemise` prices directly from PostgreSQL inside the checkout Server Action so no customer can check out at an outdated cached price or for a newly hidden item.
     - `placeOrder` delivery fee lookup (`actions.ts:161`): When running multiple processes, `placeOrder` should read fresh `Setting` rows from DB (or a cross-process invalidated cache) so an admin delivery-fee update takes effect immediately across all replicas.
     - `login` / `checkLoginRateLimit` / `getVerifiedAdminSession()` / `/admin/*` / `/api/admin/*` / `/api/health`.

### 6.3 Safe Caching Roadmap Options (Next.js 16.4.6 Compliant)

Based on Next.js `16.4.6` documentation (`node_modules/next/dist/docs/01-app/01-getting-started/08-caching.md`, `09-revalidating.md`, `02-guides/caching-without-cache-components.md`, `02-guides/migrating-to-cache-components.md`), there are two clean architectural paths:

- **Path A — Incremental App Router Caching (Lowest Migration Risk, Keep Existing Model):**
  1. Remove `export const dynamic = "force-dynamic"` from `src/app/[lang]/page.tsx`, `src/app/[lang]/commande/page.tsx`, `src/app/robots.ts`, `src/app/sitemap.ts`, `src/app/llms.txt/route.ts`, and `src/app/[lang]/produits/[slug]/page.tsx` (after moving `?fromCombo` banner logic into a client/Suspense child).
  2. Export `export const revalidate = 300` (5 min) on `[lang]/page.tsx` and `[lang]/produits/[slug]/page.tsx` (or `3600` on `sitemap.ts` / `llms.txt`), and `generateStaticParams` on `[lang]/produits/[slug]/page.tsx` for active products (or top active products with `dynamicParams = true`).
  3. Replace `globalThis` caches in `catalogCache.ts` / `settings.ts` and wrap default/filtered `/produits` queries with `unstable_cache(..., { tags: ['catalog', 'products'] })` and `['settings']`—**or** use Nginx micro-caching for GET HTML/RSC.
  4. Replace all `revalidatePath("/", "layout")` calls in `src/app/admin/actions.ts` with targeted `revalidateTag('catalog', 'max')` / `revalidateTag('settings', 'max')` (note: in Next.js 16, `revalidateTag` requires **two arguments**, e.g. `revalidateTag('catalog', 'max')` for SWR or `updateTag('catalog')` inside Server Actions for immediate read-your-own-writes expiration!).

- **Path B — Next.js 16 `cacheComponents: true` + `partialPrefetching: true` (Modern Partial Prerendering):**
  - Allows the static shell of `/[lang]/produits` (layout, header, sidebar headings, footer) to prerender while `<Results>` streams or uses `'use cache'` + `cacheLife('minutes')` + `cacheTag('catalog')`.
  - **Mandatory prerequisites identified from Next.js 16.4.6 docs (`migrating-to-cache-components.md`):**
    1. Remove all `export const dynamic`, `revalidate`, `dynamicParams` (`[lang]/layout.tsx:20`!) exports (incompatible with `cacheComponents`).
    2. Fix `new Date().getFullYear()` in `Footer.tsx:85` (throws prerender error unless inside `'use cache'`, Client Component, or `<Suspense>` + `await connection()`).
    3. Make `Dockerfile` `/app/.next/cache` writable by `nextjs:nodejs`.

- **Nginx Micro-Caching Safety Caveat for App Router (`cdn-caching.md:45-80`):**  
  If Nginx `proxy_cache` is ever added in front of Next.js HTML routes, the `proxy_cache_key` **must** include `$scheme$request_method$host$request_uri$http_rsc$http_next_router_prefetch$http_next_router_segment_prefetch$arg__rsc` (or honor Next.js `Vary`), and **must bypass cache** whenever `$request_method != GET` / `HEAD`, `$http_next_action != ""` (Server Actions!), or URI matches `/admin*`, `/api/*`, `*/commande`. Failing to distinguish `rsc` / `_rsc` in Nginx causes RSC Flight payloads to overwrite cached HTML (or vice versa), breaking browser navigation.

---

## 7. CPU Bottleneck Analysis

### Confirmed CPU Drivers vs. Hypotheses

Why did `topjoint-app-1` reach **119.57% CPU** while `topjoint-db-1` only used **16.14% CPU**?

#### Confirmed CPU Drivers (Observed Directly in Code & Build Output)

1. **Uncached Full React 19 SSR + Flight Payload Construction on Every Request (Primary Driver):**  
   With `force-dynamic` on `[lang]/page.tsx` and `[lang]/produits/page.tsx`, every single one of the ~22–44 req/s executed the full React 19 server render tree: `LocaleLayout` → `Header` + `MobileMenu` + `SearchBox` + `CartButton` + `HomePage`/`CatalogPage` (`12 × ProductCard` + `AddToCart` + `QtyStepper`) + `Footer` + `CartDrawer`, followed by double work: serializing the RSC Flight stream (`__next_f`) **and** SSR-rendering that Flight stream into HTML strings (`~56–80+ KB` per document).
2. **In-Process Node.js Gzip Compression (`next.config.ts` / `deploy/nginx.conf`):**  
   Every ~56–80+ KB HTML/RSC response was gzip-compressed synchronously/on libuv threads inside `node server.js` because `next.config.ts` leaves `compress: true` (default) while `deploy/nginx.conf` lacks `gzip_proxied`.
3. **Oversized Client Component Prop Serialization:**  
   `CartDrawer` alone serializes **3,730 bytes** of i18n JSON per page (`confidentialite.rsc` line `24`); `ProductCard` duplicates `AddToCart` labels 12× per `/produits` page and passes unused dual-language fields (`nameFr` + `nameAr`).
4. **Prisma Client N-API Deserialization & Variant Resolution:**  
   Every uncached `/produits` hit fetches 12 full `Product` records (including `@db.Text` `descriptionFr` and `descriptionAr`), `ProductThickness` rows, `comboCulasse`/`comboChemise` subtrees, executes `resolveProductVariants()` (`src/lib/variants.ts:18-50`), and computes `startingPriceMillimes()` across cards.
5. **Double-Hop `proxy.ts` Execution on Unlocalized URLs:**  
   If k6 hit `/` and `/produits`, `src/proxy.ts` parsed URLs, headers (`accept-language`), and constructed `NextResponse.redirect` objects on half of the 21,372 requests.

#### Explicitly Ruled-Out / Low-Impact During This Test

- **PostgreSQL Query Execution:** Confirmed *not* the bottleneck during this test (`16.14%` CPU, `49.86 MiB` RAM) because `/` made **0 DB queries** once `featuredProducts` and `shopSettings` warmed for 60 s, `/produits` facets made **0 DB queries** once `catalogFacets` warmed, and the active catalog is small enough to sit in PostgreSQL RAM.
- **`sharp` Image Processing:** Confirmed *not* triggered during read-only `/` and `/produits` browsing (`sharp` is only imported in `src/lib/storage.ts:7` for admin/quote uploads; `next/image` is unused).
- **Large Image File Streaming:** Unlikely a driver of the k6 CPU reading because k6 scripts do not fetch `<img>` sub-resources unless explicitly coded—*however*, real browsers loading `/produits` would trigger ~12 image fetches per visit via Node.js.

#### Hypotheses Requiring Runtime Profiling

- **Hypothesis 1 — GC Pressure & Memory Churn Contribution:** At `244.2 MiB` RSS and `119.57%` CPU, ~15–25% of that CPU (matching the >100% single-core overflow) is likely V8 garbage collection scavenging short-lived React Fiber / Flight strings / `zlib` buffers alongside libuv compression threads.
- **Hypothesis 2 — Redirect Split in k6:** Roughly 50% of requests being `307` redirects from `/` and `/produits` explains how `P50` stayed at `632.71 ms` while `P95` climbed to `6,650 ms`.

**Safe Non-Disruptive Verification (Staging Only):**  
Run a staging clone under `node --cpu-prof server.js` during a controlled 20-VU / 50-VU k6 run, inspect the `.cpuprofile` flamegraph for time spent in `zlib` vs `react-dom/server` vs `react-server-dom-webpack` vs `prisma`, and check `curl -sI https://topjoint.shop/fr` for `Content-Encoding: gzip` and `x-nextjs-cache` headers.

---

## 8. Docker and Nginx Findings

### 8.1 `Dockerfile` Audit

| Item | Code Reference | Finding | Severity |
| :--- | :--- | :--- | :--- |
| **`.next` Directory Ownership** | `Dockerfile:37-48` | Copies `/app/.next/standalone` and `/app/.next/static` as `root:root`, then `chown`s **only** `/app/storage` before switching to `USER nextjs` (UID 1001). **Latent blocker:** As soon as ISR (`revalidate`), `use cache` disk persistence, or `next/image` is enabled, Next.js will fail with `EACCES` writing to `/app/.next/cache`! | **Critical (Latent)** |
| **Runtime Startup** | `Dockerfile:60` | `CMD ["node", "server.js"]` launches a single Node.js process on 1 core (ignoring 3 of 4 VPS cores). | **High (Design choice)** |
| **Entrypoint Migrations** | `deploy/docker-entrypoint.sh:5` | Runs `prisma migrate deploy` automatically on container boot. Safe for 1 replica, **unsafe** if scaling to multiple concurrent replicas without an external migration step/lock. | **Medium** |
| **Healthcheck Overhead** | `Dockerfile:56-57` | Spawns a fresh Node.js process (`node -e "fetch(...)"`) every 30 s, hitting `/api/health` (`SELECT 1` + `mkdir`/`access`). Minor overhead, but spawning Node.js inside a tight memory limit creates brief RSS spikes. | **Low** |

### 8.2 `docker-compose.prod.yml` Audit

| Setting | Current State | Risk / Impact |
| :--- | :--- | :--- |
| **Container Resource Limits** | **Absent** (`deploy.resources.limits` not set on `app` or `db`) | A runaway memory leak (e.g., `sharp` upload burst or OOM) in `app` or `db` can starve the host kernel/Nginx; conversely, PostgreSQL is unpinned. |
| **Docker Log Rotation** | **Absent** (`logging:` not configured) | Docker's default `json-file` driver grows unbounded over months and can exhaust VPS disk space under error bursts or access logging. |
| **Graceful Shutdown Drain** | **Absent** (`stop_grace_period` defaults to 10 s) | Next.js 16 `self-hosting.md:271` recommends a **10–30 s** drain period so `after(() => sendOrderPurchase(order.id))` (`actions.ts:178`) and in-flight requests finish cleanly on deploy/restart. |
| **Database Connection URL** | `docker-compose.prod.yml:30` omits `?connection_limit=...&pool_timeout=...` | Leaves Prisma at default pool size (`9` on 4 vCPUs), vulnerable to admin 20-query dashboard bursts. |
| **PostgreSQL Tuning** | Stock `postgres:18-alpine` image defaults | Uses default `shared_buffers` (128 MB) and `work_mem` (4 MB) despite 6.8 GB of unused VPS RAM. |

### 8.3 `deploy/nginx.conf` Audit

1. **Confirmed Gzip Misconfiguration Trap (`deploy/nginx.conf:61-72`):**  
   `gzip on;` is set without `gzip_proxied`. In Nginx, `gzip_proxied` defaults to **`off`**, meaning Nginx **never gzips responses from `proxy_pass http://127.0.0.1:3000`** (because proxied requests include `Via` or are handled by the proxy module).  
   - **Actionable Warning:** Do **not** blindly set `compress: false` in `next.config.ts` without first adding `gzip_proxied any;` (or `expired no-cache no-store private auth`) to Nginx—otherwise all HTML/RSC responses will be transmitted uncompressed!  
   - Also note `gzip_types` (line 72) includes `font/woff2`, which is already Brotli-compressed internally; compressing `.woff2` wastes CPU for zero gain.

2. **Confirmed Missing Upstream Keepalive (`deploy/nginx.conf:74-76`):**  
   `proxy_pass http://127.0.0.1:3000;` with `proxy_http_version 1.1;` is configured **without** an `upstream` block (`keepalive 32;`) and **without** `proxy_set_header Connection "";`. Every single HTTP request opens and closes a fresh loopback TCP connection to `server.js`, adding TCP handshake/TIME_WAIT overhead.

3. **Confirmed Missing Static Asset Offloading / Caching (`deploy/nginx.conf`):**  
   Nginx forwards **everything**—including `/_next/static/*`, `/products/*.jpg`, `/hero.jpg`, `/fonts/*`, and `/api/uploads/*`—straight to Node.js (`127.0.0.1:3000`).  
   - `/_next/static/*` has content hashes and can be cached aggressively (`proxy_cache` or volume-mounted alias with `expires 1y; add_header Cache-Control "public, immutable";`).
   - `/products/*`, `/hero.jpg`, and `/fonts/*` exist in `public/` and can be served directly by Nginx (or `proxy_cache`d with long TTLs), completely offloading Node.js from static file I/O.
   - `/api/uploads/*` returns immutable UUID filenames (`Cache-Control: public, max-age=31536000, immutable`), making it ideal for an Nginx `proxy_cache` zone (saving repeated `openUploadStream` disk reads in Node.js).

4. **Confirmed Positive Security Hygiene (`deploy/nginx.conf:79-83`):**  
   `proxy_set_header X-Forwarded-For $remote_addr;` properly *overwrites* (rather than appends) `X-Forwarded-For`, matching the comment on line 80 and preventing client IP spoofing of `clientIpFromHeaders()` rate limits.

5. **Confirmed Missing Edge Protections & Uninspected Global Config:**  
   - No `limit_req_zone` / `limit_conn_zone` (e.g., to protect `/api/search`, quote uploads, or `/admin/login` before hitting Node.js).
   - Host `/etc/nginx/nginx.conf` (`worker_processes`, `worker_connections`, `keepalive_timeout`, `open_file_cache`) is outside the repository and must be verified on the VPS (ensure `worker_processes auto;` and `worker_connections >= 1024;`).

### 8.4 Multi-Worker / Multi-Replica Consequences (Why Simply Scaling Node.js Replicas Is Risky)

Increasing Node.js workers (e.g., PM2 cluster or Docker `replicas: 4`) **without** architectural changes is **NOT automatically beneficial** and introduces serious correctness and stability regressions:

1. **`globalThis` Cache Divergence (Severe Correctness Bug):**  
   `catalogFacets`, `featuredProducts`, and `shopSettings` live in process-local `globalThis` (`src/lib/catalogCache.ts`, `src/lib/settings.ts`). With 4 Node.js processes:
   - An admin updating a delivery fee or hiding a product only calls `invalidateCatalogCache()` / `invalidateShopSettingsCache()` on the **one** worker that handled the Server Action.
   - The other 3 workers keep serving stale delivery fees, stale Meta tokens, and stale featured items for up to 60 s (or longer if TTLs increase), causing inconsistent prices/delivery fees between page render and checkout across consecutive requests.
2. **Next.js App Router Multi-Instance Requirements (`self-hosting.md:107-250`):**  
   With multiple Node.js instances:
   - **ISR / Full Route Cache divergence:** Next.js's default filesystem `.next/cache` is per-instance; `revalidatePath` / `revalidateTag` only invalidates the receiving worker unless a shared Redis `cacheHandler` / `cacheHandlers` (with `cacheMaxMemorySize: 0` and `refreshTags`) is configured.
   - **Server Actions decryption failures:** Without a shared `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` across replicas (or across rolling builds), a client posting `placeOrder` or `submitQuote` to worker B using a Server Action ID encrypted by worker A fails with `"Failed to find Server Action"`.
   - **In-memory rate limiter fragmentation:** `consumeMemoryLimit()` (`src/lib/rateLimit.ts:93-113`) for `/api/search` and `/api/meta/event` becomes `1/N` effective per worker (e.g., 60 req/min becomes 240 req/min across 4 workers).
   - **Local storage assumption:** `topjoint_storage` (`storage/public`, `storage/private`) works across replicas on **one VPS** via a shared Docker volume, **cannot** scale across multiple hosts without NFS/S3.
3. **PostgreSQL Connection Pool Multiplication:**  
   4 replicas × default `9` Prisma connections = `36` connections (safe vs default PG `100` max), but 4 replicas × tuned `connection_limit=20` = `80` connections—approaching `max_connections=100` and increasing PG context-switching overhead.
4. **Memory & CPU Budget:**  
   Each Node.js standalone process uses ~245 MiB under load (`4 × ~300 MiB = ~1.2 GB`, easily within 6.8 GB available RAM). **However**, **the right sequence is:** (1) fix `force-dynamic`, offloading compression and static assets to Nginx first (a single cached Next.js process routinely handles 1,000+ req/s for cached HTML/static assets at <20% CPU), and (2) only add a second worker + Redis shared cache + `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` if post-caching load tests on dynamic routes (`/produits?q=...`) saturate 1 core.

---

## 9. E-commerce Scalability Assessment

### 9.1 Concurrency Matrix (50 / 100 / 200 / 500 Concurrent Users)

> **Evidence Boundary:** Only the **200-VU** test on `/` and `/produits` (`44.38 req/s`, `P95 = 6,650 ms`) is directly observed. All 50 / 100 / 500 levels and post-remediation figures are **engineering projections**, not proven load-test results, and must be validated with a realistic mixed k6 suite on staging.

| Concurrent Users | Current Architecture (Observed / Projected) | Post-Phase 0 & 1 (Nginx gzip/assets + ISR/Cache Components + Pool/Index Fixes) — **Projected** | Primary Remaining Bottlenecks at That Level |
| :--- | :--- | :--- | :--- |
| **50 VUs** | **Unproven (Projected Pass / Marginal):** At ~11–15 req/s (~25–35% utilization of 1 core), `P95` likely `< 1,500 ms` on pure `/` + `/produits` browsing, **unless** searches (`q=`) or heavy admin dashboard queries coincide. | **Projected Comfortable:** Static/cached `/` and `/produits/[slug]` served near-wire speed; low CPU (<15% of 1 core). | Unindexed `ILIKE` search if catalog grows >5,000 SKUs; real-browser image weight if uncached. |
| **100 VUs** | **Unproven (Projected At Risk):** ~22–28 req/s (~55–70% single-core utilization). `P95` likely approaches or breaches `1,500 ms` during GC pauses or concurrent `/produits` filter misses. | **Projected Pass:** Cached storefront hits avoid React SSR; Nginx serves static assets & gzip. | Cache-miss bursts on `/produits?q=...` (dynamic filters/search) and cold product slugs. |
| **200 VUs** | **PROVEN FAIL:** Observed `44.38 req/s`, `P95 = 6,650 ms` (4.43× over SLO), `119.57%` app CPU, `0.41%` failed requests, `15 s` max. Single Node.js event loop saturated. | **Projected Pass for Read-Heavy Traffic (Requires k6 Validation):** If 70–85% of traffic hits cached `/`, popular `/produits` pages, and `[slug]`, 1 Node.js process + Nginx should remain well under `1,500 ms` P95. | Heavy search/filter-permutation traffic (`?q=&cc=&stock=`) still hits Node SSR + PG sequential scans; checkout rate-limit DB writes if many simultaneous orders occur. |
| **500 VUs** | **Projected Collapse:** Single Node.js thread (`~110 req/s` at same think time) will drop TCP connections, trigger widespread 10–15 s timeouts, and overwhelm `topjoint-app-1`. | **Unproven / High Risk on 1 Worker:** Static/ISR pages survive if cached by Nginx or Next.js, **but** if 500 VUs actively search, paginate arbitrary filter combinations, or upload quote attachments (`sharp`), 1 Node.js worker + 9-conn Prisma pool + `ILIKE` sequential scans will fail. | Single-core SSR limit for uncacheable query permutations (`produits?q=...`), PG sequential scan saturation at larger catalog sizes, `sharp` multipart DoS, and `LoginLimit` lock contention/CGNAT rate limits. |

### 9.2 Flow-by-Flow Bottleneck & Integrity Review

| E-commerce Flow | Current Strengths | Confirmed Bottlenecks & Correctness Risks |
| :--- | :--- | :--- |
| **1. Product Browsing** (`/`, `/produits`, `/produits/[slug]`) | `ProductCard` uses clean static markup; `ProductBuyBox` computes combo variant matrix cleanly client-side; `react.cache` deduplicates `[slug]` metadata + page load. | Every page is `force-dynamic`, `CartDrawer` serializes 3.7 KB on every route, `related`/`componentCombos` on `[slug]` omit combo component includes/variant derivation (`[slug]/page.tsx:93-112`), and `public/products/*` lack Nginx static caching. |
| **2. Live & Catalogue Search** (`/api/search`, `/produits?q=...`) | 200 ms debounce + `AbortController` in `SearchBox.tsx:43-56`; in-memory rate limit (60 req/min/IP) avoids DB writes on keystrokes (`rateLimit.ts:93`); `q.length < 2` early exit. | Leading-wildcard `ILIKE '%q%'` across 4–5 `OR` columns causes full table scans (`db.ts:19-21`); `/api/search` omits `comboCulasse`/`comboChemise` resolution (`api/search/route.ts:31-36`); `/api/search` `Cache-Control` isn't backed by Nginx `proxy_cache`. |
| **3. Filtering & Pagination** (`/produits`) | Facet counts (`getCachedCatalogFacets`) are coalesced and cached 60 s; `PAGE_SIZE = 12` bounds card payload. | Arbitrary `?cat=&app=&cc=&stock=&sort=&page=` hits uncached SSR + `count` + `findMany`; `OFFSET` degrades at high page numbers; `produits/page.tsx:299` renders unbounded pagination link lists (`Array.from({ length: pages })`). |
| **4. Shopping Cart** (`CartProvider`, `CartDrawer`) | Pure client-side `localStorage` (`topjoint-cart-v3`), zero DB sessions/writes during browsing or cart edits—scales effortlessly to thousands of users. | Snapshot prices in `localStorage` can drift from DB if an admin updates prices while a visitor has items in cart (checkout silently charges DB price without alerting the visitor to the delta). |
| **5. Guest Checkout & Order Creation** (`placeOrder`, `src/app/[lang]/actions.ts:82-184`) | **Strong pricing integrity:** Never trusts client prices/totals/discounts; re-fetches active `Product` rows, enforces valid thickness variants, recomputes `priceCart` tiers and `deliveryFor`, guards `MAX_INT4`, and offloads Meta CAPI to `after()` with atomic `metaPurchaseSentAt: null` claim lock (`meta.ts:107`). | **Correctness & Reliability Gaps (High Priority):**<br>1. **No Idempotency Key:** If checkout takes 6–15 s under load (or times out at Nginx `60s` / client retry) and the user clicks "Confirmer" again or retries, `placeOrder` creates **duplicate orders**.<br>2. **Silent Item Dropping (`actions.ts:133-152`):** If 1 of 3 items in a visitor's cart was deactivated (`active: false`) or its variant was removed by an admin, `flatMap` silently drops that item and creates an order for only the remaining 2 items without warning the customer!<br>3. **Tunnel / Mobile CGNAT Rate-Limit False Positives (`actions.ts:84`):** `consumePublicLimit(\`order_ip:${ip}\`, 10)` allows only 10 orders per 15 min per IP across PostgreSQL `LoginLimit`. In Tunisia, mobile carriers (Tunisie Telecom, Ooredoo, Orange) use Carrier-Grade NAT (CGNAT) sharing single public IPv4s across hundreds of subscribers—risking accidental 15-minute lockouts for legitimate buyers, alongside 2 extra DB queries per order and unpruned `LoginLimit` rows.<br>4. **COD Stock Oversell Blindness:** Intentional "sur commande" behavior means `stock` isn't checked at checkout, but `adjustStock` uses `GREATEST(stock + delta, 0)` (`actions.ts:152`) without recording an `OrderEvent` alert when `stock` hits 0 or falls short of `item.quantity`. |
| **6. Quote Form (`submitQuote`)** | Honeypot (`website`), file extension + magic-byte checks, 1 GiB / 5,000-file private quota (`storage.ts:15-16`), cleanup on DB failure. | Runs CPU/memory-heavy `sharp` raster transcoding (up to 40 MP) synchronously in `server.js` for unauthenticated requests; DB rate-limit shares `LoginLimit` bloat issue. |
| **7. Database Transactions** (`changeOrder`, `deleteOrder`, `bulkSetOrderStatus`) | `changeOrder` & `deleteOrder` acquire `SELECT ... FOR UPDATE` on `Order` and sort `productId` locks ascending (`actions.ts:149,163`) to prevent deadlocks and double stock deduction. | `bulkSetOrderStatus` (`actions.ts:254`) runs up to **200 sequential transactions** in a `for` loop, holding admin requests open for seconds and repeatedly calling `adjustStock` + `orderEvent.createMany`. |

---

## 10. Prioritized Remediation Roadmap & Verification Plan

### Phase 0 — Quick Wins & Deployment Hardening (Low Risk, High Immediate ROI)

1. **Fix `Dockerfile` `.next/cache` Permissions:** Ensure `/app/.next` (or `/app/.next/cache`) is owned by `nextjs:nodejs` before `USER nextjs` so ISR, `use cache`, and image caching can write safely.
2. **Move Gzip Compression from Node.js to Nginx (Atomic Two-File Change):**
   - Add `gzip_proxied any;` (or `gzip_proxied expired no-cache no-store private auth;`) and `gzip_comp_level 5;` to `deploy/nginx.conf`, and remove `font/woff2` from `gzip_types`.
   - Set `compress: false` in `next.config.ts` **only together with** the Nginx `gzip_proxied` change.
3. **Add Nginx `upstream` Keepalive & Static Asset Offloading:**
   - Define `upstream topjoint_app { server 127.0.0.1:3000; keepalive 32; }` with `proxy_set_header Connection "";`.
   - Serve `/_next/static/`, `/products/`, `/hero.jpg`, and `/fonts/` with long-lived `Cache-Control: public, max-age=31536000, immutable` (or `max-age=86400` for unhashed `/products/*` + `hero.jpg`) and Nginx `proxy_cache` (or direct volume/static alias) so static assets bypass Node.js.
   - Add Nginx `proxy_cache` for `/api/uploads/` (`ETag` + `immutable` already set by `route.ts`).
4. **Harden `docker-compose.prod.yml` & Prisma Pool:**
   - Append `?schema=public&connection_limit=20&pool_timeout=10` (for single app instance) to `DATABASE_URL`.
   - Add `stop_grace_period: 30s` (for `after()` Meta CAPI draining), `logging` rotation (`max-size: "20m"`, `max-file: "5"`), and container `mem_limit` / `cpus` guards.
5. **Quick Next.js Payload & Query Trimming:**
   - Remove `force-dynamic` from `src/app/robots.ts:4`, `src/app/sitemap.ts:5` (add `revalidate = 3600`), `src/app/llms.txt/route.ts:8` (add `revalidate = 3600`), and `src/app/[lang]/commande/page.tsx:8`.
   - Trim `CartDrawer` (`layout.tsx:79`), `ProductBuyBox` (`[slug]/page.tsx:276`), and `ProductCard` (`ProductCard.tsx:82-95`) serialized props to only the translation keys each Client Component actually reads; set `preload: false` on mismatched-locale fonts or load per-locale font sets; add `prefetch={false}` to `<Link href="/admin">` in `Header.tsx:75`.
   - Exclude `descriptionFr` / `descriptionAr` via explicit Prisma `select` in `produits/page.tsx`, `catalogCache.ts`, and `/api/search/route.ts` (and fix `related` / `componentCombos` combo variant resolution in `[slug]/page.tsx`, plus `/api/search` combo variant resolution).
   - Wrap `getVerifiedAdminSession()` in `React.cache()` and collapse `fetchCatalogFacets` 3 `count` queries into 1 `COUNT(*) FILTER (...)` SQL query.

### Phase 1 — Storefront Caching & Generation-Safe Invalidation (Eliminates SSR Bottleneck)

1. **Fix Invalidation Race Condition:** Add a monotonic generation counter to `src/lib/catalogCache.ts` and `src/lib/settings.ts` so pre-invalidation in-flight DB reads cannot re-populate stale data.
2. **Cache Homepage (`/[lang]`) & Product Details (`/[lang]/produits/[slug]`):**
   - Remove `export const dynamic = "force-dynamic"` from `[lang]/page.tsx` and `[lang]/produits/[slug]/page.tsx` (move `?fromCombo` lookup behind client `useSearchParams` / `<Suspense>`).
   - Adopt either **ISR (`revalidate = 300` + `unstable_cache` with tags)** or **Next.js 16 `cacheComponents: true` + `partialPrefetching: true` + `'use cache'` + `cacheLife` + `cacheTag`** (fixing `Footer.tsx:85` `new Date().getFullYear()` and removing `dynamicParams`).
3. **Cache `/[lang]/produits` Default & Common Views:**
   - Cache normalized catalogue query results via `unstable_cache` / `'use cache'` (keyed on sanitized `{ cat, app, kind, cc, stock, sort, page }` when `q` is empty, e.g., 60–300 s TTL tagged `'catalog'`) while keeping `q` search dynamic (or short-lived cache).
   - Window pagination links in `produits/page.tsx:299` (e.g., max 7 page buttons + ellipsis) so high page counts don't bloat DOM/RSC.
4. **Replace `revalidatePath("/", "layout")`:** Switch all 8 call sites in `src/app/admin/actions.ts` to targeted `revalidateTag('catalog', 'max')` / `revalidateTag('settings', 'max')` (or `updateTag(...)` where immediate admin read-after-write is desired) plus targeted `revalidatePath` on affected product slugs.

### Phase 2 — Database Scaling, Search & Checkout Integrity

1. **Index & Admin Query Hygiene:**
   - Swap `ProductThickness_productId_idx` for `@@index([productId, position])`.
   - When catalog crosses ~2,000–5,000 active SKUs, add a `pg_trgm` GIN index on a generated search text column (`WHERE active = true`) and replace non-partial `(category, active)`/`(application, active)`/`(cc)` with partial sort-aligned indexes (`WHERE active = true`).
   - Add pagination/async search or cache on `getComboComponentOptions()`, and batch `bulkSetOrderStatus` instead of 200 serial transactions.
2. **Checkout Correctness (`placeOrder`) & `LoginLimit` Cleanup:**
   - Add a client-generated UUID **idempotency key** (stored as a unique nullable column on `Order`) so double-submits/retries return the existing order instead of creating duplicates.
   - Return an explicit validation error (never silently drop items) if any cart line is inactive or has an obsolete variant.
   - Record an `OrderEvent` note when confirmed order quantity exceeds available `Product.stock` so staff sees backorders.
   - Move `order_ip` / `quote_ip` short-window throttling off PostgreSQL (or combine Nginx `limit_req_zone` + scheduled pruning of expired `LoginLimit` rows) and raise IP thresholds to tolerate Tunisian mobile CGNAT.
   - Consider Nginx rate-limiting and tighter pixel/dimension caps or async worker queuing on unauthenticated `quote` image uploads.

### Phase 3 — Horizontal Scaling (Only If Needed After Phase 0–2 Validation)

Only introduce multiple Next.js workers/replicas if post-Phase 1 staging k6 tests still saturate 1 core on uncacheable dynamic traffic:
- Provision **Redis** + a Next.js 16 shared cache handler (`cacheHandlers` / `cacheHandler` with `cacheMaxMemorySize: 0` + tag sync, plus shared Redis for `catalogCache`, `shopSettings`, and rate limiting).
- Configure consistent **`NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`** and **`deploymentId`** (`self-hosting.md:153-202`).
- Move `prisma migrate deploy` out of `docker-entrypoint.sh` into a one-shot pre-deploy job; tune `DATABASE_URL` `connection_limit` so `replicas × limit < PostgreSQL max_connections`.

---

### Verification & Realistic k6 Re-Testing Plan

Before deploying changes to production, execute the following on a **staging replica** with representative catalog data (and optionally a synthetic 5,000–15,000-SKU seed to validate scaling):

1. **Build & Prerender Check:** Run `npm run build` and inspect `.next/prerender-manifest.json` to confirm `/fr`, `/ar`, `/fr/commande`, `/ar/commande`, `/sitemap.xml`, `/robots.txt`, and product pages appear as static/ISR (or partial-prerendered) rather than dynamic.
2. **Headers & Caching Check (`curl -sI`):**
   - Confirm `/fr` and `/fr/produits` return `Content-Encoding: gzip` (served by Nginx, not Node) and `x-nextjs-cache: HIT` / `STALE` after warmup.
   - Confirm `/products/p01.jpg` returns long-lived `Cache-Control` directly from Nginx.
   - Test RSC vs HTML separation: verify `curl -sI -H "RSC: 1" https://staging/fr` returns `text/x-component` and does **not** poison HTML requests.
3. **Invalidation & Checkout Integrity Tests:**
   - Trigger concurrent catalog reads while running `saveProduct` / `saveSettings` and verify stale values do not persist.
   - Verify `placeOrder` still rejects tampered prices, rejects missing/inactive items explicitly, prevents duplicate orders with identical idempotency keys, and completes `after(() => sendOrderPurchase)` cleanly.
4. **Realistic Mixed k6 Benchmark (50 → 100 → 200 → 500 VUs):**
   - Target canonical localized URLs (`/fr`, `/ar`, `/fr/produits`, `/fr/produits?cat=culasse&page=2`, `/fr/produits/<slug>`, `/api/search?lang=fr&q=majesty`) **and** separately measure unlocalized `/` → `/fr` redirects so 307s do not distort SSR percentiles.
   - Enforce `http_req_duration: ['p(95)<1500']`, `http_req_failed: ['rate<0.01']`, and monitor `docker stats` (`app` CPU/RAM, `db` CPU/RAM) plus PostgreSQL `pg_stat_activity` / slow-query logs during the run.
