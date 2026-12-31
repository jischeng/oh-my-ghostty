// Built-in i18n catalog symmetry, locale resolution, live language switching,
// and bilingual Command Palette search tests.

import { open, expect, test } from "nsh/test";
import enCatalog from "../locales/en.json";
import zhCnCatalog from "../locales/zh-CN.json";
import { appMenuItems } from "../src/state/appMenu";
import { commandsById } from "../src/state/commands";
import {
  availableLanguages,
  languageDisplayName,
  matchAvailableLocale,
  normalizeLocaleTag,
  resolvedLocale,
  resolveSystemLocale,
  setLanguage,
  t,
  tEn,
} from "../src/state/i18n";
import { settings } from "../src/state/settings";

function flattenCatalog(obj: Record<string, unknown>, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      Object.assign(out, flattenCatalog(v as Record<string, unknown>, key));
    } else if (typeof v === "string") {
      out[key] = v;
    }
  }
  return out;
}

function placeholders(text: string): string[] {
  const found = new Set<string>();
  const re = /%\{([a-zA-Z0-9_]+)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) found.add(m[1]!);
  return [...found].sort();
}

function menuLabels(): string[] {
  const labels: string[] = [];
  for (const item of appMenuItems()) {
    if (item && typeof item === "object" && "label" in item && typeof item.label === "string") {
      labels.push(item.label);
    }
  }
  return labels;
}

test("built-in en and zh-CN catalogs have identical keys, non-empty values, and matching placeholders", () => {
  const en = flattenCatalog(enCatalog as Record<string, unknown>);
  const zh = flattenCatalog(zhCnCatalog as Record<string, unknown>);

  const enKeys = Object.keys(en).sort();
  const zhKeys = Object.keys(zh).sort();

  const missingInZh = enKeys.filter((k) => !(k in zh));
  const extraInZh = zhKeys.filter((k) => !(k in en));
  expect(missingInZh).toEqual([]);
  expect(extraInZh).toEqual([]);

  const badPlaceholders: string[] = [];
  const emptyValues: string[] = [];
  for (const key of enKeys) {
    if (!en[key]!.trim()) emptyValues.push(`en:${key}`);
    if (!zh[key]!.trim()) emptyValues.push(`zh-CN:${key}`);
    const enParams = placeholders(en[key]!);
    const zhParams = placeholders(zh[key]!);
    if (JSON.stringify(enParams) !== JSON.stringify(zhParams)) {
      badPlaceholders.push(`${key}: en=${enParams.join(",")} zh=${zhParams.join(",")}`);
    }
  }
  expect(emptyValues).toEqual([]);
  expect(badPlaceholders).toEqual([]);
});

test("locale normalization and matching handle macOS zh-Hans-CN and fallback cleanly", () => {
  expect(normalizeLocaleTag("zh_Hans_CN")).toBe("zh-Hans-CN");
  expect(normalizeLocaleTag("zh-cn")).toBe("zh-CN");
  expect(normalizeLocaleTag("en_US")).toBe("en-US");

  const builtin = availableLanguages().map((item) => item.locale);
  expect(builtin).toEqual(["en", "zh-CN"]);
  expect(languageDisplayName("en")).toBe("English");
  expect(languageDisplayName("zh-CN")).toBe("简体中文");

  expect(matchAvailableLocale("zh-Hans-CN", builtin)).toBe("zh-CN");
  expect(matchAvailableLocale("zh-Hans", builtin)).toBe("zh-CN");
  expect(matchAvailableLocale("zh-SG", builtin)).toBe("zh-CN");
  expect(matchAvailableLocale("zh", builtin)).toBe("zh-CN");
  expect(matchAvailableLocale("zh-Hant-TW", builtin)).toBeNull();
  expect(matchAvailableLocale("en-GB", builtin)).toBe("en");
  expect(matchAvailableLocale("fr-FR", builtin)).toBeNull();

  expect(resolveSystemLocale(["zh-Hans-CN", "en-US"], builtin)).toBe("zh-CN");
  expect(resolveSystemLocale(["fr-FR"], builtin)).toBe("en");
  expect(resolveSystemLocale(["zh-Hant-TW"], builtin)).toBe("en");
});

test("switching language updates translations, commands, and macOS menu items live without restart", () => {
  const prev = settings().language;
  try {
    setLanguage("en");
    expect(resolvedLocale()).toBe("en");
    expect(t("settings.nav.general")).toBe("General");
    expect(t("language.rowLabel")).toBe("Display language");
    expect(commandsById.get("tab.new")?.title).toBe("New Tab");
    expect(commandsById.get("view.changeLanguage")?.title).toBe("Change Language...");
    expect(menuLabels()).toContain("File");

    setLanguage("zh-CN");
    expect(resolvedLocale()).toBe("zh-CN");
    expect(settings().language).toBe("zh-CN");
    expect(t("settings.nav.general")).toBe("通用");
    expect(t("language.rowLabel")).toBe("界面语言");
    expect(commandsById.get("tab.new")?.title).toBe("新建标签页");
    expect(commandsById.get("view.changeLanguage")?.title).toBe("切换语言...");
    // English keywords stay intact for bilingual search in Command Palette.
    expect(commandsById.get("tab.new")?.keywords?.toLowerCase()).toContain("new tab");
    expect(tEn("settings.nav.general")).toBe("General");
    expect(menuLabels()).toContain("文件");
    expect(menuLabels()).toContain("视图");

    setLanguage("en");
    expect(resolvedLocale()).toBe("en");
    expect(commandsById.get("tab.new")?.title).toBe("New Tab");
    expect(menuLabels()).toContain("File");
  } finally {
    setLanguage(prev);
  }
});

test("UI follows zh-Hans-CN system locale in auto mode and supports bilingual Command Palette search", async () => {
  const app = await open("./I18nHarness.tsx", {
    platform: "macos",
    width: 960,
    height: 700,
    locale: "zh-CN",
    localeSettings: { languages: ["zh-Hans-CN", "en-US"] },
  });

  await app.waitFor("id:i18n-resolved-zh-CN");
  expect(app.texts()).toContain("界面语言");
  expect(app.texts()).toContain("通用");

  // Open Command Palette and search in English while UI is in Simplified Chinese.
  await app.press("id:open-palette");
  await app.waitFor("id:palette-input");
  await app.type("id:palette-input", "change language");
  await app.wait(60);
  expect(app.texts().some((line) => line.includes("切换语言"))).toBe(true);

  // Enter the Language picker subpage from the palette and select English live.
  await app.press("id:palette-row-view.changeLanguage");
  await app.waitFor("id:palette-row-lang-en");
  await app.press("id:palette-row-lang-en");
  await app.waitFor("id:i18n-resolved-en");
  expect(app.texts()).toContain("Display language");
  expect(app.texts()).toContain("General");

  // NSH reports the explicit locale first until its override is cleared.
  // Going back to Auto must recover the system, not the last selection.
  await app.press("id:open-palette");
  await app.waitFor("id:palette-input");
  await app.type("id:palette-input", "change language");
  await app.press("id:palette-row-view.changeLanguage");
  await app.waitFor("id:palette-row-lang-auto");
  expect(app.texts("id:palette-row-lang-auto").join("")).not.toContain("(English)");
  await app.press("id:palette-row-lang-auto");
  await app.waitFor("id:i18n-resolved-zh-CN");
  await app.setLocaleSettings({ languages: ["en-GB"] });
  await app.waitFor("id:i18n-resolved-en");

  // An explicit selection remains in place when system preferences change.
  await app.press("id:switch-zh");
  await app.waitFor("id:i18n-resolved-zh-CN");
  await app.setLocaleSettings({ languages: ["en-US"] });
  expect(app.texts()).toContain("界面语言");
  app.dispose();
});
