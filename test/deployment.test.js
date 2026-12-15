/**
 * Locks the deployment config that CI and Vercel rely on.
 * Run: node --test ./test/*.test.js
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");

function read(rel) {
  return fs.readFileSync(path.join(root, rel), "utf8");
}

test("vercel.json keeps the static site at the repo root and sends security headers", () => {
  const vercel = JSON.parse(read("vercel.json"));
  assert.equal(vercel.outputDirectory, ".");
  assert.equal(vercel.buildCommand, null);

  const headers = (vercel.headers || []).flatMap((block) => block.headers || []);
  const value = (name) => {
    const hit = headers.find((h) => h.key.toLowerCase() === name.toLowerCase());
    assert.ok(hit, `missing header ${name}`);
    return hit.value;
  };

  assert.equal(value("X-Content-Type-Options"), "nosniff");
  assert.equal(value("Referrer-Policy"), "strict-origin-when-cross-origin");
  assert.equal(value("X-Frame-Options"), "DENY");
  assert.equal(value("Strict-Transport-Security"), "max-age=63072000; includeSubDomains");
  assert.match(value("Permissions-Policy"), /camera=\(\)/);
  assert.match(value("Permissions-Policy"), /microphone=\(\)/);
  assert.match(value("Permissions-Policy"), /geolocation=\(\)/);

  const csp = value("Content-Security-Policy-Report-Only");
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src[^;]*'self'/);
  assert.match(csp, /font-src 'self'/);
  assert.match(csp, /style-src[^;]*'unsafe-inline'/);
  assert.equal(headers.some((h) => h.key === "Content-Security-Policy"), false);

  assert.equal(value("X-Analytics"), "vercel");
});

test("non-site folders are excluded from the Vercel upload and dist stays published", () => {
  const ignore = read(".vercelignore");
  for (const dir of ["/test/", "/.claude/", "/.github/", "/node_modules/"]) {
    assert.match(ignore, new RegExp(`^${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"), dir);
  }
  assert.doesNotMatch(ignore, /(^|\/)dist\/?$/m);
});

test("CI runs the node test suite on pull requests and on main", () => {
  const yml = read(".github/workflows/ci.yml");
  assert.match(yml, /pull_request:/);
  assert.match(yml, /push:/);
  assert.match(yml, /branches:\s*\[main\]/);
  assert.match(yml, /node-version:\s*22\b/);
  assert.match(yml, /node --test \.\/test\/\*\.test\.js/);
  const uses = yml.split("\n").filter((line) => /^\s*-?\s*uses:/.test(line));
  assert.ok(uses.length >= 2);
  for (const line of uses) {
    assert.match(line, /@[0-9a-f]{40}\s*$/);
    assert.doesNotMatch(line, /@v\d/i);
  }
  assert.match(yml, /package-lock\.json/);
});
