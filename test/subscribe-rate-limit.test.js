/**
 * /api/subscribe must not email or create a CRM lead without a limit.
 * Run: node --test ./test/*.test.js
 */
const { describe, test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function memoryStore() {
  const data = new Map();
  return {
    data,
    async get(key) { return data.has(key) ? data.get(key) : null; },
    async set(key, value) { data.set(key, JSON.parse(JSON.stringify(value))); },
  };
}

function limits(over) {
  return { emailPerHour: 3, emailPerDay: 5, ipPerHour: 30, ipPerDay: 100, ...over };
}

test("clientIp trusts x-real-ip ahead of a caller-supplied forwarding header", async () => {
  const { clientIp } = require("../api/_ratelimit.js");
  const req = { headers: { "x-forwarded-for": "1.2.3.4, 5.6.7.8", "x-real-ip": "203.0.113.9" } };
  assert.equal(clientIp(req), "203.0.113.9");
  assert.equal(clientIp({ headers: { "X-Vercel-Forwarded-For": "198.51.100.4, 10.0.0.1" } }), "198.51.100.4");
  assert.equal(clientIp({ headers: { "x-forwarded-for": "1.1.1.1, 198.51.100.20" } }), "198.51.100.20");
  assert.equal(clientIp({ headers: {} }), "");
});

test("the same address is limited, and a different address is not", async () => {
  const { enforceSubscribeLimit } = require("../api/_ratelimit.js");
  const store = memoryStore();
  const opts = { ip: "203.0.113.10", store, localStore: memoryStore(), limits: limits({ emailPerHour: 2, emailPerDay: 5 }), now: 1_000 };
  assert.equal((await enforceSubscribeLimit({ ...opts, email: "Ada@Example.com" })).ok, true);
  assert.equal((await enforceSubscribeLimit({ ...opts, email: "ada@example.com" })).ok, true);
  const blocked = await enforceSubscribeLimit({ ...opts, email: "ada@example.com" });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.retryAfterSec >= 1, true);
  // The rejected attempt must not be stored, or the next hour would still be full.
  const lengths = [...store.data.values()].map((v) => v.t.length);
  assert.deepEqual(lengths.sort(), [2, 2, 2, 2]);
  assert.equal((await enforceSubscribeLimit({ ...opts, email: "other@example.com" })).ok, true);
});

test("an hour window opening does not lift the daily cap", async () => {
  const { enforceSubscribeLimit } = require("../api/_ratelimit.js");
  const store = memoryStore();
  const base = { email: "ada@example.com", ip: "203.0.113.11", store, localStore: memoryStore(), limits: limits({ emailPerHour: 1, emailPerDay: 2 }) };
  assert.equal((await enforceSubscribeLimit({ ...base, now: 0 })).ok, true);
  assert.equal((await enforceSubscribeLimit({ ...base, now: 1 })).ok, false);
  assert.equal((await enforceSubscribeLimit({ ...base, now: HOUR })).ok, true);
  const day = await enforceSubscribeLimit({ ...base, now: 2 * HOUR });
  assert.equal(day.ok, false);
  assert.equal(day.kind, "email-day");
  assert.equal((await enforceSubscribeLimit({ ...base, now: HOUR + DAY })).ok, true);
});

test("one IP cannot spray a fresh address once its own cap is reached", async () => {
  const { enforceSubscribeLimit } = require("../api/_ratelimit.js");
  const store = memoryStore();
  const base = { ip: "203.0.113.12", store, localStore: memoryStore(), limits: limits({ ipPerHour: 2, emailPerHour: 10, emailPerDay: 10 }), now: 50 };
  assert.equal((await enforceSubscribeLimit({ ...base, email: "a@example.com" })).ok, true);
  assert.equal((await enforceSubscribeLimit({ ...base, email: "b@example.com" })).ok, true);
  const blocked = await enforceSubscribeLimit({ ...base, email: "c@example.com" });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.kind, "ip-hour");
});

test("a shared bucket blocks another instance that has not seen the address", async () => {
  const { enforceSubscribeLimit } = require("../api/_ratelimit.js");
  const shared = memoryStore();
  const cap = limits({ emailPerHour: 1 });
  assert.equal((await enforceSubscribeLimit({ email: "ada@example.com", ip: "203.0.113.13", store: shared, localStore: memoryStore(), limits: cap, now: 10 })).ok, true);
  const otherInstance = await enforceSubscribeLimit({ email: "ada@example.com", ip: "203.0.113.99", store: shared, localStore: memoryStore(), limits: cap, now: 11 });
  assert.equal(otherInstance.ok, false);
  assert.equal(otherInstance.kind, "email-hour");
});

test("a dead shared store still limits this instance and does not throw", async () => {
  const { enforceSubscribeLimit } = require("../api/_ratelimit.js");
  const local = memoryStore();
  const dead = { async get() { throw new Error("cache down"); }, async set() { throw new Error("cache down"); } };
  const cap = limits({ emailPerHour: 1 });
  const base = { email: "ada@example.com", ip: "203.0.113.14", store: dead, localStore: local, limits: cap, now: 5 };
  assert.equal((await enforceSubscribeLimit(base)).ok, true);
  assert.equal((await enforceSubscribeLimit(base)).ok, false);
  await assert.doesNotReject(enforceSubscribeLimit({ ...base, store: dead, localStore: dead, email: "fresh@example.com" }));
  assert.equal((await enforceSubscribeLimit({ ...base, store: dead, localStore: dead, email: "fresh@example.com" })).ok, true);
});

function mockRes() {
  const res = { statusCode: 0, body: null, headers: {}, headersSent: false };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; res.headersSent = true; return res; };
  res.setHeader = (key, value) => { res.headers[key] = value; };
  return res;
}

describe("POST /api/subscribe", { concurrency: false }, () => {
  let calls;
  const realFetch = global.fetch;
  const env = ["POSTMARK_TOKEN", "POSTMARK_FROM_EMAIL", "LEAD_API_KEY", "SENTRY_DSN", "RUNTIME_CACHE_ENDPOINT", "RUNTIME_CACHE_HEADERS"];

  beforeEach(() => {
    calls = [];
    global.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return { ok: true, status: 200, text: async () => "" };
    };
    process.env.POSTMARK_TOKEN = "pm-test";
    process.env.POSTMARK_FROM_EMAIL = "hello@likuid.ai";
    process.env.LEAD_API_KEY = "lead-test";
    delete process.env.SENTRY_DSN;
    delete process.env.RUNTIME_CACHE_ENDPOINT;
    delete process.env.RUNTIME_CACHE_HEADERS;
  });

  afterEach(() => {
    global.fetch = realFetch;
    for (const key of env) delete process.env[key];
  });

  function handler() {
    return require("../api/subscribe.js");
  }

  async function post(email, ip, body) {
    const res = mockRes();
    await handler()({
      method: "POST",
      url: "/api/subscribe",
      headers: { "x-real-ip": ip, "x-forwarded-for": "1.2.3.4" },
      body: { email, company: "Acme", website: "", ...body },
    }, res);
    return res;
  }

  test("a normal enquiry is accepted and the side effects run", async () => {
    const res = await post("new.person@example.com", "203.0.113.40");
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    const urls = calls.map((c) => c.url).sort();
    assert.deepEqual(urls, ["https://api.postmarkapp.com/email", "https://www.veepveep.co.uk/api/leads"]);
  });

  test("the honeypot and an invalid address do not send mail or use up the cap", async () => {
    const ip = "203.0.113.41";
    const honey = await post("honey@example.com", ip, { website: "https://spam.example" });
    assert.equal(honey.statusCode, 200);
    assert.equal(calls.length, 0);
    const bad = await post("not-an-email", ip);
    assert.equal(bad.statusCode, 400);
    assert.equal(calls.length, 0);
    const real = await post("honey@example.com", ip, { website: "" });
    assert.equal(real.statusCode, 200);
    assert.equal(calls.length, 2);
  });

  test("a stale runtime-cache entry is a miss, and a fresh one is shared", async () => {
    const previousContext = globalThis[Symbol.for("@vercel/request-context")];
    delete globalThis[Symbol.for("@vercel/request-context")];
    process.env.RUNTIME_CACHE_ENDPOINT = "https://cache.example/";
    process.env.RUNTIME_CACHE_HEADERS = JSON.stringify({ Authorization: "Bearer test" });
    const jar = new Map();
    const posts = [];
    global.fetch = async (url, init) => {
      const key = String(url);
      assert.equal(key.includes("stale@example.com"), false);
      assert.equal(key.includes("fresh@example.com"), false);
      if (!key.startsWith("https://cache.example/")) throw new Error("unexpected " + key);
      if (init.method === "GET") {
        const hit = jar.get(key);
        if (!hit) {
          return {
            status: 200,
            headers: { get: (name) => (name === "x-vercel-cache-state" ? "stale" : null) },
            json: async () => ({ t: [1, 2, 3, 4, 5] }),
            body: { cancel: async () => {} },
          };
        }
        return {
          status: 200,
          headers: { get: (name) => (name === "x-vercel-cache-state" ? "fresh" : null) },
          json: async () => hit,
        };
      }
      jar.set(key, JSON.parse(init.body));
      posts.push(init.headers);
      return { status: 200, headers: { get: () => null } };
    };
    try {
      const { enforceSubscribeLimit } = require("../api/_ratelimit.js");
      const cap = { emailPerHour: 1, emailPerDay: 5, ipPerHour: 30, ipPerDay: 100 };
      const stale = await enforceSubscribeLimit({
        email: "stale@example.com", ip: "203.0.113.70", localStore: memoryStore(), limits: cap, now: 5,
      });
      assert.equal(stale.ok, true);
      const ttls = posts.map((headers) => headers["x-vercel-revalidate"]).sort();
      assert.deepEqual(ttls, ["3600", "3600", "86400", "86400"]);
      assert.equal(posts[0].Authorization, "Bearer test");
      const again = await enforceSubscribeLimit({
        email: "stale@example.com", ip: "203.0.113.71", localStore: memoryStore(), limits: cap, now: 6,
      });
      assert.equal(again.ok, false);
      assert.equal(again.kind, "email-hour");
    } finally {
      if (previousContext) globalThis[Symbol.for("@vercel/request-context")] = previousContext;
    }
  });

  test("the request context cache is used when the runtime provides one", async () => {
    const symbol = Symbol.for("@vercel/request-context");
    const previousContext = globalThis[symbol];
    process.env.RUNTIME_CACHE_ENDPOINT = "https://cache.example/";
    process.env.RUNTIME_CACHE_HEADERS = JSON.stringify({ Authorization: "Bearer test" });
    global.fetch = async () => { throw new Error("context cache should not use HTTP"); };
    globalThis[symbol] = {
      get: () => ({
        cache: {
          async get() { return { t: [1, 2, 3] }; },
          async set() { throw new Error("denied requests are not stored"); },
        },
      }),
    };
    try {
      const { enforceSubscribeLimit } = require("../api/_ratelimit.js");
      const blocked = await enforceSubscribeLimit({
        email: "context@example.com",
        ip: "203.0.113.72",
        localStore: memoryStore(),
        limits: { emailPerHour: 1, emailPerDay: 5, ipPerHour: 30, ipPerDay: 100 },
        now: 3,
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.kind, "email-hour");
    } finally {
      if (previousContext) globalThis[symbol] = previousContext;
      else delete globalThis[symbol];
    }
  });

  test("past the per-address cap the route returns 429 and does not send", async () => {
    const { LIMITS } = require("../api/_ratelimit.js");
    const email = "limited@example.com";
    const ip = "203.0.113.42";
    for (let i = 0; i < LIMITS.emailPerHour; i++) {
      const res = await post(email, ip);
      assert.equal(res.statusCode, 200, `attempt ${i + 1}`);
    }
    const sent = calls.length;
    const blocked = await post(email, "203.0.113.250");
    assert.equal(blocked.statusCode, 429);
    assert.match(blocked.body.error, /Too many requests/);
    assert.equal(blocked.body.error.includes(email), false);
    assert.match(blocked.headers["Retry-After"], /^[1-9][0-9]*$/);
    assert.equal(calls.length, sent);
    const other = await post("someone.else@example.com", ip);
    assert.equal(other.statusCode, 200);
  });
});
