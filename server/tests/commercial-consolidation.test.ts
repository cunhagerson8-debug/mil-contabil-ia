import { strict as assert } from "node:assert";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

test("commercial and billing routes remain mounted once", () => {
  const app = readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");
  const mounts = Array.from(app.matchAll(/app\.use\(\s*"([^"]+)"/g), m => m[1]);
  for (const route of [
    "company-billing", "admin/commercial-central", "seller/commercial-central",
    "admin/sellers", "seller", "admin/commercial-leads", "seller/commercial-leads",
    "public/certificate-sales", "admin/certificate-sales", "partner/certificate-sales",
    "certificate-sales/webhooks",
  ]) {
    assert.equal(mounts.filter(path => path === "/api/" + route).length, 1, route);
  }
});

test("consolidated migrations 001-047 are present exactly once", () => {
  const files = readdirSync(new URL("../../database/migrations/", import.meta.url));
  for (let id = 1; id <= 47; id++) {
    const prefix = String(id).padStart(3, "0") + "_";
    assert.equal(files.filter(f => f.startsWith(prefix) && f.endsWith(".sql")).length, 1, prefix);
  }
});
