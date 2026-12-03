export type LocalPaymentStatus =
  | "created" | "pending" | "approved" | "rejected" | "cancelled" | "refunded" | "charged_back";

export function mapMpStatus(mpStatus: string): LocalPaymentStatus {
  switch (mpStatus) {
    case "approved": return "approved";
    case "pending":
    case "in_process":
    case "in_mediation":
    case "authorized": return "pending";
    case "rejected": return "rejected";
    case "cancelled": return "cancelled";
    case "refunded": return "refunded";
    case "charged_back": return "charged_back";
    default: return "pending";
  }
}

const RANK: Record<LocalPaymentStatus, number> = {
  created: 0, pending: 1, rejected: 2, cancelled: 2, approved: 3, refunded: 4, charged_back: 4,
};

/** Notificações chegam fora de ordem: nunca regride (ex.: approved -> pending). */
export function canTransition(from: LocalPaymentStatus, to: LocalPaymentStatus): boolean {
  if (from === to) return false;
  return RANK[to] > RANK[from] || (RANK[to] === RANK[from] && from !== "approved");
}
