import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseContext } from "./index.js";
import { Repository } from "./repository.js";

describe("Repository cancel tombstones", () => {
  let database: DatabaseContext;
  let repository: Repository;

  beforeEach(() => {
    database = createDatabase(":memory:");
    repository = new Repository(database);
  });

  afterEach(() => {
    database.sqlite.close();
  });

  it("lists only keys with the exact, case-sensitive tombstone prefix", () => {
    repository.setSetting("hub.cancel-tombstone:valid", "1000");
    repository.setSetting("hub.cancel-tombstonex:other", "2000");
    repository.setSetting("hub.cancel-tombstone%:other", "3000");
    repository.setSetting("hub.cancel-tombstone_:other", "4000");
    // SQLite LIKE also matches ASCII case variants of the prefix.
    repository.setSetting("Hub.cancel-tombstone:other", "5000");

    expect(repository.listCancelTombstones()).toEqual([{ callId: "valid", expiresAt: 1000 }]);
  });

  it("skips malformed and non-finite expiries while keeping valid rows", () => {
    repository.setSetting("hub.cancel-tombstone:bad", "not-a-number");
    repository.setSetting("hub.cancel-tombstone:legacy", "1000ms");
    repository.setSetting("hub.cancel-tombstone:infinite", "Infinity");
    repository.setSetting("hub.cancel-tombstone:valid", "1000");

    expect(repository.listCancelTombstones()).toEqual([{ callId: "valid", expiresAt: 1000 }]);
  });

  it("skips empty and whitespace-only expiries while preserving numeric zero", () => {
    repository.setSetting("hub.cancel-tombstone:empty", "");
    repository.setSetting("hub.cancel-tombstone:blank", " \t ");
    repository.setSetting("hub.cancel-tombstone:zero", "0");

    expect(repository.listCancelTombstones()).toEqual([{ callId: "zero", expiresAt: 0 }]);
  });

  it("round-trips %, _ and : in a call ID and forgets only that exact ID", () => {
    const callId = "call%_:part";
    repository.rememberCancelTombstone(callId, 1000);
    expect(repository.listCancelTombstones()).toEqual([{ callId, expiresAt: 1000 }]);

    // This ID would also match if deletion treated callId as a LIKE pattern.
    repository.rememberCancelTombstone("callABC:part", 2000);
    repository.forgetCancelTombstone(callId);
    expect(repository.getSetting("hub.cancel-tombstone:call%_:part")).toBeUndefined();
    expect(repository.listCancelTombstones()).toEqual([
      { callId: "callABC:part", expiresAt: 2000 },
    ]);
  });

  it("updates the single stored expiry when a call ID is remembered twice", () => {
    repository.rememberCancelTombstone("repeat", 1000);
    repository.rememberCancelTombstone("repeat", 2000);

    expect(repository.getSetting("hub.cancel-tombstone:repeat")).toBe("2000");
    expect(repository.listCancelTombstones()).toEqual([{ callId: "repeat", expiresAt: 2000 }]);
  });

  it("leaves existing tombstones intact when forgetting a missing call ID", () => {
    repository.rememberCancelTombstone("existing", 1000);

    expect(() => repository.forgetCancelTombstone("missing")).not.toThrow();
    expect(repository.listCancelTombstones()).toEqual([{ callId: "existing", expiresAt: 1000 }]);
  });

  it("keeps ordinary settings independent of tombstones with the same call ID", () => {
    repository.setSetting("hub.timeout", "30");
    repository.rememberCancelTombstone("hub.timeout", 1000);
    expect(repository.getSetting("hub.timeout")).toBe("30");

    repository.setSetting("hub.timeout", "60");
    expect(repository.listCancelTombstones()).toEqual([{ callId: "hub.timeout", expiresAt: 1000 }]);
    repository.forgetCancelTombstone("hub.timeout");
    expect(repository.getSetting("hub.timeout")).toBe("60");
    expect(repository.listCancelTombstones()).toEqual([]);
  });
});
