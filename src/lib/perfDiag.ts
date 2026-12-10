import "server-only";
import diagnosticsChannel from "node:diagnostics_channel";
import { readdir, readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  monitorEventLoopDelay,
  performance,
  type EventLoopUtilization,
} from "node:perf_hooks";

export type CacheName = "catalogFacets" | "featuredProducts" | "shopSettings";
export type CacheEventKind = "hit" | "miss" | "coalesced" | "invalidate";

type MetricWindow = {
  count: number;
  slowCount: number;
  sumMs: number;
  maxMs: number;
  samples: number[];
};

type RouteEntry = {
  window: MetricWindow;
  r3xx: number;
  r4xx: number;
  r5xx: number;
  gzip: number;
  rsc: number;
};

type RequestMeta = {
  startMs: number;
  route: string;
  isRsc: boolean;
  finished: boolean;
};

export type ProcStatSample = {
  pid: number;
  comm: string;
  utime: number;
  stime: number;
  threads: number;
};

type CacheCounters = Record<CacheEventKind, number>;

type HttpChannelMessage = {
  request?: IncomingMessage;
  response?: ServerResponse;
};

type DiagState = {
  started: boolean;
  flushing: boolean;
  timer: ReturnType<typeof setInterval> | null;
  eld: ReturnType<typeof monitorEventLoopDelay> | null;
  prevElu: EventLoopUtilization;
  prevCpu: NodeJS.CpuUsage;
  prevFlushHrMs: number;
  prevPidTicks: Map<number, number>;
  prevTidTicks: Map<number, number>;
  startSub: ((message: unknown) => void) | null;
  finishSub: ((message: unknown) => void) | null;
  reqMeta: WeakMap<object, RequestMeta>;
  httpInFlight: number;
  httpMaxInFlight: number;
  httpAborted: number;
  httpSummary: {
    total: number;
    s2xx: number;
    s3xx: number;
    s4xx: number;
    s5xx: number;
    rscRequests: number;
    htmlResponses: number;
    gzippedResponses: number;
    uncompressedResponses: number;
    nextCacheHit: number;
    nextCacheStale: number;
    nextCacheMiss: number;
    nextDynamicNoStore: number;
  };
  routes: Map<string, RouteEntry>;
  redirects: Map<string, number>;
  dbInFlight: number;
  dbMaxInFlight: number;
  dbPoolTimeouts: number;
  dbEngineWarnings: number;
  dbEngineErrors: number;
  dbSqlWindow: MetricWindow;
  dbAllOpWindow: MetricWindow;
  dbOps: Map<string, MetricWindow>;
  slowSqlShapes: Map<string, MetricWindow>;
  caches: Record<CacheName, CacheCounters>;
  requestErrors: Map<string, number>;
};

const MAX_SAMPLES = 2000;
const MAX_ROUTE_KEYS = 40;
const MAX_REDIRECT_KEYS = 20;
const MAX_DB_OP_KEYS = 40;
const MAX_SLOW_SQL_KEYS = 25;
const MAX_ERROR_KEYS = 20;
const MAX_PROC_ENTRIES = 64;
const LINUX_CLK_TCK = 100;

const globalForDiag = globalThis as unknown as { __topjointPerfDiag?: DiagState };

function parseIntClamped(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function isPerfDiagEnabled(): boolean {
  return process.env.PERF_DIAG === "1";
}

function getDiagConfig() {
  return {
    intervalMs: parseIntClamped(process.env.PERF_DIAG_INTERVAL_MS, 10_000, 2_000, 300_000),
    slowDbMs: parseIntClamped(process.env.PERF_DIAG_SLOW_DB_MS, 50, 5, 10_000),
    slowRouteMs: parseIntClamped(process.env.PERF_DIAG_SLOW_ROUTE_MS, 500, 50, 30_000),
  };
}

function createWindow(): MetricWindow {
  return { count: 0, slowCount: 0, sumMs: 0, maxMs: 0, samples: [] };
}

function createCacheCounters(): CacheCounters {
  return { hit: 0, miss: 0, coalesced: 0, invalidate: 0 };
}

function createFreshHttpSummary() {
  return {
    total: 0,
    s2xx: 0,
    s3xx: 0,
    s4xx: 0,
    s5xx: 0,
    rscRequests: 0,
    htmlResponses: 0,
    gzippedResponses: 0,
    uncompressedResponses: 0,
    nextCacheHit: 0,
    nextCacheStale: 0,
    nextCacheMiss: 0,
    nextDynamicNoStore: 0,
  };
}

function getState(): DiagState {
  if (!globalForDiag.__topjointPerfDiag) {
    globalForDiag.__topjointPerfDiag = {
      started: false,
      flushing: false,
      timer: null,
      eld: null,
      prevElu: performance.eventLoopUtilization(),
      prevCpu: process.cpuUsage(),
      prevFlushHrMs: performance.now(),
      prevPidTicks: new Map(),
      prevTidTicks: new Map(),
      startSub: null,
      finishSub: null,
      reqMeta: new WeakMap(),
      httpInFlight: 0,
      httpMaxInFlight: 0,
      httpAborted: 0,
      httpSummary: createFreshHttpSummary(),
      routes: new Map(),
      redirects: new Map(),
      dbInFlight: 0,
      dbMaxInFlight: 0,
      dbPoolTimeouts: 0,
      dbEngineWarnings: 0,
      dbEngineErrors: 0,
      dbSqlWindow: createWindow(),
      dbAllOpWindow: createWindow(),
      dbOps: new Map(),
      slowSqlShapes: new Map(),
      caches: {
        catalogFacets: createCacheCounters(),
        featuredProducts: createCacheCounters(),
        shopSettings: createCacheCounters(),
      },
      requestErrors: new Map(),
    };
  }
  return globalForDiag.__topjointPerfDiag;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function recordSample(w: MetricWindow, durMs: number, slowThresholdMs: number): void {
  w.count += 1;
  w.sumMs += durMs;
  if (durMs > w.maxMs) w.maxMs = durMs;
  if (durMs >= slowThresholdMs) w.slowCount += 1;
  if (w.samples.length < MAX_SAMPLES) {
    w.samples.push(durMs);
  } else {
    const slot = Math.floor(Math.random() * w.count);
    if (slot < MAX_SAMPLES) w.samples[slot] = durMs;
  }
}

function summarizeWindow(w: MetricWindow) {
  if (w.count === 0) {
    return { count: 0, slow: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  }
  const sorted = w.samples.slice().sort((a, b) => a - b);
  const p50 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.5))] ?? 0;
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;
  return {
    count: w.count,
    slow: w.slowCount,
    avgMs: round1(w.sumMs / w.count),
    p50Ms: round1(p50),
    p95Ms: round1(p95),
    maxMs: round1(w.maxMs),
  };
}

/** Normalizes paths to fixed route templates without retaining query parameter values, slugs, or numeric IDs. */
export function normalizeRouteKey(method: string, rawUrl: string | undefined): string {
  let pathname = "/";
  let hasQ = false;
  let hasFilterParams = false;

  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl, "http://localhost");
      pathname = parsed.pathname || "/";
      hasQ = parsed.searchParams.has("q") && (parsed.searchParams.get("q") ?? "").trim().length > 0;
      for (const key of parsed.searchParams.keys()) {
        if (key !== "_rsc") {
          hasFilterParams = true;
          break;
        }
      }
    } catch {
      pathname = (rawUrl.split("?")[0] ?? "/").slice(0, 120) || "/";
    }
  }

  const trimmed = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const parts = trimmed.split("/").filter(Boolean);
  let normalized = "/";

  if (parts.length === 0) {
    normalized = "/";
  } else if (parts[0] === "produits" && parts.length === 1) {
    normalized = "/produits";
  } else if (parts[0] === "fr" || parts[0] === "ar") {
    if (parts.length === 1) {
      normalized = "/[lang]";
    } else if (parts[1] === "produits") {
      if (parts.length === 2) {
        normalized = hasQ ? "/[lang]/produits?q" : hasFilterParams ? "/[lang]/produits?filtered" : "/[lang]/produits";
      } else {
        normalized = "/[lang]/produits/[slug]";
      }
    } else if (parts[1] === "commande") {
      normalized = "/[lang]/commande";
    } else if (parts[1] === "confidentialite") {
      normalized = "/[lang]/confidentialite";
    } else {
      normalized = "/[lang]/other";
    }
  } else if (parts[0] === "api") {
    if (parts[1] === "search") normalized = "/api/search";
    else if (parts[1] === "health") normalized = "/api/health";
    else if (parts[1] === "meta" && parts[2] === "event") normalized = "/api/meta/event";
    else if (parts[1] === "uploads") normalized = "/api/uploads/[name]";
    else if (parts[1] === "admin" && parts[2] === "files") normalized = "/api/admin/files/[name]";
    else normalized = "/api/other";
  } else if (parts[0] === "_next") {
    normalized = parts[1] === "static" ? "/_next/static/*" : "/_next/other";
  } else if (parts[0] === "products") {
    normalized = "/products/*";
  } else if (parts[0] === "fonts") {
    normalized = "/fonts/*";
  } else if (parts[0] === "admin") {
    const collapsed = parts.slice(0, 5).map((seg) => (/^\d+$/.test(seg) ? "[id]" : seg));
    normalized = `/${collapsed.join("/")}`;
  } else if (
    trimmed === "/sitemap.xml" ||
    trimmed === "/robots.txt" ||
    trimmed === "/llms.txt" ||
    trimmed === "/hero.jpg" ||
    trimmed === "/icon.svg" ||
    trimmed === "/apple-icon.png" ||
    trimmed === "/manifest.webmanifest"
  ) {
    normalized = trimmed;
  } else {
    normalized = "/other";
  }

  return method ? `${method.toUpperCase()} ${normalized}` : normalized;
}

/** Extracts a structural SQL shape without any literal strings, numbers, params, or PII. */
export function sanitizeSqlShape(rawSql: string): string {
  const upper = rawSql.replace(/\s+/g, " ").trim();
  if (!upper) return "SQL";
  const verbMatch = upper.match(/^(SELECT|INSERT|UPDATE|DELETE|BEGIN|COMMIT|ROLLBACK)\b/i);
  const verb = verbMatch ? verbMatch[1].toUpperCase() : "SQL";
  if (verb === "BEGIN" || verb === "COMMIT" || verb === "ROLLBACK") return verb;
  if (/^SELECT\s+1\b/i.test(upper)) return "SELECT 1";

  const tableMatch = upper.match(/(?:FROM|INTO|UPDATE)\s+"public"\."([^"]+)"/i) ?? upper.match(/(?:FROM|INTO|UPDATE)\s+"([^"]+)"/i);
  const table = tableMatch ? `"${tableMatch[1]}"` : "unknown";
  const tags: string[] = [];
  if (/\bCOUNT\s*\(/i.test(upper)) tags.push("COUNT");
  if (/\bGROUP\s+BY\b/i.test(upper)) tags.push("GROUP_BY");
  if (/\bJOIN\b/i.test(upper)) tags.push("JOIN");
  if (/\bILIKE\b/i.test(upper)) tags.push("ILIKE");
  if (/\bFOR\s+UPDATE\b/i.test(upper)) tags.push("FOR_UPDATE");
  if (/\bON\s+CONFLICT\b/i.test(upper)) tags.push("ON_CONFLICT");
  return tags.length > 0 ? `${verb} ${table} [${tags.join(",")}]` : `${verb} ${table}`;
}

/** Parses Linux /proc/<pid>/stat or /proc/self/task/<tid>/stat content. */
export function parseProcStat(raw: string, id = 0): ProcStatSample | null {
  const openParen = raw.indexOf("(");
  const closeParen = raw.lastIndexOf(")");
  if (openParen < 0 || closeParen <= openParen) return null;

  const pidPart = Number.parseInt(raw.slice(0, openParen).trim(), 10);
  const comm = raw.slice(openParen + 1, closeParen).slice(0, 32);
  const fields = raw.slice(closeParen + 2).trim().split(/\s+/);
  // After "(comm) ": 0=state .. 11=utime, 12=stime .. 17=num_threads
  if (fields.length < 18) return null;

  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  const threads = Number(fields[17]);
  if (!Number.isFinite(utime) || !Number.isFinite(stime) || !Number.isFinite(threads)) return null;

  return {
    pid: Number.isFinite(pidPart) ? pidPart : id,
    comm,
    utime,
    stime,
    threads,
  };
}

async function readLinuxProcEntries(
  baseDir: string,
  prevTicks: Map<number, number>,
  elapsedMs: number,
  captureOnly = false,
): Promise<{ totalCount: number; samples: { id: number; comm: string; threads: number; cpuPct: number | null }[] }> {
  if (process.platform !== "linux") return { totalCount: 0, samples: [] };
  let entries: string[];
  try {
    entries = await readdir(baseDir);
  } catch {
    return { totalCount: 0, samples: [] };
  }

  const numericIds = entries
    .filter((name) => /^\d+$/.test(name))
    .map((name) => Number.parseInt(name, 10))
    .slice(0, MAX_PROC_ENTRIES);

  const parsed = await Promise.all(
    numericIds.map(async (id) => {
      try {
        const raw = await readFile(`${baseDir}/${id}/stat`, "utf8");
        return parseProcStat(raw, id);
      } catch {
        return null;
      }
    }),
  );

  const nextTicks = new Map<number, number>();
  const samples: { id: number; comm: string; threads: number; cpuPct: number | null }[] = [];
  const elapsedTicks = Math.max(1e-6, (elapsedMs / 1000) * LINUX_CLK_TCK);

  for (const item of parsed) {
    if (!item) continue;
    const totalTicks = item.utime + item.stime;
    nextTicks.set(item.pid, totalTicks);
    if (!captureOnly) {
      const prev = prevTicks.get(item.pid);
      const cpuPct = prev !== undefined && totalTicks >= prev ? round1(((totalTicks - prev) / elapsedTicks) * 100) : null;
      samples.push({ id: item.pid, comm: item.comm, threads: item.threads, cpuPct });
    }
  }

  prevTicks.clear();
  for (const [k, v] of nextTicks) prevTicks.set(k, v);

  samples.sort((a, b) => (b.cpuPct ?? -1) - (a.cpuPct ?? -1));
  return { totalCount: numericIds.length, samples };
}

function getOrCreateRouteEntry(state: DiagState, routeKey: string): RouteEntry {
  let entry = state.routes.get(routeKey);
  if (entry) return entry;
  if (state.routes.size >= MAX_ROUTE_KEYS) {
    const overflow = state.routes.get("OTHER");
    if (overflow) return overflow;
    const created: RouteEntry = { window: createWindow(), r3xx: 0, r4xx: 0, r5xx: 0, gzip: 0, rsc: 0 };
    state.routes.set("OTHER", created);
    return created;
  }
  entry = { window: createWindow(), r3xx: 0, r4xx: 0, r5xx: 0, gzip: 0, rsc: 0 };
  state.routes.set(routeKey, entry);
  return entry;
}

function getOrCreateWindow(map: Map<string, MetricWindow>, key: string, maxKeys: number): MetricWindow {
  let w = map.get(key);
  if (w) return w;
  if (map.size >= maxKeys) {
    const overflow = map.get("OTHER");
    if (overflow) return overflow;
    const created = createWindow();
    map.set("OTHER", created);
    return created;
  }
  w = createWindow();
  map.set(key, w);
  return w;
}

function extractResponseHeaders(res: ServerResponse) {
  let encoding = String(res.getHeader("content-encoding") ?? "").toLowerCase();
  let contentType = String(res.getHeader("content-type") ?? "").toLowerCase();
  let nextCache = String(res.getHeader("x-nextjs-cache") ?? "").toUpperCase();
  let cacheControl = String(res.getHeader("cache-control") ?? "").toLowerCase();
  const rawLoc = res.getHeader("location");
  let location = typeof rawLoc === "string" ? rawLoc : Array.isArray(rawLoc) ? (rawLoc[0] ?? "") : "";

  const rawHeader = (res as unknown as { _header?: unknown })._header;
  if (typeof rawHeader === "string" && rawHeader.length > 0 && (!encoding || !contentType || !nextCache || !cacheControl || !location)) {
    const lines = rawHeader.split("\r\n");
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line) break;
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      const name = line.slice(0, colon).trim().toLowerCase();
      const val = line.slice(colon + 1).trim();
      if (name === "content-encoding" && !encoding) encoding = val.toLowerCase();
      else if (name === "content-type" && !contentType) contentType = val.toLowerCase();
      else if (name === "x-nextjs-cache" && !nextCache) nextCache = val.toUpperCase();
      else if (name === "cache-control" && !cacheControl) cacheControl = val.toLowerCase();
      else if (name === "location" && !location) location = val;
    }
  }
  return { encoding, contentType, nextCache, cacheControl, location };
}

function attachHttpChannel(state: DiagState) {
  if (state.startSub && state.finishSub) return;

  const onStart = (raw: unknown) => {
    const msg = raw as HttpChannelMessage | undefined;
    const req = msg?.request;
    const res = msg?.response;
    if (!req || !res) return;

    const headers = req.headers;
    const isRsc =
      headers?.rsc === "1" ||
      Boolean(headers?.["next-router-prefetch"]) ||
      Boolean(headers?.["next-router-segment-prefetch"]) ||
      Boolean(req.url?.includes("_rsc="));
    const route = normalizeRouteKey(req.method ?? "GET", req.url);

    const meta: RequestMeta = {
      startMs: performance.now(),
      route,
      isRsc,
      finished: false,
    };
    state.reqMeta.set(req, meta);
    state.httpInFlight += 1;
    if (state.httpInFlight > state.httpMaxInFlight) state.httpMaxInFlight = state.httpInFlight;

    res.once("close", () => {
      if (!meta.finished) {
        meta.finished = true;
        state.httpInFlight = Math.max(0, state.httpInFlight - 1);
        state.httpAborted += 1;
      }
    });
  };

  const onFinish = (raw: unknown) => {
    const msg = raw as HttpChannelMessage | undefined;
    const req = msg?.request;
    const res = msg?.response;
    if (!req || !res) return;

    const meta = state.reqMeta.get(req);
    if (!meta || meta.finished) return;
    meta.finished = true;
    state.httpInFlight = Math.max(0, state.httpInFlight - 1);

    const durMs = Math.max(0, performance.now() - meta.startMs);
    const { slowRouteMs } = getDiagConfig();
    const status = res.statusCode || 0;
    const { encoding, contentType, nextCache, cacheControl, location } = extractResponseHeaders(res);
    const isGzip = encoding.includes("gzip");

    state.httpSummary.total += 1;
    if (status >= 200 && status < 300) state.httpSummary.s2xx += 1;
    else if (status >= 300 && status < 400) state.httpSummary.s3xx += 1;
    else if (status >= 400 && status < 500) state.httpSummary.s4xx += 1;
    else if (status >= 500) state.httpSummary.s5xx += 1;

    if (meta.isRsc) state.httpSummary.rscRequests += 1;
    if (contentType.includes("text/html")) state.httpSummary.htmlResponses += 1;
    if (isGzip) state.httpSummary.gzippedResponses += 1;
    else state.httpSummary.uncompressedResponses += 1;

    if (nextCache === "HIT") state.httpSummary.nextCacheHit += 1;
    else if (nextCache === "STALE") state.httpSummary.nextCacheStale += 1;
    else if (nextCache === "MISS" || nextCache === "REVALIDATED") state.httpSummary.nextCacheMiss += 1;
    else if (cacheControl.includes("no-store")) state.httpSummary.nextDynamicNoStore += 1;

    if (status >= 300 && status < 400) {
      const target = normalizeRouteKey("", location);
      const redirectKey = `${meta.route} -> ${target}`;
      if (state.redirects.has(redirectKey) || state.redirects.size < MAX_REDIRECT_KEYS) {
        state.redirects.set(redirectKey, (state.redirects.get(redirectKey) ?? 0) + 1);
      }
    }

    const entry = getOrCreateRouteEntry(state, meta.route);
    recordSample(entry.window, durMs, slowRouteMs);
    if (status >= 300 && status < 400) entry.r3xx += 1;
    else if (status >= 400 && status < 500) entry.r4xx += 1;
    else if (status >= 500) entry.r5xx += 1;
    if (isGzip) entry.gzip += 1;
    if (meta.isRsc) entry.rsc += 1;
  };

  diagnosticsChannel.subscribe("http.server.request.start", onStart);
  diagnosticsChannel.subscribe("http.server.response.finish", onFinish);
  state.startSub = onStart;
  state.finishSub = onFinish;
}

export function recordDbSqlQuery(rawQuery: string, durationMs: number): void {
  if (!isPerfDiagEnabled()) return;
  const state = getState();
  const { slowDbMs } = getDiagConfig();
  recordSample(state.dbSqlWindow, durationMs, slowDbMs);
  if (durationMs >= slowDbMs) {
    const shape = sanitizeSqlShape(rawQuery);
    const w = getOrCreateWindow(state.slowSqlShapes, shape, MAX_SLOW_SQL_KEYS);
    recordSample(w, durationMs, slowDbMs);
  }
}

export function recordDbOpStart(): void {
  if (!isPerfDiagEnabled()) return;
  const state = getState();
  state.dbInFlight += 1;
  if (state.dbInFlight > state.dbMaxInFlight) state.dbMaxInFlight = state.dbInFlight;
}

export function recordDbOpEnd(opKey: string, durationMs: number): void {
  if (!isPerfDiagEnabled()) return;
  const state = getState();
  state.dbInFlight = Math.max(0, state.dbInFlight - 1);
  const { slowDbMs } = getDiagConfig();
  recordSample(state.dbAllOpWindow, durationMs, slowDbMs);
  const w = getOrCreateWindow(state.dbOps, opKey, MAX_DB_OP_KEYS);
  recordSample(w, durationMs, slowDbMs);
}

export function recordDbPoolTimeout(): void {
  if (!isPerfDiagEnabled()) return;
  getState().dbPoolTimeouts += 1;
}

export function recordDbEngineEvent(level: "warn" | "error", message: string): void {
  if (!isPerfDiagEnabled()) return;
  const state = getState();
  if (level === "warn") state.dbEngineWarnings += 1;
  else state.dbEngineErrors += 1;
  if (/connection pool|timed out fetching a new connection/i.test(message)) {
    state.dbPoolTimeouts += 1;
  }
}

export function recordCacheEvent(cacheName: CacheName, event: CacheEventKind): void {
  if (!isPerfDiagEnabled()) return;
  getState().caches[cacheName][event] += 1;
}

export function recordRequestError(routePath: string, routeType: string, errorCode: string): void {
  if (!isPerfDiagEnabled()) return;
  const state = getState();
  const key = `${routeType}:${routePath}:${errorCode}`.slice(0, 120);
  if (state.requestErrors.has(key) || state.requestErrors.size < MAX_ERROR_KEYS) {
    state.requestErrors.set(key, (state.requestErrors.get(key) ?? 0) + 1);
  }
}

export async function flushPerfDiag() {
  const state = getState();
  if (state.flushing) return null;
  state.flushing = true;

  try {
    const nowHr = performance.now();
    const elapsedMs = Math.max(1, nowHr - state.prevFlushHrMs);
    state.prevFlushHrMs = nowHr;

    const cpuDelta = process.cpuUsage(state.prevCpu);
    state.prevCpu = process.cpuUsage();
    const userPct = round1(((cpuDelta.user / 1000) / elapsedMs) * 100);
    const sysPct = round1(((cpuDelta.system / 1000) / elapsedMs) * 100);

    const eluDelta = performance.eventLoopUtilization(state.prevElu);
    state.prevElu = performance.eventLoopUtilization();

    const eld = state.eld;
    const delayMs =
      eld && eld.count > 0
        ? {
            min: round2(Math.max(0, eld.min) / 1e6),
            mean: round2(Math.max(0, eld.mean) / 1e6),
            p50: round2(Math.max(0, eld.percentile(50)) / 1e6),
            p95: round2(Math.max(0, eld.percentile(95)) / 1e6),
            p99: round2(Math.max(0, eld.percentile(99)) / 1e6),
            max: round2(Math.max(0, eld.max) / 1e6),
          }
        : { min: 0, mean: 0, p50: 0, p95: 0, p99: 0, max: 0 };
    eld?.reset();

    const memRaw = process.memoryUsage();
    const [procList, threadList] = await Promise.all([
      readLinuxProcEntries("/proc", state.prevPidTicks, elapsedMs),
      readLinuxProcEntries("/proc/self/task", state.prevTidTicks, elapsedMs),
    ]);

    const httpSummary = state.httpSummary;
    const httpMaxInFlight = state.httpMaxInFlight;
    const httpAborted = state.httpAborted;
    state.httpSummary = createFreshHttpSummary();
    state.httpMaxInFlight = state.httpInFlight;
    state.httpAborted = 0;

    const routesSnapshot = Array.from(state.routes.entries())
      .map(([route, entry]) => ({
        route,
        ...summarizeWindow(entry.window),
        r3xx: entry.r3xx,
        r4xx: entry.r4xx,
        r5xx: entry.r5xx,
        gzip: entry.gzip,
        rsc: entry.rsc,
      }))
      .sort((a, b) => b.p95Ms - a.p95Ms || b.count - a.count)
      .slice(0, 15);
    state.routes.clear();

    const redirectsSnapshot = Object.fromEntries(state.redirects.entries());
    state.redirects.clear();

    const dbSqlSummary = summarizeWindow(state.dbSqlWindow);
    const dbAllOpSummary = summarizeWindow(state.dbAllOpWindow);
    const dbMaxInFlight = state.dbMaxInFlight;
    const dbPoolTimeouts = state.dbPoolTimeouts;
    const dbEngineWarnings = state.dbEngineWarnings;
    const dbEngineErrors = state.dbEngineErrors;
    state.dbSqlWindow = createWindow();
    state.dbAllOpWindow = createWindow();
    state.dbMaxInFlight = state.dbInFlight;
    state.dbPoolTimeouts = 0;
    state.dbEngineWarnings = 0;
    state.dbEngineErrors = 0;

    const topDbOps = Array.from(state.dbOps.entries())
      .map(([op, w]) => ({ op, ...summarizeWindow(w) }))
      .sort((a, b) => b.p95Ms - a.p95Ms || b.count - a.count)
      .slice(0, 10);
    state.dbOps.clear();

    const slowSqlShapes = Array.from(state.slowSqlShapes.entries())
      .map(([shape, w]) => ({ shape, ...summarizeWindow(w) }))
      .sort((a, b) => b.maxMs - a.maxMs || b.count - a.count)
      .slice(0, 10);
    state.slowSqlShapes.clear();

    const cachesSnapshot = state.caches;
    state.caches = {
      catalogFacets: createCacheCounters(),
      featuredProducts: createCacheCounters(),
      shopSettings: createCacheCounters(),
    };

    const requestErrorsSnapshot = Object.fromEntries(state.requestErrors.entries());
    state.requestErrors.clear();

    const mainThread = threadList.samples.find((t) => t.id === process.pid);

    const payload = {
      ts: new Date().toISOString(),
      pid: process.pid,
      platform: process.platform,
      windowMs: Math.round(elapsedMs),
      cpu: { userPct, sysPct, totalPct: round1(userPct + sysPct) },
      eventLoop: {
        eluPct: round2(eluDelta.utilization * 100),
        activeMs: round1(eluDelta.active),
        idleMs: round1(eluDelta.idle),
        delayMs,
      },
      memMiB: {
        rss: round1(memRaw.rss / (1024 * 1024)),
        heapUsed: round1(memRaw.heapUsed / (1024 * 1024)),
        heapTotal: round1(memRaw.heapTotal / (1024 * 1024)),
        external: round1(memRaw.external / (1024 * 1024)),
      },
      ...(process.platform === "linux" && {
        containerProcesses: {
          count: procList.totalCount,
          top: procList.samples.slice(0, 8),
        },
        nodeThreads: {
          count: threadList.totalCount,
          mainThreadCpuPct: mainThread?.cpuPct ?? null,
          top: threadList.samples.slice(0, 8),
        },
      }),
      http: {
        rps: round2(httpSummary.total / (elapsedMs / 1000)),
        inFlight: state.httpInFlight,
        maxInFlight: httpMaxInFlight,
        aborted: httpAborted,
        ...httpSummary,
        redirects: redirectsSnapshot,
        routes: routesSnapshot,
      },
      db: {
        inFlight: state.dbInFlight,
        maxInFlight: dbMaxInFlight,
        poolTimeouts: dbPoolTimeouts,
        engineWarnings: dbEngineWarnings,
        engineErrors: dbEngineErrors,
        sql: dbSqlSummary,
        prismaOps: dbAllOpSummary,
        estimatedPoolOrLoopWaitMs: round1(Math.max(0, dbAllOpSummary.p95Ms - dbSqlSummary.p95Ms)),
        topOps: topDbOps,
        slowSql: slowSqlShapes,
      },
      caches: cachesSnapshot,
      ...(Object.keys(requestErrorsSnapshot).length > 0 && { requestErrors: requestErrorsSnapshot }),
    };

    console.info(`[perf-diag] ${JSON.stringify(payload)}`);
    return payload;
  } finally {
    state.flushing = false;
  }
}

export function startPerfDiag(): void {
  if (!isPerfDiagEnabled()) return;
  const state = getState();
  if (state.started) return;

  const cfg = getDiagConfig();
  state.started = true;
  state.prevElu = performance.eventLoopUtilization();
  state.prevCpu = process.cpuUsage();
  state.prevFlushHrMs = performance.now();

  const eld = monitorEventLoopDelay({ resolution: 20 });
  eld.enable();
  state.eld = eld;

  attachHttpChannel(state);

  if (process.platform === "linux") {
    void readLinuxProcEntries("/proc", state.prevPidTicks, 1, true);
    void readLinuxProcEntries("/proc/self/task", state.prevTidTicks, 1, true);
  }

  state.timer = setInterval(() => {
    void flushPerfDiag();
  }, cfg.intervalMs);
  state.timer.unref();

  console.info(
    `[perf-diag] ${JSON.stringify({
      event: "started",
      pid: process.pid,
      platform: process.platform,
      intervalMs: cfg.intervalMs,
      slowDbMs: cfg.slowDbMs,
      slowRouteMs: cfg.slowRouteMs,
    })}`,
  );
}

export function stopPerfDiag(): void {
  const state = globalForDiag.__topjointPerfDiag;
  if (!state) return;
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }
  if (state.eld) {
    state.eld.disable();
    state.eld = null;
  }
  if (state.startSub) {
    diagnosticsChannel.unsubscribe("http.server.request.start", state.startSub);
    state.startSub = null;
  }
  if (state.finishSub) {
    diagnosticsChannel.unsubscribe("http.server.response.finish", state.finishSub);
    state.finishSub = null;
  }
  state.started = false;
}
