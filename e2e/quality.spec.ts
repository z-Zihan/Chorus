import AxeBuilder from "@axe-core/playwright";
import { expect, test as base, type Page, type Route } from "@playwright/test";

type FixtureMode =
  | "default"
  | "onboarding-error"
  | "onboarding-load-error"
  | "conversation-error"
  | "collaboration-active"
  | "system-notices";

interface FixtureState {
  mode: FixtureMode;
  dmConversationAttempts: number;
  a2aMaxRounds: number;
  a2aCallTimeoutMinutes: number;
  /** Set once the fixture backend has stopped the collaboration run. */
  collaborationStopped: boolean;
}

const fixtureStates = new WeakMap<Page, FixtureState>();

const test = base.extend({
  page: async ({ page }, use) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await installApiFixture(page);
    await use(page);
  },
});

const now = Date.now();
const agents = [
  {
    id: "fixture-claude",
    name: "Fixture Claude",
    description: "Deterministic CLI fixture",
    type: "cli",
    status: "online",
    disabled: false,
    ownerId: "fixture-user",
    ownerType: "local",
    owner: { id: "fixture-user", name: "本机用户", kind: "local" },
    capabilities: ["chat"],
    stale: false,
    createdAt: now - 10_000,
    updatedAt: now,
  },
  {
    id: "fixture-codex",
    name: "Fixture Codex",
    description: "Second deterministic CLI fixture",
    type: "cli",
    status: "online",
    disabled: false,
    ownerId: "fixture-user",
    ownerType: "local",
    owner: { id: "fixture-user", name: "本机用户", kind: "local" },
    capabilities: ["chat"],
    stale: false,
    createdAt: now - 9_000,
    updatedAt: now,
  },
  {
    id: "fixture-opencode",
    name: "Fixture OpenCode",
    description: "Available group member fixture",
    type: "cli",
    status: "online",
    disabled: false,
    ownerId: "fixture-user",
    ownerType: "local",
    owner: { id: "fixture-user", name: "本机用户", kind: "local" },
    capabilities: ["chat"],
    stale: false,
    createdAt: now - 8_000,
    updatedAt: now,
  },
];

const dmConversation = {
  id: "fixture-dm",
  title: "Fixture DM",
  type: "dm",
  a2aMode: "off",
  agentIds: ["fixture-claude"],
  pinned: false,
  archived: false,
  createdAt: now - 7_000,
  updatedAt: now,
};

const groupConversation = {
  id: "fixture-group",
  title: "Fixture Group",
  type: "group",
  a2aMode: "mention",
  agentIds: ["fixture-claude", "fixture-codex"],
  pinned: false,
  archived: false,
  createdAt: now - 6_000,
  updatedAt: now - 1_000,
};

const messages = [
  {
    id: "fixture-message-user",
    conversationId: "fixture-dm",
    fromType: "user",
    fromId: "fixture-user",
    content: "你好，Chorus",
    timestamp: now - 2_000,
    status: "done",
  },
  {
    id: "fixture-message-agent",
    conversationId: "fixture-dm",
    fromType: "agent",
    fromId: "fixture-claude",
    content: "确定性 fixture 已就绪。",
    timestamp: now - 1_000,
    status: "done",
  },
];

// System notices the runtime posts into a group when a collaboration ends or a
// route is blocked; the metadata shapes mirror packages/server/src/agent/runtime.ts.
function systemNotice(id: string, offset: number, metadata: Record<string, unknown>) {
  return {
    id,
    conversationId: "fixture-group",
    fromType: "agent",
    fromId: "fixture-claude",
    content: "[system] fixture notice",
    timestamp: now - offset,
    status: "done",
    metadata,
  };
}

const unansweredHops = (
  [
    ["fixture-claude", "fixture-codex", "timeout"],
    ["fixture-codex", "fixture-claude", "cancelled"],
    ["fixture-claude", "fixture-opencode", "blocked"],
    ["fixture-codex", "fixture-opencode", "round_limit"],
    ["fixture-opencode", "fixture-codex", "error"],
  ] as const
).map(([fromAgentId, toAgentId, reason]) => ({
  fromAgentId,
  toAgentId,
  parentMessageId: "fixture-user-msg",
  reason,
}));

const systemNoticeMessages = [
  systemNotice("fixture-notice-blocked-denied", 6_000, {
    systemNotice: "a2a_route_blocked",
    a2aBlockReason: "denied",
    a2aFromAgentId: "fixture-claude",
    a2aToAgentId: "fixture-codex",
  }),
  systemNotice("fixture-notice-blocked-rejected", 5_000, {
    systemNotice: "a2a_route_blocked",
    a2aBlockReason: "rejected",
    a2aFromAgentId: "fixture-codex",
    a2aToAgentId: "fixture-claude",
  }),
  systemNotice("fixture-notice-blocked-expired", 4_000, {
    systemNotice: "a2a_route_blocked",
    a2aBlockReason: "expired",
    a2aToAgentId: "fixture-opencode",
  }),
  systemNotice("fixture-notice-round-limit", 3_000, {
    systemNotice: "a2a_round_limit",
    a2aMaxRounds: 12,
    a2aUnansweredHops: unansweredHops,
  }),
  systemNotice("fixture-notice-unanswered", 2_000, {
    systemNotice: "a2a_unanswered_hops",
    a2aRunId: "fixture-run",
    a2aUnansweredHops: unansweredHops.slice(0, 2),
  }),
];

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

// `now` is frozen when this module loads, but the sidebar renders each conversation's
// `updatedAt` as a wall-clock relative time. date-fns only returns "不到 1 分钟前" while the
// distance is under 30s; past that it becomes "1 分钟前". Across a full suite run the frozen
// timestamps drift past that boundary, so locators keyed on the text (e.g. /^Fixture Group
// 不到/) stop matching once enough time has elapsed — which is why the final test times out
// on slow CI. Re-stamp conversations against the real clock at request time, preserving
// their original offsets from `now`, so the relative time stays "不到 1 分钟前" regardless of
// how long the suite has been running.
function withFreshTimestamps<T extends { createdAt: number; updatedAt: number }>(entity: T): T {
  const base = Date.now();
  return {
    ...entity,
    createdAt: base - (now - entity.createdAt),
    updatedAt: base - (now - entity.updatedAt),
  };
}

async function installApiFixture(page: Page) {
  const fixtureState: FixtureState = {
    mode: "default",
    dmConversationAttempts: 0,
    a2aMaxRounds: 12,
    a2aCallTimeoutMinutes: 5,
    collaborationStopped: false,
  };
  fixtureStates.set(page, fixtureState);
  await page.addInitScript(() => {
    localStorage.setItem("chorus-lang", "zh-CN");
    localStorage.setItem("chorus-theme", "dark");
  });

  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace(/^\/api/u, "");
    const method = route.request().method();
    if (path === "/onboarding/status") {
      if (fixtureState.mode === "onboarding-load-error") {
        return json(route, { error: "fixture unavailable" }, 503);
      }
      return json(
        route,
        fixtureState.mode === "onboarding-error"
          ? { step: "error", code: "CLI_SCAN_FAILED", recoverable: true }
          : { step: "completed", detections: [] },
      );
    }
    if (path === "/onboarding/rescan" && fixtureState.mode === "onboarding-error") {
      return json(route, { step: "completed", detections: [] });
    }
    if (path === "/hub/status") return json(route, { relayState: "disconnected", peers: [] });
    if (path === "/hub/room-invitations") return json(route, { invitations: [] });
    if (path === "/hub/config") {
      return json(route, {
        hubId: "fixture-hub",
        displayName: "Fixture Device",
        relayUrl: "",
        p2pEnabled: false,
        p2pPort: 3212,
      });
    }
    if (path === "/hub/p2p/status") {
      return json(route, { enabled: false, port: 3212, connected: [], discovered: [] });
    }
    if (path === "/trust") return json(route, []);
    if (path === "/credentials") {
      return json(route, {
        backend: "system-keychain",
        agents: [{ id: "fixture-claude", name: "Fixture Claude" }],
      });
    }
    if (path === "/logs/client") return json(route, { accepted: 100 }, 202);
    if (path === "/logs") {
      return json(route, [
        {
          id: "fixture-backend-log",
          timestamp: now,
          level: "info",
          message: "Fixture server started",
          source: "backend",
        },
      ]);
    }
    if (path === "/scheduler/tasks" || path === "/plugins") {
      return json(route, []);
    }
    if (path === "/catalog" || path === "/users") return json(route, []);
    if (/^\/agents\/[^/]+\/metrics$/u.test(path)) {
      return json(route, { totalCalls: 1, successRate: 1, avgLatencyMs: 12, lastCallAt: now });
    }
    if (path === "/agents") return json(route, agents);
    if (path === "/a2a/settings") {
      if (method === "PATCH") {
        const body = route.request().postDataJSON() as {
          maxRounds: number;
          callTimeoutMinutes: number;
        };
        fixtureState.a2aMaxRounds = body.maxRounds;
        fixtureState.a2aCallTimeoutMinutes = body.callTimeoutMinutes;
      }
      return json(route, {
        maxRounds: fixtureState.a2aMaxRounds,
        callTimeoutMinutes: fixtureState.a2aCallTimeoutMinutes,
      });
    }
    const a2aStatus = /^\/conversations\/([^/]+)\/a2a-status$/u.exec(path);
    if (a2aStatus) {
      const conversationId = a2aStatus[1];
      if (
        fixtureState.mode !== "collaboration-active" ||
        fixtureState.collaborationStopped ||
        conversationId !== "fixture-group"
      ) {
        return json(route, { conversationId, active: false, runs: [] });
      }
      const startedAt = Date.now() - 65_000;
      return json(route, {
        conversationId,
        active: true,
        runs: [
          {
            runId: "fixture-run",
            state: "running",
            initiator: {
              type: "user",
              messageId: "fixture-user-msg",
              agentIds: ["fixture-claude"],
            },
            participants: ["fixture-claude", "fixture-codex"],
            rounds: { used: 2, max: 12, remaining: 10, limitReached: false },
            time: {
              startedAt,
              elapsedMs: 65_000,
              limitMs: 1_200_000,
              remainingMs: 1_135_000,
              callTimeoutMs: 300_000,
            },
            calls: [],
            lastActivityAt: Date.now(),
          },
        ],
      });
    }
    if (/^\/conversations\/[^/]+\/a2a-mode$/u.test(path)) {
      return json(route, { mode: "mention" });
    }
    if (path === "/conversations/fixture-group/members") {
      return json(route, agents.slice(0, 2));
    }
    if (/^\/conversations\/[^/]+\/messages$/u.test(path)) {
      if (path.includes("fixture-dm")) return json(route, messages);
      if (path.includes("fixture-group") && fixtureState.mode === "system-notices") {
        return json(route, systemNoticeMessages);
      }
      return json(route, []);
    }
    if (path === "/conversations" && method === "GET") {
      if (url.searchParams.get("archived") === "true") return json(route, []);
      const type = url.searchParams.get("type");
      if (type === "dm") {
        fixtureState.dmConversationAttempts += 1;
        if (fixtureState.mode === "conversation-error") {
          return json(route, { error: "fixture unavailable" }, 503);
        }
        return json(route, [withFreshTimestamps(dmConversation)]);
      }
      if (type === "group") return json(route, [withFreshTimestamps(groupConversation)]);
      return json(route, []);
    }
    if (path === "/messages/search") return json(route, []);
    return json(route, {});
  });
}

function setFixtureMode(page: Page, mode: FixtureMode) {
  const fixtureState = fixtureStates.get(page);
  if (!fixtureState) throw new Error("API fixture must be installed before selecting a mode");
  fixtureState.mode = mode;
  fixtureState.dmConversationAttempts = 0;
}

async function expectNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    page: document.documentElement.scrollWidth,
  }));
  expect(overflow.page).toBeLessThanOrEqual(overflow.viewport);
}

async function setPreferences(page: Page, language: "en" | "zh-CN", theme: "dark" | "light") {
  await page.addInitScript(
    ({ language: nextLanguage, theme: nextTheme }) => {
      localStorage.setItem("chorus-lang", nextLanguage);
      localStorage.setItem("chorus-theme", nextTheme);
    },
    { language, theme },
  );
}

async function expectNoSeriousAxeViolations(page: Page, scope?: string) {
  const builder = new AxeBuilder({ page });
  if (scope) builder.include(scope);
  const axe = await builder.analyze();
  const serious = axe.violations.filter(
    (violation) => violation.impact === "serious" || violation.impact === "critical",
  );
  expect(serious).toEqual([]);
}

async function expectMobileTargets(page: Page, scope = "body") {
  const smallTargets = await page
    .locator(scope)
    .locator(
      'button,input,textarea,select,a[href],[role="button"],[role="tab"],[role="menuitem"],[role="checkbox"]',
    )
    .evaluateAll((elements) =>
      elements.flatMap((element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          rect.width === 0 ||
          rect.height === 0
        ) {
          return [];
        }
        if (rect.width >= 44 && rect.height >= 44) return [];
        const labelRect = element.closest("label")?.getBoundingClientRect();
        if (labelRect && labelRect.width >= 44 && labelRect.height >= 44) return [];
        return [
          {
            tag: element.tagName,
            name:
              element.getAttribute("aria-label") ||
              element.textContent?.trim() ||
              element.getAttribute("placeholder") ||
              "unnamed",
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
        ];
      }),
    );
  expect(smallTargets).toEqual([]);
}

test("desktop core semantics, settings keyboard path and serious axe gate", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");

  await expect(page.getByRole("heading", { level: 1, name: "Fixture DM" })).toBeVisible();
  await expect(page.getByRole("main")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "消息" })).toBeVisible();
  await expect(page.getByRole("link", { name: "跳到主要内容" })).toHaveAttribute(
    "href",
    "#main-content",
  );
  await expectNoHorizontalOverflow(page);

  const settingsTrigger = page.getByRole("button", { name: "设置", exact: true });
  await settingsTrigger.click();
  const settingsDialog = page.getByRole("dialog", { name: "设置" });
  await expect(settingsDialog).toBeVisible();
  await expect(settingsDialog.getByRole("tab")).toHaveCount(8);
  const firstTab = settingsDialog.getByRole("tab").first();
  await firstTab.focus();
  await firstTab.press("End");
  await expect(settingsDialog.getByRole("tab", { name: "关于" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.keyboard.press("Escape");
  await expect(settingsDialog).toBeHidden();
  await expect(settingsTrigger).toBeFocused();

  await expectNoSeriousAxeViolations(page);
});

test("mobile dialogs, settings pages and touch targets remain reachable", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");
  await page.getByRole("button", { name: "打开侧栏" }).click();

  await page.getByRole("button", { name: "创建群聊", exact: true }).click();
  const groupDialog = page.getByRole("dialog", { name: "创建群聊" });
  await expect(groupDialog).toBeVisible();
  await expectMobileTargets(page, '[role="dialog"]');
  await groupDialog.getByRole("button", { name: "取消" }).click();

  await page.getByRole("button", { name: "配对", exact: true }).click();
  const pairingDialog = page.getByRole("dialog", { name: "添加好友" });
  await expect(pairingDialog.getByRole("textbox", { name: "Hub ID" })).toBeVisible();
  await expectMobileTargets(page, '[role="dialog"]');
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "打开侧栏" }).click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settingsDialog = page.getByRole("dialog", { name: "设置" });
  const tabs = settingsDialog.getByRole("tab");
  await expect(tabs).toHaveCount(8);
  for (const tab of await tabs.all()) {
    await tab.click();
    await expectMobileTargets(page, '[role="dialog"]');
  }
  await expectNoHorizontalOverflow(page);
});

test("A2A collaboration limits are visible, validated, and saved from settings", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settingsDialog = page.getByRole("dialog", { name: "设置" });
  await settingsDialog.getByRole("tab", { name: "隐私", exact: true }).click();

  const maxRounds = settingsDialog.getByRole("spinbutton", { name: "自动协作轮次上限" });
  const callTimeout = settingsDialog.getByRole("spinbutton", { name: "单次 Agent 调用超时" });
  await expect(maxRounds).toHaveValue("12");
  await expect(callTimeout).toHaveValue("5");
  await maxRounds.fill("20");
  await callTimeout.fill("8");
  await settingsDialog.getByRole("button", { name: "保存" }).click();
  await expect(page.getByText("自动协作限制已保存。", { exact: true })).toBeVisible();
  await expect(maxRounds).toHaveValue("20");
  await expect(callTimeout).toHaveValue("8");

  await maxRounds.fill("51");
  await settingsDialog.getByRole("button", { name: "保存" }).click();
  await expect(settingsDialog.getByRole("alert")).toContainText("请输入 1 到 50 之间的整数");

  await maxRounds.fill("20");
  await expect(settingsDialog.getByRole("alert")).toBeHidden();
  await expect(maxRounds).not.toHaveAttribute("aria-invalid");
  await expect(settingsDialog.getByRole("button", { name: "保存" })).toBeDisabled();

  await callTimeout.fill("31");
  await settingsDialog.getByRole("button", { name: "保存" }).click();
  await expect(settingsDialog.getByRole("alert")).toContainText("请输入 1 到 30 之间的整数");
  await callTimeout.fill("8");
  await expect(settingsDialog.getByRole("alert")).toBeHidden();
  await expect(callTimeout).not.toHaveAttribute("aria-invalid");
  await expectNoSeriousAxeViolations(page);
});

test("mobile group member menu has named and full-size actions", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");
  await page.getByRole("button", { name: "打开侧栏" }).click();
  await page.getByRole("button", { name: /^Fixture Group 不到/ }).click();

  await expect(page.getByRole("heading", { level: 1, name: "Fixture Group" })).toBeVisible();
  await page.getByRole("button", { name: "2", exact: true }).click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("button", { name: /Fixture OpenCode/ })).toBeVisible();
  await expectMobileTargets(page, '[role="menu"]');
  await expectNoHorizontalOverflow(page);
});

for (const viewport of [
  { width: 320, height: 812 },
  { width: 375, height: 812 },
  { width: 400, height: 300 },
  { width: 800, height: 600 },
  { width: 1280, height: 800 },
  { width: 1440, height: 900 },
]) {
  test(`responsive shell remains reachable at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1, name: "Fixture DM" })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "消息" })).toBeVisible();
    await expectNoHorizontalOverflow(page);

    if (viewport.width < 768) {
      await page.getByRole("button", { name: "打开侧栏" }).click();
      await expect(page.getByRole("searchbox", { name: "搜索会话..." })).toBeVisible();
      await expect(page.getByRole("button", { name: "关闭侧栏" }).last()).toBeVisible();
      await page.getByRole("button", { name: "关闭侧栏" }).last().click();
      await expect(page.getByRole("button", { name: "打开侧栏" })).toBeVisible();
    } else {
      await expect(page.getByRole("searchbox", { name: "搜索会话..." })).toBeVisible();
    }
  });
}

for (const preferences of [
  { language: "zh-CN" as const, theme: "dark" as const, settings: "设置" },
  { language: "zh-CN" as const, theme: "light" as const, settings: "设置" },
  { language: "en" as const, theme: "dark" as const, settings: "Settings" },
  { language: "en" as const, theme: "light" as const, settings: "Settings" },
]) {
  test(`${preferences.language} ${preferences.theme} theme renders with semantic contrast`, async ({
    page,
  }) => {
    await setPreferences(page, preferences.language, preferences.theme);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("lang", preferences.language);
    await expect(page.locator("html")).toHaveAttribute("data-theme", preferences.theme);
    await expect(
      page.getByRole("button", { name: preferences.settings, exact: true }),
    ).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await expectNoSeriousAxeViolations(page);
  });
}

test("low-frequency dialogs and destructive confirmation remain keyboard reachable", async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "chorus:diagnostics:logs:v1",
      JSON.stringify({
        entries: [
          {
            id: "fixture-frontend-log",
            timestamp: Date.now(),
            level: "warn",
            message: "Fixture browser warning",
            source: "frontend",
          },
        ],
        pendingIds: [],
      }),
    );
  });
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");

  await page.keyboard.press("Control+k");
  const searchDialog = page.getByRole("dialog", { name: "搜索消息" });
  await expect(searchDialog.getByRole("textbox", { name: "搜索会话历史…" })).toBeFocused();
  await expectMobileTargets(page, '[role="dialog"]');
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "打开侧栏" }).click();
  await page.getByRole("button", { name: "添加 Agent" }).click();
  const catalogDialog = page.getByRole("dialog", { name: "Agent 目录" });
  await expect(catalogDialog).toBeVisible();
  await expectMobileTargets(page, '[role="dialog"]');
  await catalogDialog.getByRole("button", { name: "关闭" }).click();

  await page.keyboard.press("Control+,");
  const settingsDialog = page.getByRole("dialog", { name: "设置" });
  await expect(settingsDialog).toBeVisible();
  await settingsDialog.getByRole("tab", { name: "诊断" }).click();
  await settingsDialog.getByRole("button", { name: "查看日志" }).click();
  const logDialog = page.getByRole("dialog", { name: "诊断日志" });
  await expect(logDialog.getByRole("textbox", { name: "搜索日志" })).toBeVisible();
  await expect(logDialog.getByText("Fixture browser warning")).toBeVisible();
  await expect(logDialog.getByText("Fixture server started")).toBeVisible();
  await expectMobileTargets(page, '[role="dialog"]');
  await page.keyboard.press("Escape");
  await expect(logDialog).toBeHidden();
  await settingsDialog.getByRole("tab", { name: "安全" }).click();
  await settingsDialog.getByRole("button", { name: "清除所有凭据" }).click();
  const confirmation = page.getByRole("alertdialog", { name: "清除全部已保存凭据？" });
  const cancel = confirmation.getByRole("button", { name: "取消" });
  await expect(cancel).toBeFocused();
  await expectMobileTargets(page, '[role="alertdialog"]');
  await cancel.click();
  await expect(confirmation).toBeHidden();
  await expectNoHorizontalOverflow(page);
});

test.describe("onboarding recovery", () => {
  test("onboarding failure exposes a recovery action", async ({ page }) => {
    setFixtureMode(page, "onboarding-error");
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/");

    const onboarding = page.getByRole("dialog", { name: "选择一个 Agent 开始" });
    await expect(onboarding).toBeVisible();
    await expect(onboarding.getByText("无法扫描本机 CLI，请检查环境后重试")).toBeVisible();
    await onboarding.getByRole("button", { name: "重新扫描" }).click();
    await expect(onboarding).toBeHidden();
    await expect(page.getByRole("heading", { level: 1, name: "Fixture DM" })).toBeVisible();
  });

  test("onboarding load retry retains keyboard focus after another failure", async ({ page }) => {
    setFixtureMode(page, "onboarding-load-error");
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/");

    const retry = page.getByRole("button", { name: "重新检查配置" });
    await expect(retry).toBeFocused();
    await retry.click();
    await expect(retry).toBeFocused();
    await expect(page.getByRole("alert")).toContainText("本地服务未响应");
  });
});

test.describe("conversation recovery", () => {
  test("conversation loading failure preserves a visible retry path", async ({ page }) => {
    setFixtureMode(page, "conversation-error");
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");

    const alert = page.getByRole("alert").filter({ hasText: "无法加载会话" });
    await expect(alert).toBeVisible();
    setFixtureMode(page, "default");
    await alert.getByRole("button", { name: "重试" }).click();
    await expect(alert).toBeHidden();
    await expect(page.getByRole("button", { name: /^Fixture DM / })).toBeVisible();
  });
});

test("group A2A and export menus expose named keyboard actions", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await page.getByRole("button", { name: /^Fixture Group 不到/ }).click();

  const a2aTrigger = page.getByRole("button", { name: "协作：@转发" });
  await a2aTrigger.focus();
  await a2aTrigger.press("Enter");
  await expect(page.getByRole("menuitem", { name: /同步调用/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(a2aTrigger).toBeFocused();

  const exportTrigger = page.getByRole("button", { name: "导出" });
  await exportTrigger.focus();
  await exportTrigger.press("Space");
  await expect(page.getByRole("menuitem", { name: "导出为 Markdown" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "导出为 JSON" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(exportTrigger).toBeFocused();

  // The Agent selector's accessible name must contain its visible text (WCAG 2.5.3).
  const selector = page.getByRole("button", { name: /^选择 Agent：\s?选择 Agents$/u });
  await expect(selector).toContainText("选择 Agents");
  await selector.click();
  await page.getByRole("menuitemcheckbox", { name: /Fixture Codex/ }).click();
  await page.keyboard.press("Escape");
  const selectedTrigger = page.getByRole("button", { name: /^选择 Agent：\s?Fixture Codex$/u });
  await expect(selectedTrigger).toContainText("Fixture Codex");

  // Gate the whole group view, composer included.
  await expectNoSeriousAxeViolations(page);
});

test("group collaboration status strip is named, compact and passes the axe gate", async ({
  page,
}) => {
  setFixtureMode(page, "collaboration-active");
  const fixtureState = fixtureStates.get(page);
  if (!fixtureState) throw new Error("API fixture must be installed");
  // Stand in for the server's WebSocket: record client events and push
  // a2a_run_update snapshots the way the runtime does after a cancel.
  const clientEvents: Array<{ type: string; messageId?: string }> = [];
  let pushRunUpdate: (status: object) => void = () => {
    throw new Error("WebSocket not connected");
  };
  let pushCount = 0;
  await page.routeWebSocket(
    (url) => url.pathname === "/ws",
    (ws) => {
      pushRunUpdate = (status) =>
        ws.send(
          JSON.stringify({
            type: "a2a_run_update",
            eventId: `fixture-run-update-${(pushCount += 1)}`,
            conversationId: "fixture-group",
            status,
          }),
        );
      ws.onMessage((raw) => {
        const event = JSON.parse(String(raw)) as { type: string; messageId?: string };
        if (event.type !== "ping") clientEvents.push(event);
      });
    },
  );
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await page.getByRole("button", { name: /^Fixture Group 不到/ }).click();

  const strip = page.getByRole("group", { name: "Agent 协作进行中" });
  await expect(strip).toBeVisible();
  await expect(strip.getByRole("status")).toContainText("参与方：Fixture Claude, Fixture Codex");
  await expect(strip.getByRole("status")).toContainText("第 2/12 轮");
  await expect(strip.getByRole("timer", { name: /^已用时 1:0\d$/u })).toBeVisible();
  const stopButton = strip.getByRole("button", { name: "停止协作" });
  await expect(stopButton).toBeEnabled();
  // The button fits inside the strip: it stays one compact row.
  const stripBox = await strip.boundingBox();
  expect(stripBox?.height).toBeLessThanOrEqual(32);
  await expectNoSeriousAxeViolations(page);
  await expect(strip).not.toContainText("等待你确认");

  // A forward held by the confirm-mode permission gate: the strip says the
  // run is waiting for the user, and for which Agent, in the same compact row.
  const runningRun = {
    runId: "fixture-run",
    state: "running",
    initiator: { type: "user", messageId: "fixture-user-msg", agentIds: ["fixture-claude"] },
    participants: ["fixture-claude", "fixture-codex"],
    rounds: { used: 2, max: 12, remaining: 10, limitReached: false },
    time: {
      startedAt: Date.now() - 65_000,
      elapsedMs: 65_000,
      limitMs: 1_200_000,
      remainingMs: 1_135_000,
      callTimeoutMs: 300_000,
    },
    calls: [
      {
        messageId: "fixture-claude-reply",
        agentId: "fixture-claude",
        round: 0,
        state: "done",
        startedAt: Date.now() - 64_000,
        endedAt: Date.now() - 10_000,
      },
    ],
    lastActivityAt: Date.now(),
  };
  const awaitingCall = {
    messageId: "fixture-confirm-thread",
    agentId: "fixture-codex",
    round: 3,
    state: "awaiting_confirmation",
    startedAt: Date.now() - 2_000,
    awaitingConfirmation: {
      threadId: "fixture-confirm-thread",
      since: Date.now() - 2_000,
      expiresAt: Date.now() + 23_000,
    },
  };
  pushRunUpdate({
    conversationId: "fixture-group",
    active: true,
    runs: [{ ...runningRun, calls: [...runningRun.calls, awaitingCall] }],
  });
  await expect(strip.getByRole("status")).toContainText("等待你确认：Fixture Codex");
  await expect(strip.getByRole("status")).toContainText("第 2/12 轮");
  // The seconds left tick in their own silent element, not in the live region.
  const countdown = strip.getByTestId("collaboration-confirmation-countdown");
  await expect(countdown).toHaveText(/^· 剩余 (1\d|2[0-3]) 秒$/u);
  await expect(countdown).toHaveAttribute("aria-live", "off");
  await expect(strip.getByRole("status")).not.toContainText("剩余");
  await expect(strip).toHaveAccessibleName("Agent 协作进行中");
  expect((await strip.boundingBox())?.height).toBeLessThanOrEqual(32);
  await expectNoSeriousAxeViolations(page);

  // Once the forward is confirmed the call is running again and the text goes.
  pushRunUpdate({ conversationId: "fixture-group", active: true, runs: [runningRun] });
  await expect(strip.getByRole("status")).not.toContainText("等待你确认");
  await expect(countdown).toHaveCount(0);
  await expect(strip).toBeVisible();

  // Switching to a conversation without a run hides the strip. (The DM row's
  // name starts with its avatar initials; /^Fixture DM/ is its actions menu.)
  await page.getByRole("button", { name: /Fixture DM 不到/ }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Fixture DM" })).toBeVisible();
  await expect(page.getByRole("group", { name: "Agent 协作进行中" })).toHaveCount(0);

  // Back in the group, stop the run: the existing cancel event goes out for the
  // run's root user message, and the strip follows the server's pushes only.
  await page.getByRole("button", { name: /^Fixture Group 不到/ }).click();
  await expect(stopButton).toBeEnabled();
  await stopButton.click();
  await expect
    .poll(() => clientEvents.filter((event) => event.type === "cancel"))
    .toEqual([{ type: "cancel", messageId: "fixture-user-msg" }]);
  await expect(strip).toBeVisible();

  const stoppingRun = {
    runId: "fixture-run",
    state: "stopping",
    stopReason: "cancelled",
    initiator: { type: "user", messageId: "fixture-user-msg", agentIds: ["fixture-claude"] },
    participants: ["fixture-claude", "fixture-codex"],
    rounds: { used: 2, max: 12, remaining: 10, limitReached: false },
    time: {
      startedAt: Date.now() - 66_000,
      elapsedMs: 66_000,
      limitMs: 1_200_000,
      remainingMs: 1_134_000,
      callTimeoutMs: 300_000,
    },
    calls: [],
    lastActivityAt: Date.now(),
  };
  pushRunUpdate({ conversationId: "fixture-group", active: true, runs: [stoppingRun] });
  const stoppingButton = strip.getByRole("button", { name: "正在停止…" });
  await expect(stoppingButton).toBeDisabled();
  await expectNoSeriousAxeViolations(page);

  fixtureState.collaborationStopped = true;
  pushRunUpdate({ conversationId: "fixture-group", active: false, runs: [] });
  await expect(page.getByRole("group", { name: "Agent 协作进行中" })).toHaveCount(0);
});

test("system notice cards are named lists and pass the axe gate", async ({ page }) => {
  setFixtureMode(page, "system-notices");
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await page.getByRole("button", { name: /^Fixture Group 不到/ }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Fixture Group" })).toBeVisible();

  const log = page.getByRole("log");
  const notices = log.getByRole("status");
  await expect(notices).toHaveCount(5);

  // Blocked routes: one pill per reason, with and without a sender.
  await expect(notices.nth(0)).toHaveText(
    "Fixture Claude 发给 Fixture Codex 的请求被拦下：此会话已关闭 Agent 间消息。",
  );
  await expect(notices.nth(1)).toHaveText(
    "Fixture Codex 发给 Fixture Claude 的请求被拦下：转发未获批准。",
  );
  await expect(notices.nth(2)).toHaveText("发给 Fixture OpenCode 的请求被拦下：审批请求已过期。");
  for (const pill of [notices.nth(0), notices.nth(1), notices.nth(2)]) {
    await expect(pill.getByRole("list")).toHaveCount(0);
  }

  // Round-limit notice: summary text plus a list named by its visible title.
  const roundLimit = notices.nth(3);
  await expect(roundLimit).toContainText("自动协作已达到 12 轮上限并停止。");
  await expect(roundLimit.getByText("未得到回答的请求", { exact: true })).toBeVisible();
  const roundLimitList = roundLimit.getByRole("list", { name: "未得到回答的请求", exact: true });
  await expect(roundLimitList).toBeVisible();
  await expect(roundLimitList.getByRole("listitem")).toHaveText([
    "Fixture Codex（由 Fixture Claude 发起）— 超时",
    "Fixture Claude（由 Fixture Codex 发起）— 被取消",
    "Fixture OpenCode（由 Fixture Claude 发起）— 被权限闸拦下",
    "Fixture OpenCode（由 Fixture Codex 发起）— 轮次用尽",
    "Fixture Codex（由 Fixture OpenCode 发起）— 出错",
  ]);

  // Standalone unanswered-hops notice.
  const unanswered = notices.nth(4);
  await expect(unanswered).toContainText("自动协作已结束，有请求未得到回答。");
  const unansweredList = unanswered.getByRole("list", { name: "未得到回答的请求", exact: true });
  await expect(unansweredList.getByRole("listitem")).toHaveText([
    "Fixture Codex（由 Fixture Claude 发起）— 超时",
    "Fixture Claude（由 Fixture Codex 发起）— 被取消",
  ]);

  // Every list in the message area is one of the two named cards.
  await expect(log.getByRole("list", { name: "未得到回答的请求", exact: true })).toHaveCount(2);
  await expectNoSeriousAxeViolations(page, '[role="log"]');
  await expectNoSeriousAxeViolations(page);
});
