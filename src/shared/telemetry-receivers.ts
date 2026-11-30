export const telemetryReceiverPaths = {
  collector: "/v1/diagnostics",
  zaraz: "/cdn-cgi/zaraz/events",
} as const;

export type TelemetryTransport = keyof typeof telemetryReceiverPaths;
