/**
 * Dependency-free Sentry reporter for the serverless functions.
 *
 * This repo has no package.json on purpose (see _store.js), so instead of
 * @sentry/node this posts events straight to Sentry's envelope endpoint with
 * plain fetch. Server-side only: nothing here runs in the browser.
 *
 *   SENTRY_DSN   (Vercel env) - without it every call is a no-op.
 *
 * Exports:
 *   captureException(err, opts)  -> Promise<void>   never throws
 *   captureMessage(msg, opts)    -> Promise<void>   never throws
 *   withSentry(handler)          -> handler that reports an uncaught throw and answers 500
 *
 * opts: { level, tags, extra, fingerprint, request: { url, method } }
 *
 * Privacy: emails and phone numbers are replaced in message, exception text,
 * extra values and the request URL before anything is sent. Request bodies,
 * headers and cookies are never included. Callers must not put a lead's
 * details in `extra` either.
 *
 * Envelope format and auth follow develop.sentry.dev/sdk/foundations/envelopes
 * and /sdk/foundations/transport/authentication.
 */

const crypto = require("crypto");

const CLIENT = "likuid-api-reporter/1.0.0";
const TIMEOUT_MS = 4000;

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE = /\(?\+?\d[\d\s().-]{7,}\d/g;

function scrubText(s) {
  return String(s).replace(EMAIL, "[email]").replace(PHONE, "[phone]");
}

function scrubValue(v) {
  if (typeof v === "string") return scrubText(v);
  if (Array.isArray(v)) return v.map(scrubValue);
  if (v && typeof v === "object") {
    const out = {};
    for (const k of Object.keys(v)) out[k] = scrubValue(v[k]);
    return out;
  }
  return v;
}

/** Parse a DSN into what the envelope endpoint needs. Returns null when unusable. */
function parseDsn(dsn) {
  if (!dsn) return null;
  let u;
  try { u = new URL(dsn); } catch { return null; }
  const projectId = u.pathname.replace(/^\/+|\/+$/g, "").split("/").pop();
  if (!u.username || !projectId) return null;
  return {
    key: u.username,
    projectId,
    endpoint: `${u.protocol}//${u.host}/api/${projectId}/envelope/`,
  };
}

/** Node stack ("    at fn (file:line:col)") -> Sentry frames, oldest first. */
function framesFromStack(stack) {
  const frames = [];
  for (const line of String(stack || "").split("\n")) {
    const m = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?\s*$/.exec(line);
    if (!m) continue;
    const abs = m[2];
    const i = abs.indexOf("/api/");
    frames.push({
      function: m[1] || "<anonymous>",
      filename: i >= 0 ? abs.slice(i + 1) : abs,
      abs_path: abs,
      lineno: Number(m[3]),
      colno: Number(m[4]),
      in_app: i >= 0 && !abs.includes("node_modules"),
    });
  }
  return frames.reverse().slice(-50);
}

function baseEvent(opts) {
  const o = opts || {};
  const tags = {};
  for (const [k, v] of Object.entries(o.tags || {})) if (v != null) tags[k] = String(v).slice(0, 200);
  const ev = {
    event_id: crypto.randomUUID().replace(/-/g, ""),
    timestamp: new Date().toISOString(),
    platform: "node",
    level: o.level || "error",
    environment: process.env.VERCEL_ENV || "development",
    server_name: "vercel",
    sdk: { name: "likuid.api-reporter", version: "1.0.0" },
    tags,
  };
  if (process.env.VERCEL_GIT_COMMIT_SHA) ev.release = process.env.VERCEL_GIT_COMMIT_SHA;
  if (o.fingerprint) ev.fingerprint = o.fingerprint.map(String);
  if (o.extra) ev.extra = scrubValue(o.extra);
  if (o.request && (o.request.url || o.request.method)) {
    ev.request = {};
    if (o.request.url) ev.request.url = scrubText(o.request.url);
    if (o.request.method) ev.request.method = o.request.method;
  }
  return ev;
}

/** Build and POST one envelope. Resolves on any outcome; never throws. */
async function send(event) {
  const dsn = parseDsn((process.env.SENTRY_DSN || "").trim());
  if (!dsn) return;
  const payload = JSON.stringify(event);
  const envelope = [
    JSON.stringify({ dsn: process.env.SENTRY_DSN.trim(), sent_at: new Date().toISOString(), event_id: event.event_id }),
    JSON.stringify({ type: "event", content_type: "application/json", length: Buffer.byteLength(payload) }),
    payload,
  ].join("\n");
  try {
    const r = await fetch(dsn.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-sentry-envelope",
        "X-Sentry-Auth": `Sentry sentry_version=7, sentry_key=${dsn.key}, sentry_client=${CLIENT}`,
      },
      body: envelope,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!r.ok && r.status !== 429) console.error("sentry: envelope rejected", r.status);
  } catch (err) {
    console.error("sentry: send failed", err && err.message);
  }
}

async function captureException(err, opts) {
  try {
    const e = err instanceof Error ? err : new Error(typeof err === "string" ? err : JSON.stringify(err));
    const ev = baseEvent(opts);
    const frames = framesFromStack(e.stack);
    ev.exception = {
      values: [{
        type: e.name || "Error",
        value: scrubText(e.message || String(e)),
        ...(frames.length ? { stacktrace: { frames } } : {}),
      }],
    };
    await send(ev);
  } catch (inner) {
    console.error("sentry: captureException failed", inner && inner.message);
  }
}

async function captureMessage(message, opts) {
  try {
    const ev = baseEvent(opts);
    ev.message = scrubText(message).slice(0, 8192);
    if (!ev.fingerprint) ev.fingerprint = ["message", ev.message];
    await send(ev);
  } catch (inner) {
    console.error("sentry: captureMessage failed", inner && inner.message);
  }
}

/**
 * Wrap a Vercel (req, res) handler: an uncaught throw is reported with the
 * route as a tag, then answered with a generic 500 if nothing was sent yet.
 */
function withSentry(handler) {
  return async function wrapped(req, res) {
    try {
      return await handler(req, res);
    } catch (err) {
      const url = req && req.url ? String(req.url) : "?";
      const route = url.split("?")[0];
      console.error(`Unhandled error in ${route}:`, err);
      await captureException(err, { tags: { route }, request: { url: `https://www.likuid.ai${url}`, method: req && req.method } });
      if (res && !res.headersSent) res.status(500).json({ error: "Something went wrong. Please try again or email hello@likuid.ai." });
    }
  };
}

module.exports = { captureException, captureMessage, withSentry, scrubText, parseDsn, framesFromStack };
