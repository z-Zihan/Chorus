import type { AppConfig, HubEnvelope } from "@chorus/shared";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import type { AgentRegistry as AgentRegistryType } from "../agent/registry.js";
import { AgentRegistry } from "../agent/registry.js";
import { AgentRuntime } from "../agent/runtime.js";
import { createDatabase, type DatabaseContext } from "../db/index.js";
import { Repository } from "../db/repository.js";
import { EventHub } from "../ws/events.js";
import type { ConnectionManager } from "./connection-manager.js";
import { generateHubKeypair } from "./crypto.js";
import type { DirectoryService } from "./directory.js";
import type { HubIdentity } from "./identity.js";
import { HubMessageRouter } from "./message-router.js";
import type { RelayClient } from "./relay-client.js";
import { TrustStore } from "./trust-store.js";

/**
 * Inbound cross-Hub `chat` (a non-reply chat payload), end to end across two
 * real HubMessageRouter instances joined by an in-memory transport:
 *
 *   Hub A ── chat (conversationId = relayRoomId) ──▶ Hub B (real Repository / runtime)
 *
 * On the wire the conversation id is the Room's relay id. Hub B's local
 * cross_hub conversation has its own locally generated id. These tests pin
 * what Hub B does with that id today.
 *
 * Note: nothing in this codebase sends a non-reply `chat` (user messages to
 * remote agents travel as a2a_call). The sender here builds the payload by
 * hand through HubMessageRouter.handleOutbound, the way a peer would.
 */

const config: AppConfig = {
  port: 0,
  dbPath: ":memory:",
  cors: { origin: [] },
  auth: { enabled: false, tokens: {} },
  history: { maxMessages: 20, maxTokens: 8_000 },
  agents: [{ id: "callee", name: "Callee", type: "mock", config: { delayMs: 0 } }],
};

const RELAY_ROOM_ID = "relay-room-1";
/** The Room id both Hubs put on the wire for the current test. */
let wireRoomId = RELAY_ROOM_ID;

type Keypair = Awaited<ReturnType<typeof generateHubKeypair>>;

function identityOf(keys: Keypair): HubIdentity {
  return {
    hubId: keys.publicKey,
    getPublicKey: () => keys.publicKey,
    getSecretKey: async () => keys.secretKey,
  } as HubIdentity;
}

function relayStub(): RelayClient {
  return {
    onMessage: vi.fn(() => () => undefined),
    onOfflineMessages: vi.fn(() => () => undefined),
    onPresence: vi.fn(() => () => undefined),
    sendTransportReceipt: vi.fn(),
  } as unknown as RelayClient;
}

describe("HubMessageRouter receiving a cross-Hub chat", () => {
  let database: DatabaseContext;
  let repository: Repository;
  let registry: AgentRegistry;
  let runtime: AgentRuntime;
  let hubA: Keypair;
  let hubB: Keypair;
  let routerA: HubMessageRouter;
  let routerB: HubMessageRouter;
  let routingErrors: unknown[];
  let outboundB: MockInstance<HubMessageRouter["handleOutbound"]>;
  let calleeHandleMessage: MockInstance;

  beforeEach(async () => {
    [hubA, hubB] = await Promise.all([generateHubKeypair(), generateHubKeypair()]);
    routingErrors = [];

    database = createDatabase(":memory:");
    repository = new Repository(database);
    await repository.getOrCreateLocalUser("Hub B User");
    registry = new AgentRegistry(repository);
    await registry.initialize(config.agents);
    wireRoomId = RELAY_ROOM_ID;
    // Local agents default to private; the Room-visible target passes authorize.
    await setCalleeVisibility("room");
    runtime = new AgentRuntime(repository, registry, new EventHub(), config);

    const routers = new Map<string, HubMessageRouter>();
    const relayA = relayStub();
    const relayB = relayStub();
    const transport = (): ConnectionManager =>
      ({
        getActivePath: vi.fn(() => "p2p"),
        sendEnvelope: vi.fn(async (toHubId: string, envelope: HubEnvelope) => {
          const target = routers.get(toHubId);
          if (!target) return false;
          const relay = toHubId === hubB.publicKey ? relayB : relayA;
          void target.onEnvelope(envelope, relay).catch((error: unknown) => {
            routingErrors.push(error);
          });
          return true;
        }),
      }) as unknown as ConnectionManager;
    // Key lookup + Room membership: each Hub sees only its peer, only in the wire Room.
    const routerRegistry = (peer: Keypair): AgentRegistryType =>
      ({
        getHubPublicKey: vi.fn((hubId: string) => (hubId === peer.publicKey ? hubId : undefined)),
        setHubPublicKey: vi.fn(),
        isHubInRoom: vi.fn(
          (roomId: string, hubId: string) => roomId === wireRoomId && hubId === peer.publicKey,
        ),
      }) as unknown as AgentRegistryType;

    const trustA = new TrustStore();
    trustA.completePairing(hubB.publicKey, {
      userId: "user-b",
      userName: "User B",
      userPublicKey: hubB.publicKey,
    });
    const trustB = new TrustStore();
    trustB.completePairing(hubA.publicKey, {
      userId: "user-a",
      userName: "User A",
      userPublicKey: hubA.publicKey,
    });

    // Hub A sends the chat and receives B's chat reply, which passes A's own
    // authorize, so A has its copy of the Room (under a different local id).
    // getConversation is empty so the wire id is exactly the id it is given.
    routerA = new HubMessageRouter(
      identityOf(hubA),
      routerRegistry(hubB),
      {} as AgentRuntime,
      relayA,
      transport(),
      { id: "user-a", name: "User A" },
      {} as DirectoryService,
      trustA,
      {
        getConversation: vi.fn(() => undefined),
        listRoomIds: vi.fn(() => []),
        listConversations: vi.fn(() => [
          { id: "hub-a-local-room", type: "cross_hub", relayRoomId: wireRoomId },
        ]),
      } as unknown as Repository,
    );
    // Hub B: the real Repository backs both authorization and the runtime.
    routerB = new HubMessageRouter(
      identityOf(hubB),
      routerRegistry(hubA),
      runtime,
      relayB,
      transport(),
      { id: "user-b", name: "User B" },
      {} as DirectoryService,
      trustB,
      repository,
    );
    routers.set(hubA.publicKey, routerA);
    routers.set(hubB.publicKey, routerB);
    outboundB = vi.spyOn(routerB, "handleOutbound");
  });

  afterEach(() => {
    routerA.destroy();
    routerB.destroy();
    database.sqlite.close();
    vi.restoreAllMocks();
  });

  /** Updating an agent re-registers it, so the spy is re-attached to the new adapter. */
  async function setCalleeVisibility(visibility: "private" | "room") {
    await registry.update("callee", { visibility });
    const callee = registry.getAdapter("callee");
    if (!callee) throw new Error("Missing callee adapter");
    calleeHandleMessage = vi.spyOn(callee, "handleMessage");
  }

  /** A cross_hub conversation on Hub B; by default its local id differs from the relay id. */
  function createRoom(options: { sameId?: boolean } = {}) {
    const room = repository.createConversation(
      "Cross-Hub room",
      "cross_hub",
      ["callee"],
      RELAY_ROOM_ID,
    );
    if (options.sameId) {
      database.sqlite
        .prepare("UPDATE conversations SET relay_room_id = ? WHERE id = ?")
        .run(room.id, room.id);
      wireRoomId = room.id;
    }
    return { localId: room.id, wireId: wireRoomId };
  }

  async function sendChat(wireId: string, content: string, toAgentId?: string) {
    const messageId = crypto.randomUUID();
    await routerA.handleOutbound(
      hubB.publicKey,
      { messageType: "chat", messageId, content, ...(toAgentId ? { toAgentId } : {}) },
      wireId,
    );
    return messageId;
  }

  function repliesFromB(messageId: string) {
    return outboundB.mock.calls
      .map(([toHubId, message]) => ({ toHubId, message }))
      .filter(
        ({ message }) =>
          typeof message !== "string" &&
          (message.metadata?.correlationId === messageId ||
            message.metadata?.messageId === messageId),
      )
      .map(({ toHubId, message }) => ({
        toHubId,
        ...(message as Exclude<typeof message, string>),
      }));
  }

  const acks = (messageId: string) =>
    repliesFromB(messageId)
      .filter((reply) => reply.messageType === "delivery_ack")
      .map((reply) => reply.metadata?.status);
  const chatReplies = (messageId: string) =>
    repliesFromB(messageId).filter((reply) => reply.messageType === "chat");

  it("fails a chat whose wire id is the relay Room id, because it is used as the local conversation id", async () => {
    const { localId, wireId } = createRoom();
    expect(localId).not.toBe(wireId);

    const messageId = await sendChat(wireId, "hello from Hub A", "callee");

    await vi.waitFor(() => expect(acks(messageId)).toEqual(["accepted", "error"]));
    // authorize resolved the Room (accepted), but the runtime could not find
    // a conversation with the relay id and the reply is an error.
    expect(chatReplies(messageId)).toEqual([
      expect.objectContaining({
        toHubId: hubA.publicKey,
        conversationId: wireId,
        content: "Conversation not found",
        metadata: { correlationId: messageId, error: true },
      }),
    ]);
    // Hub B's agent never ran and nothing was written to the local conversation.
    expect(calleeHandleMessage).not.toHaveBeenCalled();
    expect(repository.listMessages(localId)).toEqual([]);
    // Fails closed: answered, not thrown.
    expect(routingErrors).toEqual([]);
  });

  it("handles the same chat when the relay Room id equals the local conversation id", async () => {
    const { localId, wireId } = createRoom({ sameId: true });

    const messageId = await sendChat(wireId, "hello from Hub A", "callee");

    await vi.waitFor(() => expect(acks(messageId)).toEqual(["accepted", "done"]));
    expect(calleeHandleMessage).toHaveBeenCalledTimes(1);
    const [reply] = chatReplies(messageId);
    expect(reply).toMatchObject({
      toHubId: hubA.publicKey,
      metadata: { correlationId: messageId, error: false },
    });
    expect(reply?.content).toBeTruthy();
    const stored = repository.listMessages(localId);
    expect(stored.map((message) => message.fromType)).toEqual(["user", "agent"]);
    expect(stored[1]?.content).toBe(reply?.content);
    expect(routingErrors).toEqual([]);
  });

  it("documents the gap behind the mapping: the Room's A2A permission does not gate a chat", async () => {
    // Only reachable today when the ids coincide. An inbound a2a_call into a
    // Room set to "deny" is refused; a chat is handled as the local user's
    // own message, which that permission never gates.
    const { localId, wireId } = createRoom({ sameId: true });
    runtime.setA2APermission(localId, "deny");

    const messageId = await sendChat(wireId, "hello from Hub A", "callee");

    await vi.waitFor(() => expect(acks(messageId)).toEqual(["accepted", "done"]));
    expect(calleeHandleMessage).toHaveBeenCalledTimes(1);
    expect(routingErrors).toEqual([]);
  });

  it("documents the gap behind the mapping: a chat with no target reaches a private agent, recorded as the local user", async () => {
    // Only reachable today when the ids coincide; mapping relay id → local id
    // would make this the normal path.
    await setCalleeVisibility("private");
    const { localId, wireId } = createRoom({ sameId: true });

    const messageId = await sendChat(wireId, "hello from Hub A");

    await vi.waitFor(() => expect(acks(messageId)).toEqual(["accepted", "done"]));
    // authorize only checks target visibility when a target is named; the
    // runtime then picks the conversation's first agent, private or not.
    expect(calleeHandleMessage).toHaveBeenCalledTimes(1);
    // The peer's text is stored as if Hub B's own user had typed it.
    expect(repository.listMessages(localId)[0]).toMatchObject({
      fromType: "user",
      fromId: "user",
      content: "hello from Hub A",
    });
    expect(routingErrors).toEqual([]);
  });

  it("still denies a named private target before the runtime is reached", async () => {
    await setCalleeVisibility("private");
    const { wireId } = createRoom({ sameId: true });

    const messageId = await sendChat(wireId, "hello from Hub A", "callee");

    await vi.waitFor(() => expect(acks(messageId)).toEqual(["denied"]));
    expect(chatReplies(messageId)).toEqual([]);
    expect(calleeHandleMessage).not.toHaveBeenCalled();
    expect(routingErrors).toEqual([]);
  });
});
