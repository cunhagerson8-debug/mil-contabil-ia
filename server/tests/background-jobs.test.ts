import assert from "node:assert/strict";
import { test } from "node:test";
import { getBackgroundJobSettings } from "../src/config/background-jobs.js";

const allOn = {
  ENABLE_PASSWORD_RESET_JOB: "true",
  ENABLE_OBLIGATION_STATUS_JOB: "true",
  ENABLE_COMPANY_BILLING_JOB: "true",
};
const allOff = { passwordReset: false, obligationStatus: false, companyBilling: false };

test("global and test-mode locks override individual controls", () => {
  assert.deepEqual(getBackgroundJobSettings({ ...allOn, DISABLE_BACKGROUND_JOBS: "true" }), allOff);
  assert.deepEqual(getBackgroundJobSettings({ DISABLE_BACKGROUND_JOBS: "true" }), allOff);
  assert.deepEqual(getBackgroundJobSettings({ ...allOn, NODE_ENV: "test" }), allOff);
});

test("each worker requires its own literal true outside test mode", () => {
  assert.deepEqual(getBackgroundJobSettings({}), allOff);
  assert.deepEqual(getBackgroundJobSettings({ ENABLE_PASSWORD_RESET_JOB: "TRUE" }), allOff);
  assert.deepEqual(getBackgroundJobSettings({ ...allOn, DISABLE_BACKGROUND_JOBS: "false" }),
    { passwordReset: true, obligationStatus: true, companyBilling: true });
  for (const [flag, worker] of [
    ["ENABLE_PASSWORD_RESET_JOB", "passwordReset"],
    ["ENABLE_OBLIGATION_STATUS_JOB", "obligationStatus"],
    ["ENABLE_COMPANY_BILLING_JOB", "companyBilling"],
  ]) {
    assert.deepEqual(getBackgroundJobSettings({ DISABLE_BACKGROUND_JOBS: "false", [flag]: "true" }),
      { ...allOff, [worker]: true });
  }
});
