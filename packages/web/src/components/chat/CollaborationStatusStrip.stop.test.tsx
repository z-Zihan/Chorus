import type { Agent, CollaborationStatus } from "@chorus/shared";
import type * as React from "react";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

// Call the strip as a plain function (no DOM in this suite) to reach the
// button's click handler: stub the hooks it uses outside a render.
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof React>();
  return {
    ...actual,
    useState: <T,>(init: T | (() => T)) => [
      typeof init === "function" ? (init as () => T)() : init,
      () => {},
    ],
    useEffect: () => {},
  };
});
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const { CollaborationStatusStrip, CollaborationStopButton } =
  await import("./CollaborationStatusStrip");

function findStopButton(node: ReactNode): ReactElement<{ onStop: () => void }> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findStopButton(child);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement<{ children?: ReactNode }>(node)) return undefined;
  if (node.type === CollaborationStopButton) return node as ReactElement<{ onStop: () => void }>;
  return findStopButton(node.props.children);
}

const status: CollaborationStatus = {
  conversationId: "c1",
  active: true,
  runs: [
    {
      runId: "run-1",
      state: "running",
      initiator: { type: "user", messageId: "m-user", agentIds: ["agent-claude"] },
      participants: ["agent-claude"],
      rounds: { used: 1, max: 12, remaining: 11, limitReached: false },
      time: {
        startedAt: 1,
        elapsedMs: 1_000,
        limitMs: 1_200_000,
        remainingMs: 1_199_000,
        callTimeoutMs: 300_000,
      },
      calls: [],
      lastActivityAt: 1,
    },
  ],
};

describe("CollaborationStatusStrip stop wiring", () => {
  it("stops the shown run by its root user message id", () => {
    const onStop = vi.fn();
    const tree = CollaborationStatusStrip({
      status,
      receivedAt: Date.now(),
      agents: [] as Agent[],
      onStop,
    });

    findStopButton(tree)?.props.onStop();

    expect(onStop).toHaveBeenCalledExactlyOnceWith("m-user");
  });
});
