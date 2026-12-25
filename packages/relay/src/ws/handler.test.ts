import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalize, type HubEnvelope, type RelayServerMessage } from "@chorus/shared";
import websocket from "@fastify/websocket";
import Fastify from "fastify";
import WebSocket from "ws";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHubToken } from "../auth.js";
import { createDatabase, type DatabaseContext } from "../db/index.js";
import { HubRegistry } from "../hub-registry.js";
import { MessageRouter } from "../message-router.js";
import { OfflineStore } from "../offline-store.js";
import { RoomCasStore } from "../room-cas.js";
import { RoomManager } from "../room-manager.js";
import { registerWebSocket } from "./handler.js";

const JWT_SECRET = "relay-websocket-test-secret";

interface TestIdentity {
  hubId: string;
  privateKey: KeyObject;
}

function createIdentity(): TestIdentity {
  const keyPair = generateKeyPairSync("ed25519");
  const jwk = keyPair.publicKey.export({ format: "jwk" });
  if (!jwk.x) throw new Error("Missing Ed25519 public key");
  return {
    hubId: Buffer.from(jwk.x, "base64url").toString("hex"),
    privateKey: keyPair.privateKey,
  };
}

function directEnvelope(from: string, to: string, id: string): HubEnvelope {
  return {
    id,
    from,
    to,
    type: "direct",
    timestamp: 1_000,
    nonce: "nonce",
    ciphertext: "ciphertext",
    signature: "signature",
  };
}

describe("Relay transport receipt protocol", () => {
  let directory: string;
  let database: DatabaseContext;
  let registry: HubRegistry;
  let offlineStore: OfflineStore;
  let roomManager: RoomManager;
  let app: ReturnType<typeof Fastify>;
  const sockets: WebSocket[] = [];

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "chorus-relay-ws-"));
    database = createDatabase(join(directory, "relay.db"));
    registry = new HubRegistry(database);
    offlineStore = new OfflineStore(database);
    roomManager = new RoomManager(database);
    app = Fastify({ logger: false });
    await app.register(websocket);
    registerWebSocket(app, {
      registry,
      offlineStore,
      roomManager,
      roomCasStore: new RoomCasStore(database),
      messageRouter: new MessageRouter(roomManager),
      jwtSecret: JWT_SECRET,
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
  });

  afterEach(async () => {
    registry.shutdown();
    for (const socket of sockets) socket.close();
    await app.close();
    database.sqlite.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it.each([
    { id: "", to: "recipient" },
    { id: "envelope-1", to: "" },
    { id: "   ", to: "recipient" },
    { id: "envelope-1", to: "   " },
  ])("rejects blank envelope identifiers before queuing (id=$id, to=$to)", async ({ id, to }) => {
    registry.register("sender", "sender", "Sender");
    registry.register("recipient", "recipient", "Recipient");
    const { socket, next } = await connect("sender");
    await next((message) => message.type === "presence");

    socket.send(JSON.stringify({ type: "message", envelope: directEnvelope("sender", to, id) }));
    const [code] = await Promise.race([once(socket, "close"), once(socket, "message")]);
    expect(offlineStore.getForHub(to)).toEqual([]);
    expect(code).toBe(1008);
  });

  it("retains ciphertext until the recipient returns a valid signed receipt", async () => {
    const sender = createIdentity();
    const recipient = createIdentity();
    registry.register(sender.hubId, sender.hubId, "Sender");
    registry.register(recipient.hubId, recipient.hubId, "Recipient");
    const senderSocket = await connect(sender.hubId);
    const recipientSocket = await connect(recipient.hubId);
    const envelope = directEnvelope(sender.hubId, recipient.hubId, "envelope-1");

    senderSocket.socket.send(JSON.stringify({ type: "message", envelope }));
    await recipientSocket.next((message) => message.type === "message");
    await senderSocket.next(
      (message) => message.type === "transport_status" && message.status === "queued",
    );
    expect(offlineStore.getForHub(recipient.hubId)).toHaveLength(1);

    const unsigned = {
      messageId: envelope.id,
      recipientHubId: recipient.hubId,
      status: "persisted" as const,
      timestamp: 2_000,
    };
    recipientSocket.socket.send(
      JSON.stringify({
        type: "transport_receipt",
        ...unsigned,
        signature: sign(
          null,
          Buffer.from(canonicalize(unsigned), "utf8"),
          recipient.privateKey,
        ).toString("base64"),
      }),
    );

    await senderSocket.next(
      (message) => message.type === "transport_status" && message.status === "delivered",
    );
    expect(offlineStore.getForHub(recipient.hubId)).toEqual([]);
  });

  it("keeps the queued envelope when a signed receipt omits its timestamp", async () => {
    const recipient = createIdentity();
    registry.register(recipient.hubId, recipient.hubId, "Recipient");
    const envelope = directEnvelope("sender", recipient.hubId, "envelope-1");
    offlineStore.store(envelope, recipient.hubId);
    const { socket, next } = await connect(recipient.hubId);
    await next((message) => message.type === "offline_messages");

    const unsigned = {
      messageId: envelope.id,
      recipientHubId: recipient.hubId,
      status: "persisted",
    };
    const signature = sign(null, Buffer.from(canonicalize(unsigned)), recipient.privateKey);
    socket.send(
      JSON.stringify({
        type: "transport_receipt",
        ...unsigned,
        signature: signature.toString("base64"),
      }),
    );
    socket.send(JSON.stringify({ type: "ping" }));
    const [code] = await Promise.race([once(socket, "close"), once(socket, "message")]);
    expect(offlineStore.getForHub(recipient.hubId)).toEqual([envelope]);
    expect(code).toBe(1008);
  });

  it("replays 51 offline messages in ordered batches of 50 and 1 until acknowledged", async () => {
    const sender = createIdentity();
    const recipient = createIdentity();
    registry.register(sender.hubId, sender.hubId, "Sender");
    registry.register(recipient.hubId, recipient.hubId, "Recipient");
    const messages = Array.from({ length: 51 }, (_, index) =>
      directEnvelope(sender.hubId, recipient.hubId, `queued-${index}`),
    );
    for (const message of messages) offlineStore.store(message, recipient.hubId);

    const { next } = await connect(recipient.hubId);
    expect(await next(() => true)).toEqual({
      type: "offline_messages",
      envelopes: messages.slice(0, 50),
    });
    expect(await next(() => true)).toEqual({
      type: "offline_messages",
      envelopes: messages.slice(50),
    });
    expect(await next(() => true)).toMatchObject({ type: "presence", hubId: recipient.hubId });
    expect(offlineStore.getForHub(recipient.hubId)).toEqual(messages);
  });

  it("broadcasts a Room departure only once when the member retries leave", async () => {
    registry.register("owner", "owner", "Owner");
    registry.register("member", "member", "Member");
    const room = roomManager.createRoom("Room", "owner");
    roomManager.joinRoom(room.id, "member");
    const owner = await connect("owner");
    const member = await connect("member");
    const leave = JSON.stringify({ type: "room:leave", roomId: room.id });
    member.socket.send(leave);
    member.socket.send(leave);
    // Wait until both requests have been handled, then drain the owner's ordered stream.
    member.socket.send(JSON.stringify({ type: "ping" }));
    await member.next((message) => message.type === "pong");
    owner.socket.send(JSON.stringify({ type: "ping" }));
    const eventOrPong = (message: RelayServerMessage) =>
      message.type === "room:event" || message.type === "pong";
    expect(await owner.next(eventOrPong)).toEqual({
      type: "room:event",
      roomId: room.id,
      event: "leave",
      hubId: "member",
    });
    expect(await owner.next(eventOrPong)).toEqual({ type: "pong" });
    expect(roomManager.isMember(room.id, "member")).toBe(false);
  });

  it("ignores buffered messages once the socket starts closing", async () => {
    registry.register("sender", "sender", "Sender");
    registry.register("recipient", "recipient", "Recipient");
    await connect("sender");
    const socket = registry.getSocket("sender");
    if (!(socket instanceof WebSocket)) throw new Error("Missing registered socket");
    socket.close(1000, "Connection replaced");
    expect(socket.readyState).toBe(WebSocket.CLOSING);
    // Deliver an already-buffered frame synchronously, before the close event.
    const envelope = directEnvelope("sender", "recipient", "late");
    socket.emit("message", Buffer.from(JSON.stringify({ type: "message", envelope })));
    expect(offlineStore.getForHub("recipient")).toEqual([]);
  });

  it("reports failed instead of queued when persistence fails and handles the next ping", async () => {
    const sender = createIdentity();
    const recipient = createIdentity();
    registry.register(sender.hubId, sender.hubId, "Sender");
    registry.register(recipient.hubId, recipient.hubId, "Recipient");
    const { socket, next } = await connect(sender.hubId);
    database.sqlite.exec(`
      CREATE TEMP TRIGGER fail_store BEFORE INSERT ON offline_messages
      BEGIN SELECT RAISE(ABORT, 'store failed'); END;
    `);
    const envelope = directEnvelope(sender.hubId, recipient.hubId, "not-stored");
    socket.send(JSON.stringify({ type: "message", envelope }));

    expect(await next((message) => message.type === "transport_status")).toMatchObject({
      messageId: envelope.id,
      status: "failed",
    });
    expect(offlineStore.getForHub(recipient.hubId)).toEqual([]);
    socket.send(JSON.stringify({ type: "ping" }));
    await next((message) => message.type === "pong");
  });

  it("rejects malformed registration frames without crashing the relay", async () => {
    const hub = createIdentity();
    registry.register(hub.hubId, hub.hubId, "Hub");
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("Missing Relay test address");
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws`);
    sockets.push(socket);
    await new Promise<void>((resolve) => socket.once("open", () => resolve()));
    // Valid hubId but token omitted: must be rejected, never throw past the listener.
    socket.send(JSON.stringify({ type: "register", hubId: hub.hubId }));
    await new Promise<void>((resolve) => socket.once("close", () => resolve()));
    // The relay process survives and still serves a well-formed registration.
    const recovered = await connect(hub.hubId);
    expect(recovered.socket.readyState).toBe(WebSocket.OPEN);
  });

  async function connect(hubId: string): Promise<{
    socket: WebSocket;
    next: (predicate: (message: RelayServerMessage) => boolean) => Promise<RelayServerMessage>;
  }> {
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("Missing Relay test address");
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws`);
    sockets.push(socket);
    const messages: RelayServerMessage[] = [];
    const waiters = new Set<{
      predicate: (message: RelayServerMessage) => boolean;
      resolve: (message: RelayServerMessage) => void;
    }>();
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as RelayServerMessage;
      for (const waiter of waiters) {
        if (!waiter.predicate(message)) continue;
        waiters.delete(waiter);
        waiter.resolve(message);
        return;
      }
      messages.push(message);
    });
    const next = (predicate: (message: RelayServerMessage) => boolean) => {
      const index = messages.findIndex(predicate);
      if (index >= 0) return Promise.resolve(messages.splice(index, 1)[0] as RelayServerMessage);
      return new Promise<RelayServerMessage>((resolve, reject) => {
        const waiter = { predicate, resolve };
        waiters.add(waiter);
        const timer = setTimeout(() => {
          waiters.delete(waiter);
          reject(new Error("Timed out waiting for Relay test message"));
        }, 2_000);
        timer.unref();
        waiter.resolve = (message) => {
          clearTimeout(timer);
          resolve(message);
        };
      });
    };
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => {
        socket.send(
          JSON.stringify({
            type: "register",
            hubId,
            token: createHubToken(hubId, JWT_SECRET),
          }),
        );
        resolve();
      });
      socket.once("error", reject);
    });
    await next((message) => message.type === "registered");
    return { socket, next };
  }
});
