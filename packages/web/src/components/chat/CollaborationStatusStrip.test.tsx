import type { Agent, CollaborationStatus } from "@chorus/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import {
  CollaborationStatusStrip,
  CollaborationStopButton,
  confirmationSecondsLeft,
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

  /** The fixture snapshot's server time: time.startedAt + time.elapsedMs. */
  const SERVER_NOW = 1 + 65_000;

  function awaitingCall(agentId: string, messageId = `thread-${agentId}`, secondsLeft = 23) {
    return {
      messageId,
      agentId,
      round: 3,
      state: "awaiting_confirmation" as const,
      startedAt: 1,
      awaitingConfirmation: {
        threadId: messageId,
        since: 1,
        // A few ms under the mark so render latency never rounds it down.
        expiresAt: SERVER_NOW + secondsLeft * 1_000 - 0.5,
      },
    };
  }

  /** The countdown element's opening tag and visible text (separator excluded), if rendered. */
  function countdown(html: string) {
    const [, tag, text] =
      /(<span[^>]*data-testid="collaboration-confirmation-countdown"[^>]*>)<span aria-hidden="true">· <\/span>([^<]*)<\/span>/u.exec(
        html,
      ) ?? [];
    return tag === undefined ? undefined : { tag, text };
  }

  /** The whole `<span>` element starting at `opening` (nested spans balanced). */
  function elementAt(html: string, opening: string) {
    const start = html.indexOf(opening);
    if (start < 0) return undefined;
    let depth = 0;
    for (const tag of html.slice(start).matchAll(/<(\/?)span\b[^>]*>/gu)) {
      depth += tag[1] ? -1 : 1;
      if (depth === 0) return html.slice(start, start + tag.index + tag[0].length);
    }
    return undefined;
  }

  it("computes the seconds a confirmation has left", () => {
    expect(confirmationSecondsLeft(undefined, 1_000)).toBeNull();
    // Rounded up: a partial second still shows, 0 means it has expired.
    expect(confirmationSecondsLeft(31_000, 1_000)).toBe(30);
    expect(confirmationSecondsLeft(24_000, 1_001)).toBe(23);
    expect(confirmationSecondsLeft(2_000, 1_000)).toBe(1);
    expect(confirmationSecondsLeft(1_001, 1_000)).toBe(1);
    expect(confirmationSecondsLeft(1_000, 1_000)).toBeNull();
    expect(confirmationSecondsLeft(1_000, 5_000)).toBeNull();
  });

  it("shows the seconds left in a silent element outside the live region", () => {
    const html = render(status({ calls: [awaitingCall("agent-codex")] }));

    expect(html).toContain("Waiting for your confirmation: Codex");
    const timer = countdown(html);
    expect(timer?.text).toBe("23s left");
    expect(timer?.tag).toContain('role="timer"');
    expect(timer?.tag).toContain('aria-live="off"');
    // The polite status region closes before the countdown starts, so the
    // ticking number is never announced; only the waiting text is.
    const statusRegion = elementAt(html, '<span role="status"');
    expect(statusRegion).toContain("Waiting for your confirmation: Codex");
    expect(statusRegion).not.toContain("collaboration-confirmation-countdown");
    expect(statusRegion).not.toContain("left");
    // Same name and fixed-height row as before.
    expect(html).toContain('aria-label="Agent collaboration in progress"');
    expect(html).toContain("h-8");
  });

  it("uses the singular for one second and the soonest of several waits", () => {
    const html = render(
      status({
        calls: [awaitingCall("agent-claude", "t1", 20), awaitingCall("agent-codex", "t2", 1)],
      }),
    );

    expect(countdown(html)?.text).toBe("1s left");
    expect(html).not.toContain("1 seconds");
  });

  it("drops the countdown once the confirmation has expired", () => {
    const html = render(status({ calls: [awaitingCall("agent-codex", "t1", 0)] }));

    // The server removes the call at that moment; until the push lands the
    // strip keeps the waiting text but no stale number.
    expect(html).toContain("Waiting for your confirmation: Codex");
    expect(countdown(html)).toBeUndefined();
  });

  it("has Chinese countdown copy", async () => {
    await i18n.changeLanguage("zh-CN");
    const html = render(status({ calls: [awaitingCall("agent-codex", "t1", 1)] }));
    await i18n.changeLanguage("en");

    expect(html).toContain("等待你确认：Codex");
    expect(countdown(html)?.text).toBe("剩余 1 秒");
  });

  it("says which agent is waiting for the user's confirmation", () => {
    const html = render(
      status({
        calls: [
          { messageId: "r1", agentId: "agent-claude", round: 0, state: "done", startedAt: 1 },
          awaitingCall("agent-codex"),
        ],
      }),
    );

    expect(html).toContain("Waiting for your confirmation: Codex");
    // Inside the polite live region, so the change is announced.
    expect(html).toMatch(/role="status"[^]*Waiting for your confirmation: Codex/u);
    // The strip keeps its name and fixed-height single row.
    expect(html).toContain('aria-label="Agent collaboration in progress"');
    expect(html).toContain("h-8");
  });

  it("lists each waiting agent once and falls back to its id", () => {
    const html = render(
      status({
        calls: [
          awaitingCall("agent-codex", "t1"),
          awaitingCall("agent-codex", "t2"),
          awaitingCall("agent-unknown"),
        ],
      }),
    );

    expect(html).toContain("Waiting for your confirmation: Codex, agent-unknown");
  });

  it("shows no confirmation text without a waiting call, or while stopping", () => {
    const running = render(
      status({
        calls: [
          { messageId: "r1", agentId: "agent-claude", round: 0, state: "running", startedAt: 1 },
        ],
      }),
    );
    const stopping = render(
      status({ state: "stopping", stopReason: "cancelled", calls: [awaitingCall("agent-codex")] }),
    );

    expect(running).not.toContain("Waiting for your confirmation");
    expect(running).not.toContain("collaboration-awaiting-confirmation");
    expect(running).not.toContain("collaboration-confirmation-countdown");
    expect(stopping).not.toContain("collaboration-confirmation-countdown");
    expect(stopping).not.toContain("Waiting for your confirmation");
    expect(stopping).toContain("Stopping: cancelled");
  });

  it("has Chinese confirmation copy", async () => {
    await i18n.changeLanguage("zh-CN");
    const html = render(status({ calls: [awaitingCall("agent-codex")] }));
    const none = render(status());
    await i18n.changeLanguage("en");

    expect(html).toContain("等待你确认：Codex");
    expect(none).not.toContain("等待你确认");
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
