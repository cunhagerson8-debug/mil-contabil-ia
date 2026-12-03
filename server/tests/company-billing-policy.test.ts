import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertCanCancel,
  createTrialWindow,
  dueTransitionStatus,
  getPlanChangeEffectiveAt,
  getRenewalPlan,
  requireBillingReader,
  requireFirmOwner,
  requirePlatformAdmin,
} from "../src/services/company-billing-policy.js";

test("trial window uses the administrator-provided duration without a fixed default", () => {
  const start = new Date("2026-01-01T12:00:00.000Z");
  const window = createTrialWindow(start, 17);
  assert.equal(window.start, start);
  assert.equal(window.end.toISOString(), "2026-01-18T12:00:00.000Z");
  assert.throws(() => createTrialWindow(start, 0), { name: "ValidationError" });
});

test("billing reads and writes enforce their role boundaries", () => {
  const firmOwner = {
    userId: "123e4567-e89b-42d3-a456-426614174000",
    firmId: "123e4567-e89b-42d3-a456-426614174001",
    role: "firm_owner",
  };
  const accountant = { ...firmOwner, role: "accountant" };
  const companyUser = { ...firmOwner, role: "company_user" };
  const platformAdmin = {
    userId: "123e4567-e89b-42d3-a456-426614174002",
    firmId: null,
    role: "platform_admin",
  };

  assert.equal(requireBillingReader(firmOwner), firmOwner.firmId);
  assert.equal(requireBillingReader(accountant), firmOwner.firmId);
  assert.equal(requireFirmOwner(firmOwner), firmOwner.firmId);
  assert.equal(requirePlatformAdmin(platformAdmin), platformAdmin.userId);
  assert.throws(() => requireBillingReader(companyUser), { name: "ForbiddenError" });
  assert.throws(() => requireFirmOwner(accountant), { name: "ForbiddenError" });
  assert.throws(() => requirePlatformAdmin(firmOwner), { name: "ForbiddenError" });
});

test("plan changes are scheduled only for the next eligible renewal", () => {
  assert.equal(
    getPlanChangeEffectiveAt("active", "2026-02-01T00:00:00.000Z", false),
    "2026-02-01T00:00:00.000Z",
  );
  assert.equal(
    getPlanChangeEffectiveAt("trialing", "2026-02-01T00:00:00.000Z", false),
    "2026-02-01T00:00:00.000Z",
  );
  assert.throws(
    () => getPlanChangeEffectiveAt("pending", null, false),
    { name: "ConflictError" },
  );
  assert.throws(
    () => getPlanChangeEffectiveAt("active", "2026-02-01T00:00:00.000Z", true),
    { name: "ConflictError" },
  );
  assert.equal(getRenewalPlan("essential", "professional"), "professional");
  assert.equal(getRenewalPlan("enterprise", null), "enterprise");
});

test("cancellation validates period-end requests and identifies trial expiry", () => {
  assert.doesNotThrow(() => assertCanCancel("active", true, true));
  assert.doesNotThrow(() => assertCanCancel("pending", false, false));
  assert.throws(
    () => assertCanCancel("pending", false, true),
    { name: "ConflictError" },
  );
  assert.throws(
    () => assertCanCancel("cancelled", true, false),
    { name: "ConflictError" },
  );
  assert.equal(dueTransitionStatus("trialing", false), "expired");
  assert.equal(dueTransitionStatus("trialing", false, "authorized"), "pending");
  assert.equal(dueTransitionStatus("trialing", true), "cancelled");
  assert.equal(dueTransitionStatus("active", true), "cancelled");
});
