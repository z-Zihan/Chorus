import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock(import("node:fs"), async (importOriginal) => {
  const fs = await importOriginal();
  return { ...fs, appendFileSync: vi.fn(fs.appendFileSync) };
});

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

  it("redacts messages and fields in the current log and the two newest backups", async () => {
    vi.stubEnv("RELAY_LOG_MAX_BYTES", "200");
    const { logger } = await import("./logger.js");
    for (let index = 0; index < 5; index += 1) {
      logger.warn({ index, apiKey: "test-key" }, "token=test-token");
    }
    for (const [file, index] of [
      [logFile, 4],
      [`${logFile}.1`, 3],
      [`${logFile}.2`, 2],
    ] as const) {
      const line = readFileSync(file, "utf8");
      expect(line).not.toContain("test-key");
      expect(line).not.toContain("test-token");
      expect(JSON.parse(line)).toEqual({
        timestamp: expect.any(Number),
        level: "warn",
        source: "relay",
        message: "token=[REDACTED]",
        data: { index, apiKey: "[REDACTED]" },
      });
    }
    expect(existsSync(`${logFile}.3`)).toBe(false);
  });

  it("continues logging after a temporary filesystem failure", async () => {
    vi.stubEnv("RELAY_LOG_MAX_BYTES", "500");
    const { logger } = await import("./logger.js");
    vi.mocked(appendFileSync).mockImplementationOnce(() => {
      throw new Error("Write failed");
    });
    logger.info("first");
    logger.info("second");
    expect(JSON.parse(readFileSync(logFile, "utf8"))).toMatchObject({ message: "second" });
  });
});
