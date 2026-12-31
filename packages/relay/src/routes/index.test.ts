import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync, sign } from "node:crypto";
import { canonicalize } from "@chorus/shared";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHubToken, RegistrationChallengeStore } from "../auth.js";
import { createDatabase, type DatabaseContext } from "../db/index.js";
import { HubRegistry } from "../hub-registry.js";
import { MessageRouter } from "../message-router.js";
import { OfflineStore } from "../offline-store.js";
import { RoomManager } from "../room-manager.js";
import { OPEN_SOCKET_STATE, type RelaySocket } from "../socket.js";
import { registerRoutes } from "./index.js";

const JWT_SECRET = "relay-route-test-secret";

describe("Relay HTTP authorization and Room invitations", () => {
  let directory: string;
  let database: DatabaseContext;
  let registry: HubRegistry;
  let roomManager: RoomManager;
  let app: ReturnType<typeof Fastify>;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "chorus-relay-routes-"));
    database = createDatabase(join(directory, "relay.db"));
    registry = new HubRegistry(database);
    roomManager = new RoomManager(database);
    for (const hubId of ["hub-a", "hub-b", "hub-c"]) {
      registry.register(hubId, `public-key-${hubId}`, hubId.toUpperCase());
    }
    app = Fastify({ logger: false });
    registerRoutes(app, {
      registry,
      roomManager,
      jwtSecret: JWT_SECRET,
      maxHubs: 10,
      registrationChallenges: new RegistrationChallengeStore(),
      tokenTtlSeconds: 86_400,
    });
    await app.ready();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await app.close();
    database.sqlite.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const authorization = (hubId: string) => ({
    authorization: `Bearer ${createHubToken(hubId, JWT_SECRET)}`,
  });

  function attachSocket(hubId: string, readyState = OPEN_SOCKET_STATE) {
    const socket: RelaySocket = {
      readyState,
      send: vi.fn(),
      ping: vi.fn(),
      close: vi.fn(),
      terminate: vi.fn(),
      on: vi.fn().mockReturnThis(),
    };
    registry.setOnline(hubId, socket);
    return socket;
  }

  function registrationIdentity() {
    const keyPair = generateKeyPairSync("ed25519");
    const jwk = keyPair.publicKey.export({ format: "jwk" });
    if (!jwk.x) throw new Error("Missing test Ed25519 public key");
    return {
      hubId: Buffer.from(jwk.x, "base64url").toString("hex"),
      sign: (value: unknown) =>
        sign(null, Buffer.from(canonicalize(value), "utf8"), keyPair.privateKey).toString("base64"),
    };
  }

  async function createRoom() {
    return app.inject({
      method: "POST",
      url: "/api/rooms",
      headers: authorization("hub-a"),
      payload: { name: "Design Room", createdBy: "hub-b" },
    });
  }

  it("issues a token only after proof of Hub private-key possession", async () => {
    const identity = registrationIdentity();
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/hubs/register",
          payload: { hubId: identity.hubId, publicKey: identity.hubId, displayName: "Secure Hub" },
        })
      ).statusCode,
    ).toBe(400);

    const challengeResponse = await app.inject({
      method: "POST",
      url: "/api/hubs/challenge",
      payload: { hubId: identity.hubId, publicKey: identity.hubId, displayName: "Secure Hub" },
    });
    expect(challengeResponse.statusCode).toBe(200);
    const challenge = challengeResponse.json() as Record<string, unknown>;

    const attacker = registrationIdentity();
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/hubs/register",
          payload: { challengeId: challenge.challengeId, signature: attacker.sign(challenge) },
        })
      ).statusCode,
    ).toBe(401);

    const registered = await app.inject({
      method: "POST",
      url: "/api/hubs/register",
      payload: { challengeId: challenge.challengeId, signature: identity.sign(challenge) },
    });
    expect(registered.statusCode).toBe(201);
    expect(registered.json()).toMatchObject({
      relayHubId: identity.hubId,
      expiresInSeconds: 86_400,
    });
    expect(typeof registered.json().token).toBe("string");
    expect(registry.get(identity.hubId)?.displayName).toBe("Secure Hub");

    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/hubs/register",
          payload: { challengeId: challenge.challengeId, signature: identity.sign(challenge) },
        })
      ).statusCode,
    ).toBe(401);

    const renewalChallengeResponse = await app.inject({
      method: "POST",
      url: "/api/hubs/challenge",
      payload: { hubId: identity.hubId, publicKey: identity.hubId, displayName: "Secure Hub" },
    });
    const renewalChallenge = renewalChallengeResponse.json() as Record<string, unknown>;
    const renewed = await app.inject({
      method: "POST",
      url: "/api/hubs/register",
      payload: {
        challengeId: renewalChallenge.challengeId,
        signature: identity.sign(renewalChallenge),
      },
    });
    expect(renewed.statusCode).toBe(201);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/hubs/${identity.hubId}`,
          headers: { authorization: `Bearer ${registered.json().token as string}` },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/hubs/${identity.hubId}`,
          headers: { authorization: `Bearer ${renewed.json().token as string}` },
        })
      ).statusCode,
    ).toBe(200);
  });

  it("rejects a registration identity that is not its Ed25519 public key", async () => {
    const identity = registrationIdentity();
    const response = await app.inject({
      method: "POST",
      url: "/api/hubs/challenge",
      payload: { hubId: "spoofed-hub", publicKey: identity.hubId, displayName: "Spoofed" },
    });
    expect(response.statusCode).toBe(400);
  });

  it("rate limits registration challenges by source and Hub", async () => {
    const identity = registrationIdentity();
    let response;
    for (let attempt = 0; attempt < 11; attempt += 1) {
      response = await app.inject({
        method: "POST",
        url: "/api/hubs/challenge",
        payload: { hubId: identity.hubId, publicKey: identity.hubId, displayName: "Rate Limited" },
      });
    }
    expect(response?.statusCode).toBe(429);
    expect(response?.headers["retry-after"]).toBe("60");
  });

  it("limits challenges independently by Hub and IP until the minute boundary", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000 });
    const first = registrationIdentity().hubId;
    const second = registrationIdentity().hubId;
    const challenge = (hubId: string, remoteAddress: string) =>
      app.inject({
        method: "POST",
        url: "/api/hubs/challenge",
        remoteAddress,
        payload: { hubId, publicKey: hubId, displayName: "Hub" },
      });
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await challenge(first, "192.0.2.1")).statusCode).toBe(200);
    }
    vi.setSystemTime(60_999);
    expect((await challenge(first, "192.0.2.2")).statusCode).toBe(429);
    expect((await challenge(second, "192.0.2.1")).statusCode).toBe(429);
    expect((await challenge(second, "192.0.2.2")).statusCode).toBe(200);
    vi.setSystemTime(61_000);
    expect((await challenge(first, "192.0.2.1")).statusCode).toBe(200);
  });

  it("counts failed registration attempts per IP separately from challenges", async () => {
    const register = (remoteAddress: string) =>
      app.inject({
        method: "POST",
        url: "/api/hubs/register",
        remoteAddress,
        payload: { challengeId: "unknown", signature: "invalid" },
      });
    for (let attempt = 0; attempt < 30; attempt += 1) {
      expect((await register("192.0.2.1")).statusCode).toBe(401);
    }
    const limited = await register("192.0.2.1");
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBe("60");
    expect((await register("192.0.2.2")).statusCode).toBe(401);
    const hubId = registrationIdentity().hubId;
    const challenge = await app.inject({
      method: "POST",
      url: "/api/hubs/challenge",
      remoteAddress: "192.0.2.1",
      payload: { hubId, publicKey: hubId, displayName: "Hub" },
    });
    expect(challenge.statusCode).toBe(200);
  });

  it("allows renewal at capacity while refusing a new Hub", async () => {
    const existing = registrationIdentity();
    const newcomer = registrationIdentity();
    registry.register(existing.hubId, existing.hubId, "Existing");
    for (let i = 0; i < 6; i += 1) registry.register(`hub-${i}`, "key", "Hub");
    const register = async (identity: ReturnType<typeof registrationIdentity>) => {
      const { hubId } = identity;
      const challenge = (
        await app.inject({
          method: "POST",
          url: "/api/hubs/challenge",
          payload: { hubId, publicKey: hubId, displayName: "Hub" },
        })
      ).json();
      return app.inject({
        method: "POST",
        url: "/api/hubs/register",
        payload: { challengeId: challenge.challengeId, signature: identity.sign(challenge) },
      });
    };
    expect((await register(newcomer)).statusCode).toBe(503);
    expect(registry.get(newcomer.hubId)).toBeNull();
    expect((await register(existing)).statusCode).toBe(201);
    expect(registry.get(existing.hubId)?.authVersion).toBe(2);
    expect(registry.list()).toHaveLength(10);
  });

  it("matches the Bearer scheme case-insensitively without changing the token", async () => {
    const token = createHubToken("hub-a", JWT_SECRET);
    const lookup = (authorization: string) =>
      app.inject({ method: "GET", url: "/api/hubs/hub-a", headers: { authorization } });
    expect((await lookup(`bearer ${token}`)).statusCode).toBe(200);
    expect((await lookup(`BEARER ${token}`)).statusCode).toBe(200);
    expect((await lookup(`Bearer ${token.toLowerCase()}`)).statusCode).toBe(401);
    expect((await lookup(`Basic ${token}`)).statusCode).toBe(401);
  });

  it("requires a valid Hub token and derives the creator from it", async () => {
    expect(
      (await app.inject({ method: "POST", url: "/api/rooms", payload: { name: "Room" } }))
        .statusCode,
    ).toBe(401);

    const response = await createRoom();
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ name: "Design Room", createdBy: "hub-a" });
  });

  it("keeps an invited Hub out of the Room until it accepts", async () => {
    const room = (await createRoom()).json() as { id: string };
    const invite = await app.inject({
      method: "POST",
      url: `/api/rooms/${room.id}/invite`,
      headers: authorization("hub-a"),
      payload: { hubId: "hub-b" },
    });
    expect(invite.statusCode).toBe(201);
    expect(invite.json()).toMatchObject({
      invitation: { roomId: room.id, inviteeHubId: "hub-b", status: "pending" },
    });
    expect(roomManager.isMember(room.id, "hub-b")).toBe(false);

    const beforeAccept = await app.inject({
      method: "GET",
      url: `/api/rooms/${room.id}`,
      headers: authorization("hub-b"),
    });
    expect(beforeAccept.statusCode).toBe(403);

    const invitations = await app.inject({
      method: "GET",
      url: "/api/room-invitations",
      headers: authorization("hub-b"),
    });
    expect(invitations.json()).toMatchObject({
      invitations: [{ roomId: room.id, status: "pending", roomName: "Design Room" }],
    });

    const accepted = await app.inject({
      method: "POST",
      url: `/api/rooms/${room.id}/join`,
      headers: authorization("hub-b"),
      payload: { hubId: "hub-c" },
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toMatchObject({ invitation: { status: "accepted" } });
    expect(roomManager.isMember(room.id, "hub-b")).toBe(true);
    expect(roomManager.isMember(room.id, "hub-c")).toBe(false);

    const retried = await app.inject({
      method: "POST",
      url: `/api/rooms/${room.id}/join`,
      headers: authorization("hub-b"),
    });
    expect(retried.statusCode).toBe(200);
    expect(retried.json()).toMatchObject({
      invitation: { status: "accepted" },
      room: { id: room.id },
    });

    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/rooms/${room.id}/decline`,
          headers: authorization("hub-b"),
        })
      ).statusCode,
    ).toBe(400);
  });

  it("keeps a persisted invitation successful when the live notification fails", async () => {
    const room = (await createRoom()).json() as { id: string };
    const invited = attachSocket("hub-b");
    vi.mocked(invited.send).mockImplementationOnce(() => {
      throw new Error("Socket write failed");
    });
    const response = await app.inject({
      method: "POST",
      url: `/api/rooms/${room.id}/invite`,
      headers: authorization("hub-a"),
      payload: { hubId: "hub-b" },
    });

    expect(invited.send).toHaveBeenCalledOnce();
    expect(roomManager.listInvitations("hub-b")).toEqual([
      expect.objectContaining({ roomId: room.id, status: "pending" }),
    ]);
    expect(response.statusCode).toBe(201);
  });

  it("supports decline without granting membership", async () => {
    const room = (await createRoom()).json() as { id: string };
    await app.inject({
      method: "POST",
      url: `/api/rooms/${room.id}/invite`,
      headers: authorization("hub-a"),
      payload: { hubId: "hub-b" },
    });
    const declined = await app.inject({
      method: "POST",
      url: `/api/rooms/${room.id}/decline`,
      headers: authorization("hub-b"),
    });
    expect(declined.statusCode).toBe(200);
    expect(declined.json()).toMatchObject({ invitation: { status: "declined" } });
    expect(roomManager.isMember(room.id, "hub-b")).toBe(false);

    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/rooms/${room.id}/join`,
          headers: authorization("hub-b"),
        })
      ).statusCode,
    ).toBe(400);
  });

  it("rejects Room reads and invitations from non-members", async () => {
    const room = (await createRoom()).json() as { id: string };
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/rooms/${room.id}`,
          headers: authorization("hub-b"),
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/rooms/${room.id}/invite`,
          headers: authorization("hub-b"),
          payload: { hubId: "hub-c" },
        })
      ).statusCode,
    ).toBe(403);
  });

  it("rejects Room messages from a Hub that has not accepted its invitation", async () => {
    const room = (await createRoom()).json() as { id: string };
    await app.inject({
      method: "POST",
      url: `/api/rooms/${room.id}/invite`,
      headers: authorization("hub-a"),
      payload: { hubId: "hub-b" },
    });
    const router = new MessageRouter(roomManager);
    const offlineStore = new OfflineStore(database);
    expect(() =>
      router.routeMessage(
        {
          id: "message-from-pending-hub",
          from: "hub-b",
          to: `room:${room.id}`,
          type: "group",
          timestamp: Date.now(),
          relayTimestamp: Date.now(),
          nonce: "nonce",
          ciphertext: "ciphertext",
          signature: "signature",
        },
        registry,
        offlineStore,
      ),
    ).toThrow("Room membership required");
    expect(offlineStore.getForHub("hub-a")).toEqual([]);
  });

  it("expires and revokes invitations without granting membership", async () => {
    const firstRoom = (await createRoom()).json() as { id: string };
    roomManager.inviteToRoom(firstRoom.id, "hub-b", "hub-a", -1);
    expect(roomManager.listInvitations("hub-b")[0]?.status).toBe("expired");
    expect(() => roomManager.respondToInvitation(firstRoom.id, "hub-b", "accepted")).toThrow(
      "Pending Room invitation not found",
    );

    const secondRoom = (
      await app.inject({
        method: "POST",
        url: "/api/rooms",
        headers: authorization("hub-a"),
        payload: { name: "Revocable Room" },
      })
    ).json() as { id: string };
    await app.inject({
      method: "POST",
      url: `/api/rooms/${secondRoom.id}/invite`,
      headers: authorization("hub-a"),
      payload: { hubId: "hub-b" },
    });
    const revoked = await app.inject({
      method: "DELETE",
      url: `/api/rooms/${secondRoom.id}/invitations/hub-b`,
      headers: authorization("hub-a"),
    });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json()).toMatchObject({ invitation: { status: "revoked" } });
    expect(roomManager.isMember(secondRoom.id, "hub-b")).toBe(false);
  });

  it("discovers registered Hubs as offline without sockets and unknown Hubs as offline ids", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/hubs/discover",
      headers: authorization("hub-a"),
      payload: { hubIds: ["hub-b", "hub-missing"] },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { hubs: Array<Record<string, unknown>> };
    expect(body.hubs).toHaveLength(2);
    expect(body.hubs[0]).toEqual({ ...registry.get("hub-b"), online: false });
    expect(body.hubs[0]).toMatchObject({
      hubId: "hub-b",
      publicKey: "public-key-hub-b",
      displayName: "HUB-B",
    });
    expect(body.hubs[1]).toEqual({ hubId: "hub-missing", online: false });
  });

  it("reports only open sockets as online during discovery", async () => {
    attachSocket("hub-b");
    attachSocket("hub-c", 2); // CLOSING, before the close listener removes it.
    const response = await app.inject({
      method: "POST",
      url: "/api/hubs/discover",
      headers: authorization("hub-a"),
      payload: { hubIds: ["hub-b", "hub-c"] },
    });
    expect(response.json()).toMatchObject({
      hubs: [
        { hubId: "hub-b", online: true },
        { hubId: "hub-c", online: false },
      ],
    });
  });

  it("rejects unauthenticated discovery and malformed hubIds", async () => {
    const unauthenticated = await app.inject({
      method: "POST",
      url: "/api/hubs/discover",
      payload: { hubIds: ["hub-b"] },
    });
    expect(unauthenticated.statusCode).toBe(401);
    expect(unauthenticated.json()).toEqual({ error: "Valid Hub authentication is required" });

    for (const hubIds of ["hub-b", ["hub-b", 42], undefined]) {
      const malformed = await app.inject({
        method: "POST",
        url: "/api/hubs/discover",
        headers: authorization("hub-a"),
        payload: { hubIds },
      });
      expect(malformed.statusCode).toBe(400);
      expect(malformed.json()).toEqual({ error: "hubIds must be an array of strings" });
    }
  });

  it("broadcasts offline once when an online Hub unregisters", async () => {
    const observer = attachSocket("hub-b");
    const departing = attachSocket("hub-a");
    const response = await app.inject({
      method: "DELETE",
      url: "/api/hubs/hub-a",
      headers: authorization("hub-a"),
    });
    expect(response.statusCode).toBe(204);
    expect(departing.close).toHaveBeenCalledOnce();
    expect(observer.send).toHaveBeenCalledOnce();
    expect(JSON.parse(vi.mocked(observer.send).mock.calls[0]?.[0] ?? "null")).toMatchObject({
      type: "presence",
      hubId: "hub-a",
      status: "offline",
    });
  });

  it("lets a Hub unregister itself", async () => {
    const observer = attachSocket("hub-b");
    const response = await app.inject({
      method: "DELETE",
      url: "/api/hubs/hub-a",
      headers: authorization("hub-a"),
    });
    expect(response.statusCode).toBe(204);
    expect(response.body).toBe("");
    expect(registry.get("hub-a")).toBeNull();
    expect(registry.get("hub-b")).not.toBeNull();
    expect(observer.send).not.toHaveBeenCalled();
  });

  it("forbids unregistering another Hub and requires authentication", async () => {
    const forbidden = await app.inject({
      method: "DELETE",
      url: "/api/hubs/hub-b",
      headers: authorization("hub-a"),
    });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json()).toEqual({ error: "A Hub can only unregister itself" });
    expect(registry.get("hub-b")).not.toBeNull();

    const unauthenticated = await app.inject({ method: "DELETE", url: "/api/hubs/hub-a" });
    expect(unauthenticated.statusCode).toBe(401);
    expect(registry.get("hub-a")).not.toBeNull();
  });

  it("rejects a token issued before unregister after the Hub re-registers", async () => {
    const oldAuthorization = authorization("hub-a");
    expect(
      (await app.inject({ method: "DELETE", url: "/api/hubs/hub-a", headers: oldAuthorization }))
        .statusCode,
    ).toBe(204);
    registry.register("hub-a", "public-key-hub-a", "HUB-A");

    const response = await app.inject({
      method: "GET",
      url: "/api/hubs/hub-b",
      headers: oldAuthorization,
    });
    expect(response.statusCode).toBe(401);
  });

  it("returns 404 when the Hub record disappears before it can be unregistered", async () => {
    // Authentication requires a registered Hub, so simulate a concurrent unregister
    // that removes the record between the auth check and the delete.
    const unregister = registry.unregister.bind(registry);
    vi.spyOn(registry, "unregister").mockImplementationOnce((hubId) => {
      unregister(hubId);
      return unregister(hubId);
    });
    const response = await app.inject({
      method: "DELETE",
      url: "/api/hubs/hub-a",
      headers: authorization("hub-a"),
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: "Hub not found" });
  });

  it("lets a member leave a Room and returns the remaining members", async () => {
    const remaining = attachSocket("hub-a");
    const room = (await createRoom()).json() as { id: string };
    roomManager.inviteToRoom(room.id, "hub-b", "hub-a");
    roomManager.respondToInvitation(room.id, "hub-b", "accepted");

    const response = await app.inject({
      method: "POST",
      url: `/api/rooms/${room.id}/leave`,
      headers: authorization("hub-b"),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { members: Array<{ hubId: string }> };
    expect(body.members.map((member) => member.hubId)).toEqual(["hub-a"]);
    expect(body.members[0]).toMatchObject({ hubId: "hub-a", displayName: "HUB-A" });
    expect(roomManager.isMember(room.id, "hub-b")).toBe(false);
    expect(remaining.send).toHaveBeenCalledOnce();
    expect(JSON.parse(vi.mocked(remaining.send).mock.calls[0]?.[0] ?? "null")).toEqual({
      type: "room:event",
      roomId: room.id,
      event: "leave",
      hubId: "hub-b",
    });
  });

  it("rejects leaving a Room for non-members, missing Rooms, and unauthenticated callers", async () => {
    const room = (await createRoom()).json() as { id: string };

    const nonMember = await app.inject({
      method: "POST",
      url: `/api/rooms/${room.id}/leave`,
      headers: authorization("hub-b"),
    });
    expect(nonMember.statusCode).toBe(403);
    expect(nonMember.json()).toEqual({ error: "Room membership required" });

    const missing = await app.inject({
      method: "POST",
      url: "/api/rooms/missing-room/leave",
      headers: authorization("hub-a"),
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: "Room not found" });

    const unauthenticated = await app.inject({
      method: "POST",
      url: `/api/rooms/${room.id}/leave`,
    });
    expect(unauthenticated.statusCode).toBe(401);
    expect(roomManager.isMember(room.id, "hub-a")).toBe(true);
  });

  it("reports health with the registered Hub count without authentication", async () => {
    const response = await app.inject({ method: "GET", url: "/api/health" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, hubs: 3 });

    registry.register("hub-d", "public-key-hub-d", "HUB-D");
    expect((await app.inject({ method: "GET", url: "/api/health" })).json()).toEqual({
      ok: true,
      hubs: 4,
    });
  });

  it("rejects joining a Room without an invitation", async () => {
    const room = (await createRoom()).json() as { id: string };
    const response = await app.inject({
      method: "POST",
      url: `/api/rooms/${room.id}/join`,
      headers: authorization("hub-b"),
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "Pending Room invitation not found" });
    expect(roomManager.isMember(room.id, "hub-b")).toBe(false);
  });

  it("lets the creator read the Room with its members", async () => {
    const room = (await createRoom()).json() as { id: string };
    const response = await app.inject({
      method: "GET",
      url: `/api/rooms/${room.id}`,
      headers: authorization("hub-a"),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      id: string;
      name: string;
      createdBy: string;
      members: Array<{ hubId: string }>;
    };
    expect(body).toMatchObject({ id: room.id, name: "Design Room", createdBy: "hub-a" });
    expect(Array.isArray(body.members)).toBe(true);
    expect(body.members).toEqual([
      expect.objectContaining({
        hubId: "hub-a",
        publicKey: "public-key-hub-a",
        displayName: "HUB-A",
      }),
    ]);
  });
});
