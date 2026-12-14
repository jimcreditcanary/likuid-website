/**
 * Tests for the dependency-free Sentry reporter in api/_sentry.js.
 * Run: node --test
 * fetch is replaced with a recorder, so nothing leaves the machine.
 */
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const sentry = require("../api/_sentry.js");

const DSN = "https://abc123def456@o4500000000000000.ingest.de.sentry.io/4500000000000001";
let calls;
const realFetch = global.fetch;

beforeEach(() => {
  calls = [];
  global.fetch = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200 }; };
});
afterEach(() => { global.fetch = realFetch; delete process.env.SENTRY_DSN; });

function parseEnvelope(body) {
  const [h, ih, payload] = body.split("\n");
  return { header: JSON.parse(h), itemHeader: JSON.parse(ih), event: JSON.parse(payload), payload };
}

test("no-op without SENTRY_DSN", async () => {
  await sentry.captureException(new Error("boom"));
  await sentry.captureMessage("hi");
  assert.equal(calls.length, 0);
});

test("parseDsn derives the envelope endpoint and key", () => {
  assert.deepEqual(sentry.parseDsn(DSN), {
    key: "abc123def456",
    projectId: "4500000000000001",
    endpoint: "https://o4500000000000000.ingest.de.sentry.io/api/4500000000000001/envelope/",
  });
  assert.equal(sentry.parseDsn("not a dsn"), null);
  assert.equal(sentry.parseDsn(""), null);
});

test("captureException posts a well-formed envelope with scrubbed text and oldest-first frames", async () => {
  process.env.SENTRY_DSN = DSN;
  const err = new Error("Postmark 422: Invalid 'To' address: 'jane@example.co.uk', phone +44 7700 900123");
  await sentry.captureException(err, { tags: { route: "/api/subscribe", n: 7 }, extra: { note: "ring 020 7946 0958" }, request: { url: "https://www.likuid.ai/api/subscribe?e=a@b.io", method: "POST" } });
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, "https://o4500000000000000.ingest.de.sentry.io/api/4500000000000001/envelope/");
  assert.equal(init.method, "POST");
  assert.equal(init.headers["Content-Type"], "application/x-sentry-envelope");
  assert.match(init.headers["X-Sentry-Auth"], /^Sentry sentry_version=7, sentry_key=abc123def456, sentry_client=/);
  const { header, itemHeader, event, payload } = parseEnvelope(init.body);
  assert.equal(header.dsn, DSN);
  assert.match(header.sent_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(header.event_id, event.event_id);
  assert.equal(itemHeader.type, "event");
  assert.equal(itemHeader.length, Buffer.byteLength(payload));
  assert.match(event.event_id, /^[0-9a-f]{32}$/);
  assert.equal(event.platform, "node");
  assert.equal(event.level, "error");
  assert.deepEqual(event.tags, { route: "/api/subscribe", n: "7" });
  assert.deepEqual(event.extra, { note: "ring [phone]" });
  assert.deepEqual(event.request, { url: "https://www.likuid.ai/api/subscribe?e=[email]", method: "POST" });
  const ex = event.exception.values[0];
  assert.equal(ex.type, "Error");
  assert.equal(ex.value, "Postmark 422: Invalid 'To' address: '[email]', phone [phone]");
  const frames = ex.stacktrace.frames;
  assert.ok(frames.length > 1);
  // Oldest first: the frame that created the error (this test file) is last.
  assert.match(frames[frames.length - 1].abs_path, /sentry-reporter\.test\.js$/);
  assert.equal(typeof frames[0].lineno, "number");
});

test("framesFromStack marks api/ files as in_app and trims the path", () => {
  const stack = "Error: x\n    at handler (/var/task/api/subscribe.js:12:5)\n    at run (/var/task/node_modules/x/index.js:3:3)";
  const frames = sentry.framesFromStack(stack);
  assert.deepEqual(frames.map((f) => [f.function, f.filename, f.in_app, f.lineno, f.colno]), [
    ["run", "/var/task/node_modules/x/index.js", false, 3, 3],
    ["handler", "api/subscribe.js", true, 12, 5],
  ]);
});

test("captureMessage sets message, level and fingerprint", async () => {
  process.env.SENTRY_DSN = DSN;
  await sentry.captureMessage("CRM push failed: HTTP 503 for x@y.org", { level: "warning", fingerprint: ["crm-push", "503"] });
  const { event } = parseEnvelope(calls[0].init.body);
  assert.equal(event.message, "CRM push failed: HTTP 503 for [email]");
  assert.equal(event.level, "warning");
  assert.deepEqual(event.fingerprint, ["crm-push", "503"]);
  assert.equal(event.exception, undefined);
});

test("withSentry reports an uncaught throw and answers 500 once", async () => {
  process.env.SENTRY_DSN = DSN;
  const wrapped = sentry.withSentry(async () => { throw new TypeError("kv-500:down"); });
  const sent = [];
  const res = { headersSent: false, status(code) { sent.push(code); this.headersSent = true; return this; }, json(body) { sent.push(body); return this; } };
  await wrapped({ url: "/api/ai-guide-open?t=abc", method: "GET" }, res);
  assert.equal(sent[0], 500);
  assert.match(sent[1].error, /Something went wrong/);
  const { event } = parseEnvelope(calls[0].init.body);
  assert.equal(event.tags.route, "/api/ai-guide-open");
  assert.equal(event.exception.values[0].type, "TypeError");
  assert.equal(event.request.method, "GET");
});

test("withSentry does not touch a response that was already sent", async () => {
  process.env.SENTRY_DSN = DSN;
  const wrapped = sentry.withSentry(async (req, res) => { res.headersSent = true; throw new Error("after send"); });
  let statusCalls = 0;
  await wrapped({ url: "/api/x", method: "POST" }, { headersSent: false, status() { statusCalls++; return this; }, json() { return this; } });
  assert.equal(statusCalls, 0);
  assert.equal(calls.length, 1);
});

test("send failures are swallowed", async () => {
  process.env.SENTRY_DSN = DSN;
  global.fetch = async () => { throw new Error("network down"); };
  await assert.doesNotReject(sentry.captureException(new Error("x")));
});
