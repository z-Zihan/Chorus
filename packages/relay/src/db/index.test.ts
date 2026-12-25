import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDatabase, type DatabaseContext } from "./index.js";

describe("Relay database startup migrations", () => {
  let directory: string | undefined;
  let database: DatabaseContext | undefined;

  afterEach(() => {
    database?.sqlite.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
    database = undefined;
    directory = undefined;
  });

  function createIncompatibleDatabase() {
    directory = mkdtempSync(join(tmpdir(), "chorus-relay-migration-"));
    const dbPath = join(directory, "relay.db");
    const legacy = new Database(dbPath);
    legacy.exec("CREATE TABLE offline_messages (id TEXT PRIMARY KEY)");
    legacy.close();
    return dbPath;
  }

  it("closes the SQLite connection when schema initialization fails", () => {
    const dbPath = createIncompatibleDatabase();
    const exec = vi.spyOn(Database.prototype, "exec");
    const connections = exec.mock.contexts as Database.Database[];
    try {
      expect(() => createDatabase(dbPath)).toThrow("no such column: to_hub_id");
      expect(connections[0]?.open).toBe(false);
    } finally {
      connections[0]?.close();
      exec.mockRestore();
    }
  });

  it("rolls back earlier schema changes if a later migration fails", () => {
    const dbPath = createIncompatibleDatabase();

    expect(() => createDatabase(dbPath)).toThrow("no such column: to_hub_id");
    const reopened = new Database(dbPath);
    try {
      expect(reopened.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()).toEqual(
        [{ name: "offline_messages" }],
      );
    } finally {
      reopened.close();
    }
  });

  it("adds Room invitations to an existing database without losing data", () => {
    directory = mkdtempSync(join(tmpdir(), "chorus-relay-migration-"));
    const dbPath = join(directory, "relay.db");
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE hubs (
        hub_id TEXT PRIMARY KEY,
        public_key TEXT NOT NULL,
        display_name TEXT NOT NULL,
        online INTEGER NOT NULL DEFAULT 0 CHECK (online IN (0, 1)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE rooms (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE room_members (
        room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        hub_id TEXT NOT NULL REFERENCES hubs(hub_id) ON DELETE CASCADE,
        joined_at INTEGER NOT NULL,
        PRIMARY KEY (room_id, hub_id)
      );
      INSERT INTO hubs VALUES
        ('hub-a', 'key-a', 'Hub A', 0, 1, 1),
        ('hub-b', 'key-b', 'Hub B', 0, 1, 1);
      INSERT INTO rooms VALUES ('room-a', 'Existing Room', 'hub-a', 1);
      INSERT INTO room_members VALUES ('room-a', 'hub-a', 1);
    `);
    legacy.close();

    database = createDatabase(dbPath);
    const room = database.sqlite
      .prepare("SELECT name, revision, key_epoch FROM rooms WHERE id = ?")
      .get("room-a");
    expect(room).toEqual({ name: "Existing Room", revision: 1, key_epoch: 1 });
    expect(
      database.sqlite.prepare("SELECT auth_version FROM hubs WHERE hub_id = ?").get("hub-a"),
    ).toEqual({ auth_version: 1 });

    database.sqlite
      .prepare(
        `
      INSERT INTO room_invitations (
        room_id, invitee_hub_id, invited_by_hub_id, status, created_at, expires_at
      ) VALUES (?, ?, ?, 'pending', ?, ?)
    `,
      )
      .run("room-a", "hub-b", "hub-a", 2, 3);
    expect(
      database.sqlite
        .prepare(
          `
      SELECT status FROM room_invitations WHERE room_id = ? AND invitee_hub_id = ?
    `,
        )
        .get("room-a", "hub-b"),
    ).toEqual({ status: "pending" });
  });

  it("preserves version counters and reapplies connection settings on reopen", () => {
    directory = mkdtempSync(join(tmpdir(), "chorus-relay-migration-"));
    const dbPath = join(directory, "nested", "relay.db");
    database = createDatabase(dbPath);
    database.sqlite.exec(`
      INSERT INTO hubs (hub_id, public_key, display_name, auth_version, created_at, updated_at)
        VALUES ('hub', 'key', 'Hub', 7, 1, 1);
      INSERT INTO rooms (id, name, created_by, created_at, revision, key_epoch)
        VALUES ('room', 'Room', 'hub', 1, 8, 3);
    `);
    database.sqlite.close();
    database = createDatabase(dbPath);
    const { sqlite } = database;
    expect(sqlite.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(sqlite.pragma("synchronous", { simple: true })).toBe(2);
    expect(sqlite.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(sqlite.prepare("SELECT auth_version FROM hubs").get()).toEqual({ auth_version: 7 });
    expect(sqlite.prepare("SELECT revision, key_epoch FROM rooms").get()).toEqual({
      revision: 8,
      key_epoch: 3,
    });
  });
});
