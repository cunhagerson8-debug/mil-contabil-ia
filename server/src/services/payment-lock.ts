import { ServiceUnavailableError } from "../utils/errors.js";

// Removing the lock requires a reviewed release. Credentials cannot enable payments.
export const paymentLock = {
  assertOpen(message = "Pagamentos indispon\u00edveis at\u00e9 autoriza\u00e7\u00e3o comercial."): void {
    throw new ServiceUnavailableError(message);
  },
};
