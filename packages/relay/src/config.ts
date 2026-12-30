const DEVELOPMENT_JWT_SECRET = "chorus-relay-development-secret";

export function positiveInteger(value: string | undefined, fallback: number): number {
  const text = value?.trim();
  if (!text || !/^\+?\d+$/u.test(text)) return fallback;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Aligned with Fastify's default HTTP bodyLimit, so both transports share one bound. */
export const DEFAULT_WS_MAX_PAYLOAD = 1_024 * 1_024;
/** Headroom above one envelope for the `{"type":"message","envelope":…}` wrapper. */
export const WS_FRAME_OVERHEAD = 64 * 1_024;

/**
 * Largest inbound WebSocket frame `ws` will buffer before closing with 1009.
 * Hubs send at most one envelope per frame, so the default never drops below
 * the configured envelope limit plus wrapper headroom.
 */
export function resolveWebSocketMaxPayload(
  value: string | undefined,
  maxMessageSize: number,
): number {
  return positiveInteger(
    value,
    Math.max(DEFAULT_WS_MAX_PAYLOAD, maxMessageSize + WS_FRAME_OVERHEAD),
  );
}

export interface RelaySecurityConfig {
  host: string;
  jwtSecret: string;
}

export function resolveRelaySecurityConfig(
  env: NodeJS.ProcessEnv = process.env,
): RelaySecurityConfig {
  const configuredHost = env.RELAY_HOST?.trim() || "127.0.0.1";
  const host = configuredHost === "[::1]" ? "::1" : configuredHost;
  const configuredSecret = env.RELAY_JWT_SECRET?.trim();
  const jwtSecret = configuredSecret || DEVELOPMENT_JWT_SECRET;
  if (!isLoopback(host) && (!configuredSecret || configuredSecret.length < 32)) {
    throw new Error(
      `Refusing to expose the Chorus Relay on ${host} without an explicit ` +
        "RELAY_JWT_SECRET of at least 32 characters.",
    );
  }
  return { host, jwtSecret };
}

function isLoopback(host: string): boolean {
  const normalized = host.toLowerCase();
  return (
    normalized === "localhost" || normalized === "::1" || /^127(?:\.\d{1,3}){3}$/u.test(normalized)
  );
}
