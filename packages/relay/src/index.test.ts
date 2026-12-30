import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OfflineStore } from "./offline-store.js";

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
const app = {
  log,
  register: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
  delete: vi.fn(),
  listen: vi.fn(),
  close: vi.fn(),
};
const sqlite = { pragma: vi.fn(), close: vi.fn() };
const shutdown = vi.fn();
const signals = new EventEmitter();

vi.mock("fastify", () => ({ default: () => app }));
vi.mock("./utils/logger.js", () => ({ logger: log }));
vi.mock("./db/index.js", () => ({ createDatabase: () => ({ sqlite }) }));
vi.mock("./hub-registry.js", () => ({
  HubRegistry: class {
    shutdown = shutdown;
  },
}));

describe("Relay lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    vi.stubEnv("RELAY_HOST", "127.0.0.1");
    vi.stubEnv("RELAY_JWT_SECRET", "test-secret");
    // Capture only the entry point's signal handlers, without signalling the test runner.
    vi.stubGlobal(
      "process",
      Object.create(process, {
        once: { value: signals.once.bind(signals) },
        exit: { value: vi.fn() },
        exitCode: { value: 0, writable: true },
      }),
    );
  });

  afterEach(() => {
    signals.removeAllListeners();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.resetModules();
  });

  async function start() {
    const { OfflineStore } = await import("./offline-store.js");
    const cleanup = vi.spyOn(OfflineStore.prototype, "cleanupExpired").mockReturnValue(0);
    await import("./index.js");
    expect(app.listen).toHaveBeenCalledOnce();
    return cleanup;
  }

  it.each([
    ["60s", "2", 2 * 86_400_000],
    ["1.5", "2", 2 * 86_400_000],
    ["9007199254740993", "2", 2 * 86_400_000],
    [" 1500 ", "2", 1_500],
    ["0", "3days", 7 * 86_400_000],
    ["", "999999999", 7 * 86_400_000],
  ] as const)(
    "resolves retention with RETENTION_MS=%s and TTL_DAYS=%s",
    async (ms, days, expected) => {
      vi.stubEnv("RELAY_OFFLINE_RETENTION_MS", ms);
      vi.stubEnv("RELAY_OFFLINE_TTL_DAYS", days);
      const cleanup = await start();
      const store = cleanup.mock.contexts[0] as OfflineStore;
      expect(store.retentionMs).toBe(expected);
    },
  );

  it.each([
    // Default: aligned with Fastify's 1 MiB HTTP bodyLimit.
    [undefined, undefined, 1_024 * 1_024],
    ["2097152", undefined, 2 * 1_024 * 1_024],
    ["junk", undefined, 1_024 * 1_024],
    // A raised envelope limit must never be rejected by the frame limit.
    [undefined, String(4 * 1_024 * 1_024), 4 * 1_024 * 1_024 + 64 * 1_024],
  ] as const)(
    "caps WebSocket frames with RELAY_MAX_WS_PAYLOAD=%s and RELAY_MAX_MESSAGE_SIZE=%s",
    async (wsPayload, messageSize, expected) => {
      vi.stubEnv("RELAY_MAX_WS_PAYLOAD", wsPayload);
      vi.stubEnv("RELAY_MAX_MESSAGE_SIZE", messageSize);
      await start();
      const options = app.register.mock.calls
        .map(([, pluginOptions]) => pluginOptions as { options?: { maxPayload?: number } })
        .find((pluginOptions) => pluginOptions?.options?.maxPayload !== undefined);
      expect(options?.options?.maxPayload).toBe(expected);
    },
  );

  it.each([
    ["127.0.0.1", "   "],
    ["::1", undefined],
    ["127.0.0.2", undefined],
  ])("warns when %s falls back to the development secret", async (host, secret) => {
    vi.stubEnv("RELAY_HOST", host);
    vi.stubEnv("RELAY_JWT_SECRET", secret);
    await start();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("development-only default"));
  });

  it("retries a failed WAL checkpoint at the next five-minute interval", async () => {
    await start();
    const error = new Error("database is busy");
    sqlite.pragma.mockImplementationOnce(() => {
      throw error;
    });
    vi.advanceTimersByTime(5 * 60_000);
    expect(log.error).toHaveBeenCalledWith({ err: error }, expect.any(String));
    vi.advanceTimersByTime(5 * 60_000);
    expect(sqlite.pragma).toHaveBeenCalledTimes(2);
    expect(sqlite.pragma).toHaveBeenLastCalledWith("wal_checkpoint(PASSIVE)");
  });

  it("retries a failed hourly cleanup and logs the next removal count", async () => {
    const cleanup = await start();
    const error = new Error("database is busy");
    cleanup
      .mockImplementationOnce(() => {
        throw error;
      })
      .mockReturnValueOnce(3);
    vi.advanceTimersByTime(60 * 60_000);
    expect(log.error).toHaveBeenCalledWith({ err: error }, expect.any(String));
    vi.advanceTimersByTime(60 * 60_000);
    expect(cleanup).toHaveBeenCalledTimes(3);
    expect(log.info).toHaveBeenCalledWith({ removed: 3 }, expect.any(String));
  });

  it("cleans before listening and stops both timers before closing SQLite once", async () => {
    const cleanup = await start();
    expect(log.warn).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledBefore(app.listen);
    signals.emit("SIGTERM");
    signals.emit("SIGINT");
    await setImmediate();
    expect(shutdown).toHaveBeenCalledOnce();
    expect(shutdown).toHaveBeenCalledBefore(app.close);
    expect(app.close).toHaveBeenCalledOnce();
    expect(app.close).toHaveBeenCalledBefore(sqlite.close);
    expect(sqlite.close).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(60 * 60_000);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(sqlite.pragma).not.toHaveBeenCalled();
  });

  it.each(["registry", "http", "sqlite"])("finishes shutdown when %s fails", async (step) => {
    await start();
    const error = new Error(`${step} close failed`);
    if (step === "http") app.close.mockRejectedValueOnce(error);
    else
      (step === "registry" ? shutdown : sqlite.close).mockImplementationOnce(() => {
        throw error;
      });

    signals.emit("SIGINT");
    await setImmediate();
    expect(app.close).toHaveBeenCalledOnce();
    expect(sqlite.close).toHaveBeenCalledOnce();
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: error, signal: "SIGINT", step }),
      expect.any(String),
    );
    expect(process.exitCode).toBe(1);
  });
});
