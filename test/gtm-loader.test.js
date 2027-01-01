/**
 * Locks how Google Tag Manager is loaded on every page: the container is
 * injected after window load (off the critical path), and the standard
 * gtm.js start event is pushed so GTM's "All Pages" trigger fires.
 * Run: node --test ./test/*.test.js
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const pages = fs.readdirSync(root).filter((f) => f.endsWith(".html"));

test("site has HTML pages to check", () => {
  assert.ok(pages.length > 0);
});

for (const page of pages) {
  test(`${page} loads GTM after window load with the gtm.js start event`, () => {
    const html = fs.readFileSync(path.join(root, page), "utf8");
    assert.ok(html.includes("GTM-P89X232H"), "GTM container id missing");
    assert.doesNotMatch(
      html,
      /<script[^>]*\bsrc="https:\/\/www\.googletagmanager\.com\/gtm\.js/,
      "gtm.js must not be a parser-discovered <script src> (keeps it off the critical path)"
    );
    assert.match(html, /dataLayer\.push\(\{'gtm\.start': new Date\(\)\.getTime\(\), event: 'gtm\.js'\}\)/);
    assert.match(html, /addEventListener\('load', whenIdle/);
  });
}
