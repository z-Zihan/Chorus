import type { Agent, CollaborationStatus } from "@chorus/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import {
  CollaborationStatusStrip,
  CollaborationStopButton,
  formatCollaborationElapsed,
} from "./CollaborationStatusStrip";

const agents = [
  { id: "agent-claude", name: "Claude" },
  { id: "agent-codex", name: "Codex" },
] as Agent[];

function status(overrides: Partial<CollaborationStatus["runs"][number]> = {}): CollaborationStatus {
  return {
    conversationId: "c1",
    active: true,
    runs: [
      {
        runId: "run-1",
        state: "running",
        initiator: { type: "user", messageId: "m-user", agentIds: ["agent-claude"] },
        participants: ["agent-claude", "agent-codex"],
        rounds: { used: 2, max: 12, remaining: 10, limitReached: false },
        time: {
          startedAt: 1,
          elapsedMs: 65_000,
          limitMs: 1_200_000,
          remainingMs: 1_135_000,
          callTimeoutMs: 300_000,
        },
        calls: [],
        lastActivityAt: 1,
        ...overrides,
      },
    ],
  };
}

function render(value: CollaborationStatus | null, onStop?: (messageId: string) => void) {
  return renderToStaticMarkup(
    <CollaborationStatusStrip
      status={value}
      receivedAt={Date.now()}
      agents={agents}
      onStop={onStop}
    />,
  );
}

/** The stop button's opening tag and its text (= its accessible name: no aria-label). */
function stopButton(html: string) {
  const [, tag = "", text = ""] = /(<button[^>]*>)([^<]*)<\/button>/u.exec(html) ?? [];
  return { tag, text };
}

describe("CollaborationStatusStrip", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("en");
  });
  afterAll(async () => {
    await i18n.changeLanguage("en");
  });

  it("renders nothing without an active collaboration", () => {
    expect(render(null)).toBe("");
    expect(render({ conversationId: "c1", active: false, runs: [] })).toBe("");
  });

  it("shows participants, round N/M and elapsed time with accessible names", () => {
    const html = render(status());

    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="Agent collaboration in progress"');
    expect(html).toContain("Participants: Claude, Codex");
    expect(html).toContain("Round 2/12");
    expect(html).toContain('role="timer"');
    expect(html).toContain('aria-label="Elapsed time 1:05"');
    expect(html).not.toContain("Stopping");
  });

  it("reflects a newer snapshot, including the stopping state", () => {
    const before = render(status());
    const after = render(
      status({
        state: "stopping",
        stopReason: "cancelled",
        rounds: { used: 3, max: 12, remaining: 9, limitReached: false },
      }),
    );

    expect(before).toContain("Round 2/12");
    expect(after).toContain("Round 3/12");
    expect(after).toContain("Stopping: cancelled");
  });

  it("falls back to agent ids and counts concurrent runs", () => {
    const value = status({ participants: ["agent-unknown"] });
    value.runs.unshift({ ...value.runs[0], runId: "run-0" });

    const html = render(value);

    expect(html).toContain("agent-unknown");
    expect(html).toContain("+1 more run");
  });

  it("has Chinese copy", async () => {
    await i18n.changeLanguage("zh-CN");
    const html = render(status({ state: "stopping", stopReason: "task_timeout" }));
    await i18n.changeLanguage("en");

    expect(html).toContain("Agent 协作进行中");
    expect(html).toContain("第 2/12 轮");
    expect(html).toContain("已用时 1:05");
    expect(html).toContain("正在停止：已达时间上限");
  });

  it("offers a named stop button only when a stop handler is wired", () => {
    expect(render(status())).not.toContain("<button");

    const { tag, text } = stopButton(render(status(), () => {}));
    expect(text).toBe("Stop collaboration");
    expect(tag).toContain('type="button"');
    expect(tag).not.toContain("aria-label");
    expect(tag).not.toContain(' disabled=""');
    // Clickable through the pointer-events-none overlay, and no taller than the h-8 pill.
    expect(tag).toContain("pointer-events-auto");
    expect(tag).toContain("h-6");
  });

  it("disables the button and says so while the run is stopping", () => {
    const { tag, text } = stopButton(
      render(status({ state: "stopping", stopReason: "cancelled" }), () => {}),
    );
    expect(text).toBe("Stopping…");
    expect(tag).toContain(' disabled=""');
  });

  it("calls the stop handler on click, but not while stopping", () => {
    const onStop = vi.fn();
    CollaborationStopButton({ stopping: false, label: "Stop", onStop }).props.onClick();
    expect(onStop).toHaveBeenCalledTimes(1);

    const disabled = CollaborationStopButton({ stopping: true, label: "Stopping", onStop });
    expect(disabled.props.disabled).toBe(true);
    expect(disabled.props.onClick).toBeUndefined();
  });

  it("has Chinese stop copy", async () => {
    await i18n.changeLanguage("zh-CN");
    const idle = stopButton(render(status(), () => {}));
    const stopping = stopButton(render(status({ state: "stopping" }), () => {}));
    await i18n.changeLanguage("en");

    expect(idle.text).toBe("停止协作");
    expect(stopping.text).toBe("正在停止…");
    expect(stopping.tag).toContain(' disabled=""');
  });

  it("formats elapsed time compactly", () => {
    expect(formatCollaborationElapsed(-5)).toBe("0:00");
    expect(formatCollaborationElapsed(59_999)).toBe("0:59");
    expect(formatCollaborationElapsed(3_725_000)).toBe("1:02:05");
  });
});
