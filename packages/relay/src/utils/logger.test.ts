import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("Relay log persistence", () => {
  const originalListeners = new Set(process.stdout.listeners("error"));
  let logFile: string;

  beforeEach(() => {
    logFile = join(tmpdir(), `chorus-relay-${randomUUID()}.log`);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("RELAY_LOG_FILE", logFile);
    vi.stubEnv("RELAY_LOG_LEVEL", "info");
    vi.stubEnv("RELAY_LOG_MAX_FILES", "2");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const listener of process.stdout.listeners("error")) {
      if (!originalListeners.has(listener)) {
        process.stdout.off("error", listener as (error: Error) => void);
      }
    }
    vi.resetModules();
    for (const file of [logFile, `${logFile}.1`, `${logFile}.2`, `${logFile}.3`]) {
      if (existsSync(file)) unlinkSync(file);
    }
  });

  it("uses the default byte limit for a value with a unit suffix", async () => {
    vi.stubEnv("RELAY_LOG_MAX_BYTES", "5MB");
    const { logger } = await import("./logger.js");
    logger.info("first");
    logger.info("second");
    expect(readFileSync(logFile, "utf8").trim().split("\n")).toHaveLength(2);
    expect(existsSync(`${logFile}.1`)).toBe(false);
  });
});
