export function getBackgroundJobSettings(config: NodeJS.ProcessEnv) {
  const disabled = config.DISABLE_BACKGROUND_JOBS === "true" || config.NODE_ENV === "test";
  return {
    passwordReset: !disabled && config.ENABLE_PASSWORD_RESET_JOB === "true",
    obligationStatus: !disabled && config.ENABLE_OBLIGATION_STATUS_JOB === "true",
    companyBilling: !disabled && config.ENABLE_COMPANY_BILLING_JOB === "true",
  };
}
