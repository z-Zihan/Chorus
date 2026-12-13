import type { Agent } from "@chorus/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { Message } from "@/store/chatStore";
import { MessageBubble } from "./MessageBubble";

const agents = [
  { id: "agent-caller", name: "Caller", status: "online", ownerType: "local" },
  { id: "agent-callee", name: "Callee", status: "online", ownerType: "local" },
] as Agent[];

// Server rendering reads zustand's initial snapshot, so feed the selector directly.
vi.mock("@/store/agentStore", () => ({
  useAgentStore: <T,>(selector: (state: { agents: Agent[] }) => T) => selector({ agents }),
}));

function notice(content: string, metadata?: Record<string, unknown>): Message {
  return {
    id: "notice-1",
    conversationId: "conversation-1",
    fromType: "agent",
    fromId: "chorus-system",
    content: `[system] ${content}`,
    timestamp: 0,
    status: "done",
    ...(metadata ? { metadata } : {}),
  };
}

function render(message: Message) {
  return renderToStaticMarkup(<MessageBubble message={message} />);
}

/** Visible text of the rendered markup, with list items separated by " | ". */
function text(html: string) {
  return html
    .replace(/<\/li><li>/gu, " | ")
    .replace(/<[^>]+>/gu, " ")
    .replace(/&#x27;/gu, "'")
    .replace(/\s+/gu, " ")
    .trim();
}

function listItems(html: string) {
  return [...html.matchAll(/<li>([^<]*)<\/li>/gu)].map((match) =>
    match[1]?.replace(/&#x27;/gu, "'"),
  );
}

const PILL =
  '<div class="flex justify-center py-2"><span role="status" class="max-w-[90%] rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1 text-center text-xs leading-5 text-[var(--text-tertiary)]">';

const roundLimitHops = [
  {
    fromAgentId: "agent-callee",
    toAgentId: "agent-caller",
    parentMessageId: "reply-2",
    reason: "round_limit",
  },
  { fromAgentId: "agent-caller", toAgentId: "agent-third", reason: "blocked" },
];

describe("MessageBubble system notices", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  afterAll(async () => {
    await i18n.changeLanguage("en");
  });

  describe("legacy notices without the new metadata", () => {
    it("keeps a plain notice as its content in the pill", () => {
      expect(render(notice("Something happened."))).toBe(`${PILL}Something happened.</span></div>`);
    });

    it.each([
      [
        "en",
        "a2a_round_limit",
        "Automatic collaboration stopped at the 4-round limit. Refine and resend the task, or change the limit in Settings.",
      ],
      ["zh-CN", "a2a_round_limit", "自动协作已达到 4 轮上限并停止。"],
      [
        "en",
        "a2a_task_timeout",
        "Automatic collaboration stopped at the 20-minute task limit. Narrow the task and resend it.",
      ],
      ["zh-CN", "a2a_task_timeout", "自动协作已达到 20 分钟总时限并停止。"],
    ])("keeps the %s %s notice as a pill without a list", async (language, kind, expected) => {
      await i18n.changeLanguage(language);
      const html = render(
        notice("stopped", {
          systemNotice: kind,
          ...(kind === "a2a_round_limit" ? { a2aMaxRounds: 4 } : { a2aTaskTimeoutMinutes: 20 }),
        }),
      );
      expect(html.startsWith(PILL)).toBe(true);
      expect(html).not.toContain("<ul");
      expect(text(html)).toContain(expected);
    });
  });

  describe("round-limit and timeout notices with unanswered hops", () => {
    it("appends the unanswered list to the round-limit notice (en)", () => {
      const html = render(
        notice("stopped. Unanswered requests: ...", {
          systemNotice: "a2a_round_limit",
          a2aMaxRounds: 1,
          a2aUnansweredHops: roundLimitHops,
        }),
      );
      expect(text(html)).toContain("Automatic collaboration stopped at the 1-round limit.");
      expect(listItems(html)).toEqual([
        "Caller (asked by Callee) — round limit reached",
        "agent-third (asked by Caller) — blocked by the A2A permission gate",
      ]);
      // The list is labelled by its visible heading and never nested inside the inline pill.
      const titleId = /<p id="([^"]+)"[^>]*>Unanswered requests<\/p>/u.exec(html)?.[1];
      expect(titleId).toBeTruthy();
      expect(html).toContain(`<ul aria-labelledby="${titleId}"`);
      expect(html).not.toMatch(/<span[^>]*>(?:(?!<\/span>).)*<ul/su);
      expect(html).not.toContain("Unanswered requests: ...");
    });

    it("appends the unanswered list to the round-limit notice (zh-CN)", async () => {
      await i18n.changeLanguage("zh-CN");
      const html = render(
        notice("stopped", {
          systemNotice: "a2a_round_limit",
          a2aMaxRounds: 1,
          a2aUnansweredHops: roundLimitHops,
        }),
      );
      expect(text(html)).toContain("自动协作已达到 1 轮上限并停止。");
      expect(text(html)).toContain("未得到回答的请求");
      expect(listItems(html)).toEqual([
        "Caller（由 Callee 发起）— 轮次用尽",
        "agent-third（由 Caller 发起）— 被权限闸拦下",
      ]);
    });

    it.each([
      ["en", "Callee (asked by Caller) — timed out", "Automatic collaboration stopped at the 20"],
      ["zh-CN", "Callee（由 Caller 发起）— 超时", "自动协作已达到 20 分钟总时限并停止。"],
    ])("appends the unanswered list to the timeout notice (%s)", async (language, item, head) => {
      await i18n.changeLanguage(language);
      const html = render(
        notice("stopped", {
          systemNotice: "a2a_task_timeout",
          a2aTaskTimeoutMinutes: 20,
          a2aUnansweredHops: [
            { fromAgentId: "agent-caller", toAgentId: "agent-callee", reason: "timeout" },
          ],
        }),
      );
      expect(text(html)).toContain(head);
      expect(listItems(html)).toEqual([item]);
    });

    it.each([
      [
        "en",
        [
          "timed out",
          "cancelled",
          "blocked by the A2A permission gate",
          "round limit reached",
          "failed with an error",
        ],
      ],
      ["zh-CN", ["超时", "被取消", "被权限闸拦下", "轮次用尽", "出错"]],
    ])("labels every hop reason (%s)", async (language, reasons) => {
      await i18n.changeLanguage(language);
      const html = render(
        notice("stopped", {
          systemNotice: "a2a_round_limit",
          a2aMaxRounds: 3,
          a2aUnansweredHops: ["timeout", "cancelled", "blocked", "round_limit", "error"].map(
            (reason) => ({ fromAgentId: "agent-caller", toAgentId: "agent-callee", reason }),
          ),
        }),
      );
      expect(listItems(html).map((item) => item?.split("— ")[1])).toEqual(reasons);
    });
  });

  describe("a2a_route_blocked", () => {
    it.each([
      [
        "en",
        "denied",
        "Caller's request to Callee was blocked: agent-to-agent messaging is disabled for this conversation.",
      ],
      ["en", "rejected", "Caller's request to Callee was blocked: the forward was not approved."],
      ["en", "expired", "Caller's request to Callee was blocked: the approval request expired."],
      ["zh-CN", "denied", "Caller 发给 Callee 的请求被拦下：此会话已关闭 Agent 间消息。"],
      ["zh-CN", "rejected", "Caller 发给 Callee 的请求被拦下：转发未获批准。"],
      ["zh-CN", "expired", "Caller 发给 Callee 的请求被拦下：审批请求已过期。"],
    ])("%s %s", async (language, reason, expected) => {
      await i18n.changeLanguage(language);
      const html = render(
        notice("Caller's message to Callee was not delivered: whatever.", {
          systemNotice: "a2a_route_blocked",
          a2aFromAgentId: "agent-caller",
          a2aToAgentId: "agent-callee",
          a2aBlockReason: reason,
          a2aRunId: "run-1",
        }),
      );
      expect(html.startsWith(PILL)).toBe(true);
      expect(text(html)).toBe(expected);
    });

    it("names only the target when the sender is missing", async () => {
      await i18n.changeLanguage("zh-CN");
      const html = render(
        notice("blocked", {
          systemNotice: "a2a_route_blocked",
          a2aToAgentId: "agent-callee",
          a2aBlockReason: "rejected",
        }),
      );
      expect(text(html)).toBe("发给 Callee 的请求被拦下：转发未获批准。");
    });

    it("falls back to agent ids for unknown agents", () => {
      const html = render(
        notice("blocked", {
          systemNotice: "a2a_route_blocked",
          a2aFromAgentId: "agent-gone",
          a2aToAgentId: "agent-missing",
          a2aBlockReason: "expired",
        }),
      );
      expect(text(html)).toBe(
        "agent-gone's request to agent-missing was blocked: the approval request expired.",
      );
    });
  });

  describe("a2a_unanswered_hops", () => {
    it.each([
      [
        "en",
        "Automatic collaboration ended with unanswered requests.",
        "Callee (asked by Caller) — blocked by the A2A permission gate",
      ],
      ["zh-CN", "自动协作已结束，有请求未得到回答。", "Callee（由 Caller 发起）— 被权限闸拦下"],
    ])("renders the summary and list (%s)", async (language, summary, item) => {
      await i18n.changeLanguage(language);
      const html = render(
        notice("Automatic collaboration ended with unanswered requests: Callee ...", {
          systemNotice: "a2a_unanswered_hops",
          a2aRunId: "run-1",
          a2aUnansweredHops: [
            {
              fromAgentId: "agent-caller",
              toAgentId: "agent-callee",
              parentMessageId: "reply-1",
              reason: "blocked",
            },
          ],
        }),
      );
      expect(text(html)).toContain(summary);
      expect(listItems(html)).toEqual([item]);
    });

    it("falls back to agent ids in the list", () => {
      const html = render(
        notice("ended", {
          systemNotice: "a2a_unanswered_hops",
          a2aUnansweredHops: [
            { fromAgentId: "agent-gone", toAgentId: "agent-missing", reason: "error" },
          ],
        }),
      );
      expect(listItems(html)).toEqual([
        "agent-missing (asked by agent-gone) — failed with an error",
      ]);
    });
  });

  describe("malformed metadata falls back to the existing rendering", () => {
    const malformedHops: unknown[] = [
      "not a list",
      [],
      [null],
      [{ fromAgentId: "agent-caller", toAgentId: "agent-callee", reason: "exploded" }],
      [{ fromAgentId: "agent-caller", reason: "timeout" }],
      [{ fromAgentId: "agent-caller", toAgentId: 7, reason: "timeout" }],
      [
        { fromAgentId: "agent-caller", toAgentId: "agent-callee", reason: "timeout" },
        { fromAgentId: "", toAgentId: "agent-callee", reason: "timeout" },
      ],
      [
        {
          fromAgentId: "agent-caller",
          toAgentId: "agent-callee",
          parentMessageId: 3,
          reason: "timeout",
        },
      ],
    ];

    it.each(malformedHops.map((hops) => [JSON.stringify(hops), hops]))(
      "round-limit notice with hops %s stays the plain i18n pill",
      (_label, hops) => {
        const html = render(
          notice("stopped", {
            systemNotice: "a2a_round_limit",
            a2aMaxRounds: 4,
            a2aUnansweredHops: hops,
          }),
        );
        expect(html.startsWith(PILL)).toBe(true);
        expect(html).not.toContain("<ul");
        expect(text(html)).toContain("Automatic collaboration stopped at the 4-round limit.");
      },
    );

    it.each(malformedHops.map((hops) => [JSON.stringify(hops), hops]))(
      "a2a_unanswered_hops with hops %s shows the content",
      (_label, hops) => {
        expect(
          render(
            notice("Raw unanswered text.", {
              systemNotice: "a2a_unanswered_hops",
              a2aUnansweredHops: hops,
            }),
          ),
        ).toBe(`${PILL}Raw unanswered text.</span></div>`);
      },
    );

    it("a2a_unanswered_hops without hops shows the content", () => {
      expect(render(notice("Raw unanswered text.", { systemNotice: "a2a_unanswered_hops" }))).toBe(
        `${PILL}Raw unanswered text.</span></div>`,
      );
    });

    it.each([
      [{}],
      [{ a2aToAgentId: "agent-callee" }],
      [{ a2aToAgentId: "agent-callee", a2aBlockReason: "cancelled" }],
      [{ a2aToAgentId: 42, a2aBlockReason: "denied" }],
      [{ a2aToAgentId: "agent-callee", a2aBlockReason: "denied", a2aFromAgentId: 1 }],
    ])("a2a_route_blocked with %j shows the content", (metadata) => {
      expect(
        render(notice("Raw blocked text.", { systemNotice: "a2a_route_blocked", ...metadata })),
      ).toBe(`${PILL}Raw blocked text.</span></div>`);
    });
  });
});

describe("MessageBubble stopped replies", () => {
  const STOPPED_TEXT = "生成已停止";

  function agentReply(
    content: string,
    status: Message["status"],
    metadata?: Record<string, unknown>,
  ): Message {
    return {
      id: "reply-1",
      conversationId: "conversation-1",
      fromType: "agent",
      fromId: "agent-caller",
      content,
      timestamp: 0,
      status,
      ...(metadata ? { metadata } : {}),
    };
  }

  afterAll(async () => {
    await i18n.changeLanguage("en");
  });

  it("shows a flagged stopped reply in the English UI language", async () => {
    await i18n.changeLanguage("en");
    const html = render(agentReply(STOPPED_TEXT, "error", { generationStopped: true }));

    expect(text(html)).toContain("Generation stopped");
    expect(html).not.toContain(STOPPED_TEXT);
  });

  it("keeps the stored text for a flagged stopped reply in the Chinese UI", async () => {
    await i18n.changeLanguage("zh-CN");
    const flagged = render(agentReply(STOPPED_TEXT, "error", { generationStopped: true }));
    const unflagged = render(agentReply(STOPPED_TEXT, "error"));

    expect(text(flagged)).toContain(STOPPED_TEXT);
    expect(flagged).toBe(unflagged);
  });

  it.each(["en", "zh-CN"])(
    "leaves an unflagged reply with the stop text unchanged (%s, no text matching)",
    async (language) => {
      await i18n.changeLanguage(language);
      const html = render(agentReply(STOPPED_TEXT, "error"));

      expect(text(html)).toContain(STOPPED_TEXT);
      expect(html).not.toContain("Generation stopped");
    },
  );

  it.each([
    ["en", "Incomplete message (stream interrupted)"],
    ["zh-CN", "消息不完整（流式中断）"],
  ])("keeps a stopped partial reply's output and partial tag (%s)", async (language, tag) => {
    await i18n.changeLanguage(language);
    const flagged = render(agentReply("work started", "partial", { generationStopped: true }));

    expect(text(flagged)).toContain("work started");
    expect(text(flagged)).toContain(tag);
    expect(text(flagged)).not.toContain("Generation stopped");
    expect(flagged).toBe(render(agentReply("work started", "partial")));
  });
});
