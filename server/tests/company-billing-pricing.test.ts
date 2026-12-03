import assert from "node:assert/strict";
import { test } from "node:test";
import { calculateCompanyMonthlyPrice } from "../src/services/company-billing-pricing.service.js";

test("monthly base prices are retained for zero employees and included limits", () => {
  for (const [planCode, included, price] of [
    ["essential", 3, 9900],
    ["professional", 10, 19900],
    ["enterprise", 30, 34900],
  ] as const) {
    assert.equal(
      calculateCompanyMonthlyPrice(planCode, 0).totalAmountCents,
      price,
    );
    assert.equal(
      calculateCompanyMonthlyPrice(planCode, included).totalAmountCents,
      price,
    );
  }
});

test("essential plan prices additional employees in the approved bands", () => {
  assert.equal(calculateCompanyMonthlyPrice("essential", 4).totalAmountCents, 13400);
  assert.equal(calculateCompanyMonthlyPrice("essential", 10).totalAmountCents, 34400);
  assert.equal(calculateCompanyMonthlyPrice("essential", 11).totalAmountCents, 37400);
  assert.equal(calculateCompanyMonthlyPrice("essential", 30).totalAmountCents, 94400);
});

test("higher plans charge only employees above their included amount", () => {
  assert.equal(calculateCompanyMonthlyPrice("professional", 11).totalAmountCents, 22900);
  assert.equal(calculateCompanyMonthlyPrice("professional", 30).totalAmountCents, 79900);
  assert.equal(calculateCompanyMonthlyPrice("enterprise", 30).totalAmountCents, 34900);
});

test("more than 30 employees requires commercial review and has no automatic amount", () => {
  for (const planCode of ["essential", "professional", "enterprise"] as const) {
    const pricing = calculateCompanyMonthlyPrice(planCode, 31);
    assert.equal(pricing.consultationRequired, true);
    assert.equal(pricing.totalAmountCents, null);
  }
});

test("invalid employee totals are rejected", () => {
  assert.throws(() => calculateCompanyMonthlyPrice("essential", -1));
  assert.throws(() => calculateCompanyMonthlyPrice("essential", 1.5));
});
