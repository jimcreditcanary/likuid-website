/**
 * Limits for POST /api/subscribe.
 *
 * Caps are per email address and per client IP, counted in two places:
 *   - Vercel's Runtime Cache, shared by every instance in a region. Functions
 *     already have this; it is not a separate account or a paid add-on. The
 *     client below speaks that cache's HTTP API when Vercel sets
 *     RUNTIME_CACHE_ENDPOINT, or uses the request context cache when the
 *     runtime provides one. This repo stays dependency-free on purpose.
 *   - A process-local bucket, so a cache outage still limits a warm instance.
 *
 * A genuine enquiry is one request. The same address can be retried a few
 * times, and one office or event network can submit many different addresses.
 * There is no site-wide cap: an attacker could fill that and block real
 * signups. A rejected attempt is not counted.
 *
 * The cache key is a hash. The stored value is only timestamps.
 */

const crypto = require("crypto");

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const LIMITS = {
  emailPerHour: 3,
  emailPerDay: 5,
  ipPerHour: 30,
  ipPerDay: 100,
};

const CACHE_STATE = "x-vercel-cache-state";
const CACHE_TTL = "x-vercel-revalidate";
const REQUEST_CONTEXT = Symbol.for("@vercel/request-context");
const CACHE_TIMEOUT_MS = 500;

function createMemoryStore() {
  const buckets = new Map();
  return {
    async get(key) {
      const row = buckets.get(key);
      if (!row) return null;
      if (row.exp <= Date.now()) {
        buckets.delete(key);
        return null;
      }
      return row.value;
    },
    async set(key, value, opts) {
      const ttlSec = opts && opts.ttl ? opts.ttl : 3600;
      buckets.set(key, { value: { t: value.t.slice() }, exp: Date.now() + ttlSec * 1000 });
    },
  };
}

const defaultLocalStore = createMemoryStore();
const memoryShared = createMemoryStore();
let warned = false;

function warnOnce(message) {
  if (warned) return;
  warned = true;
  console.warn(message);
}

function cacheKey(key) {
  return "likuid-subscribe$" + hash(key);
}

function httpCache(endpoint, headers) {
  return {
    async get(key) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), CACHE_TIMEOUT_MS);
      try {
        const res = await fetch(endpoint + cacheKey(key), { method: "GET", headers, signal: controller.signal });
        if (res.status === 404) return null;
        if (res.status !== 200) throw new Error("runtime cache get failed");
        if (res.headers.get(CACHE_STATE) !== "fresh") {
          if (res.body && typeof res.body.cancel === "function") await res.body.cancel();
          return null;
        }
        return await res.json();
      } finally {
        clearTimeout(timer);
      }
    },
    async set(key, value, opts) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), CACHE_TIMEOUT_MS);
      try {
        const extra = { ...headers };
        if (opts && opts.ttl) extra[CACHE_TTL] = String(opts.ttl);
        const res = await fetch(endpoint + cacheKey(key), {
          method: "POST",
          headers: extra,
          body: JSON.stringify(value),
          signal: controller.signal,
        });
        if (res.status !== 200) throw new Error("runtime cache set failed");
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function wrapContextCache(cache) {
  return {
    async get(key) { return cache.get(cacheKey(key)); },
    async set(key, value, opts) { return cache.set(cacheKey(key), value, opts); },
  };
}

/** Shared store for this process. Inject `store` in tests to skip this. */
function openSharedStore() {
  try {
    const holder = globalThis[REQUEST_CONTEXT];
    const ctx = holder && typeof holder.get === "function" ? holder.get() : null;
    if (ctx && ctx.cache && typeof ctx.cache.get === "function") return wrapContextCache(ctx.cache);
  } catch (err) {
    warnOnce("subscribe rate limit could not read the request cache");
  }
  const endpoint = process.env.RUNTIME_CACHE_ENDPOINT;
  const rawHeaders = process.env.RUNTIME_CACHE_HEADERS;
  if (endpoint && rawHeaders) {
    try {
      const headers = JSON.parse(rawHeaders);
      if (headers && typeof headers === "object") return httpCache(endpoint, headers);
    } catch (err) {
      warnOnce("subscribe rate limit ignored malformed runtime cache headers");
    }
  }
  return memoryShared;
}

function hash(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function header(req, name) {
  const headers = req && req.headers;
  if (!headers) return "";
  if (typeof headers.get === "function") {
    const value = headers.get(name);
    return value == null ? "" : String(value);
  }
  const want = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === want) {
      const value = headers[key];
      if (Array.isArray(value)) return value[0] == null ? "" : String(value[0]);
      return value == null ? "" : String(value);
    }
  }
  return "";
}

/** Platform IP. x-real-ip is set by Vercel and wins over forwarding headers. */
function clientIp(req) {
  const real = header(req, "x-real-ip").trim();
  if (real) return real.slice(0, 80);
  const vercel = header(req, "x-vercel-forwarded-for").split(",")[0].trim();
  if (vercel) return vercel.slice(0, 80);
  const forwarded = header(req, "x-forwarded-for").split(",").map((part) => part.trim()).filter(Boolean);
  if (forwarded.length) return forwarded[forwarded.length - 1].slice(0, 80);
  return "";
}

function bucketsFor({ ip, email, limits }) {
  const out = [];
  const address = (email || "").trim().toLowerCase();
  if (address) {
    const id = hash("email:" + address);
    out.push({ key: "eh:" + id, limit: limits.emailPerHour, windowMs: HOUR, kind: "email-hour" });
    out.push({ key: "ed:" + id, limit: limits.emailPerDay, windowMs: DAY, kind: "email-day" });
  }
  if (ip) {
    const id = hash("ip:" + ip);
    out.push({ key: "ih:" + id, limit: limits.ipPerHour, windowMs: HOUR, kind: "ip-hour" });
    out.push({ key: "id:" + id, limit: limits.ipPerDay, windowMs: DAY, kind: "ip-day" });
  }
  return out;
}

function fresh(raw, now, windowMs) {
  const stamps = raw && Array.isArray(raw.t) ? raw.t : [];
  return stamps.filter((ts) => typeof ts === "number" && now - ts >= 0 && now - ts < windowMs);
}

async function snapshot(store, buckets, now) {
  const snaps = [];
  for (const bucket of buckets) {
    const raw = await store.get(bucket.key);
    snaps.push({ ...bucket, t: fresh(raw, now, bucket.windowMs) });
  }
  return snaps;
}

function denial(snaps, now) {
  for (const snap of snaps) {
    if (snap.t.length >= snap.limit) {
      const oldest = Math.min(...snap.t);
      return {
        ok: false,
        kind: snap.kind,
        retryAfterSec: Math.max(1, Math.ceil((snap.windowMs - (now - oldest)) / 1000)),
      };
    }
  }
  return null;
}

async function record(store, snaps, now) {
  for (const snap of snaps) {
    await store.set(snap.key, { t: snap.t.concat(now) }, {
      ttl: Math.ceil(snap.windowMs / 1000),
      name: "subscribe-rate",
    });
  }
}

async function decide(opts) {
  const now = opts.now == null ? Date.now() : opts.now;
  const limits = opts.limits || LIMITS;
  const buckets = bucketsFor({ ip: (opts.ip || "").trim(), email: opts.email || "", limits });
  if (!buckets.length) return { ok: true };

  const shared = opts.store || openSharedStore();
  const local = opts.localStore || defaultLocalStore;
  let sharedSnaps = null;

  try {
    sharedSnaps = await snapshot(shared, buckets, now);
  } catch (err) {
    sharedSnaps = null;
    warnOnce("subscribe rate limit store unavailable; using this instance only");
  }

  if (sharedSnaps) {
    const blocked = denial(sharedSnaps, now);
    if (blocked) return blocked;
  }

  let localSnaps = null;
  try {
    localSnaps = await snapshot(local, buckets, now);
  } catch (err) {
    localSnaps = null;
    if (!sharedSnaps) return { ok: true, degraded: true };
  }

  if (localSnaps) {
    const blocked = denial(localSnaps, now);
    if (blocked) return blocked;
  }

  try {
    if (localSnaps) await record(local, localSnaps, now);
  } catch (err) {
    warnOnce("subscribe rate limit could not update the local bucket");
  }
  if (sharedSnaps) {
    try {
      await record(shared, sharedSnaps, now);
    } catch (err) {
      warnOnce("subscribe rate limit could not update the shared bucket");
    }
  }
  return { ok: true, degraded: !sharedSnaps };
}

async function enforceSubscribeLimit(opts) {
  try {
    return await decide(opts || {});
  } catch (err) {
    warnOnce("subscribe rate limit failed open");
    return { ok: true, degraded: true };
  }
}

module.exports = { LIMITS, clientIp, enforceSubscribeLimit };
