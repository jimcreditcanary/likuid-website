/**
 * Smoke test: every public function in api/ loads and exports a handler.
 * Catches syntax errors and a broken require before Vercel does.
 * Run: node --test
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const dir = path.join(__dirname, "..", "api");
const routes = fs.readdirSync(dir).filter((f) => f.endsWith(".js") && !f.startsWith("_"));

test("api/ has the expected routes", () => {
  assert.ok(routes.length >= 1, `found ${routes.length}`);
});

for (const f of routes) {
  test(`api/${f} exports a wrapped async handler`, () => {
    const handler = require(path.join(dir, f));
    assert.equal(typeof handler, "function");
    assert.equal(handler.name, "wrapped", "handler should be wrapped with withSentry");
  });
}
