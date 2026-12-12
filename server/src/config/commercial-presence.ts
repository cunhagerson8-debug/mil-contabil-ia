export const commercialHeartbeatSeconds = Math.max(
  15, Math.min(120, Number(process.env.COMMERCIAL_HEARTBEAT_SECONDS) || 30),
);
