import { renderToStaticMarkup } from "react-dom/server";
import { Trans } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n, {
  LANGUAGE_STORAGE_KEY,
  changeLanguage,
  currentLanguage,
  normalizeLanguage,
} from "@/i18n";

function stubBrowser(storage: Partial<Storage>) {
  const documentElement = { lang: "" };
  vi.stubGlobal("window", {});
  vi.stubGlobal("document", { documentElement });
  vi.stubGlobal("localStorage", storage);
  return documentElement;
}

describe("normalizeLanguage", () => {
  it("maps only zh*/en* codes onto the supported languages", () => {
    expect(["zh", "zh-TW", "ZH-cn", "en-US", "EN"].map(normalizeLanguage)).toEqual([
      "zh-CN",
      "zh-CN",
      "zh-CN",
      "en",
      "en",
    ]);
    expect([undefined, null, "", "fr", "../zh"].map(normalizeLanguage)).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
  });
});

describe("language persistence", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.resetModules();
    await i18n.changeLanguage("en");
  });

  it("starts in the stored language", async () => {
    const getItem = vi.fn(() => "zh-CN");
    const documentElement = stubBrowser({ getItem });
    vi.resetModules();
    const fresh = await import("@/i18n");
    expect(getItem).toHaveBeenCalledWith(LANGUAGE_STORAGE_KEY);
    expect(fresh.default.language).toBe("zh-CN");
    expect(documentElement.lang).toBe("zh-CN");
  });

  it("persists the chosen language and updates <html lang>", async () => {
    const setItem = vi.fn();
    const documentElement = stubBrowser({ setItem });
    await expect(changeLanguage("zh-CN")).resolves.toBe(true);
    expect(setItem).toHaveBeenCalledWith(LANGUAGE_STORAGE_KEY, "zh-CN");
    expect(currentLanguage()).toBe("zh-CN");
    expect(documentElement.lang).toBe("zh-CN");
  });

  it("still switches when storage is unavailable", async () => {
    stubBrowser({
      setItem: () => {
        throw new Error("quota");
      },
    });
    await expect(changeLanguage("zh-CN")).resolves.toBe(false);
    expect(currentLanguage()).toBe("zh-CN");
  });
});

describe("i18n config", () => {
  afterEach(async () => {
    await i18n.changeLanguage("en");
  });

  it("translates per language", () => {
    expect(i18n.getFixedT("en")("sidebar:deleteDialogTitle")).not.toBe("deleteDialogTitle");
    expect(i18n.getFixedT("zh-CN")("sidebar:deleteDialogTitle")).not.toBe(
      i18n.getFixedT("en")("sidebar:deleteDialogTitle"),
    );
  });

  it("falls back from zh-CN to en for a key only en has", () => {
    i18n.addResource("en", "common", "testOnlyEnglish", "English only");
    expect(i18n.getFixedT("zh-CN")("testOnlyEnglish")).toBe("English only");
  });

  it("resolves an unsupported language to the fallback", async () => {
    await i18n.changeLanguage("fr");
    expect(i18n.resolvedLanguage).toBe("en");
    expect(currentLanguage()).toBe("en");
  });

  it("interpolates values unescaped (React escapes them)", () => {
    expect(i18n.t("sidebar:deleteDialogMessage", { title: "a/b & <c>" })).toContain("“a/b & <c>”");
  });

  it("does not hang on an unclosed $t( in an interpolated value (GHSA-5jr9-983r-c8x4)", () => {
    const started = performance.now();
    i18n.t("sidebar:deleteDialogMessage", { title: `$t(${"a".repeat(5000)}` });
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("renders markup in a Trans value as text, not elements", () => {
    const html = renderToStaticMarkup(
      <Trans
        i18nKey="sidebar:deleteDialogMessage"
        values={{ title: "<strong>x</strong> &amp;" }}
      />,
    );
    expect(html).not.toContain("<strong>");
    expect(html).toContain("&lt;strong&gt;x&lt;/strong&gt; &amp;amp;");
  });
});
