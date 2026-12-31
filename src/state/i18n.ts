// Built-in internationalization (i18n) for OMG 1.0, backed directly by NSH's
// native `locales/*.json` catalogs (`nsh/i18n`) for compile-time key/parameter
// checking, zero cold-start flicker, and zero external runtime dependencies.

import { computed, effect, localeSettings, untracked } from "nsh";
import {
  setLocale as nshSetLocale,
  t as nshT,
  type LocaleTag,
  type TranslationKey,
  type Translations,
} from "nsh/i18n";
import { setSetting, settings } from "./settings";

export interface LanguageOption {
  readonly locale: LocaleTag;
  readonly label: string;
  readonly englishLabel: string;
}

export const BUILTIN_LOCALES: readonly LanguageOption[] = [
  { locale: "en", label: "English", englishLabel: "English" },
  { locale: "zh-CN", label: "简体中文", englishLabel: "Simplified Chinese" },
];

/** All built-in languages supported by OMG. */
export const availableLanguages = (): readonly LanguageOption[] => BUILTIN_LOCALES;

/** Canonicalizes a BCP 47 tag (`zh_cn` -> `zh-CN`, `zh-hans-cn` -> `zh-Hans-CN`). */
export function normalizeLocaleTag(raw: string): string {
  const parts = raw
    .trim()
    .replace(/_/g, "-")
    .split("-")
    .filter(Boolean);
  if (parts.length === 0) return "";
  return parts
    .map((part, index) => {
      if (index === 0) return part.toLowerCase();
      if (part.length === 4 && /^[a-z]+$/i.test(part)) {
        return part[0].toUpperCase() + part.slice(1).toLowerCase();
      }
      if ((part.length === 2 && /^[a-z]+$/i.test(part)) || (part.length === 3 && /^\d+$/.test(part))) {
        return part.toUpperCase();
      }
      return part.toLowerCase();
    })
    .join("-");
}

/** Match one requested BCP 47 tag against the list of built-in locale tags. */
export function matchAvailableLocale(
  requested: string,
  available: readonly string[] = BUILTIN_LOCALES.map((item) => item.locale),
): string | null {
  const norm = normalizeLocaleTag(requested);
  if (!norm) return null;
  const lower = norm.toLowerCase();
  const byLower = new Map(available.map((tag) => [tag.toLowerCase(), tag]));

  // 1. Exact case-insensitive match (e.g. `en`, `zh-CN`).
  const exact = byLower.get(lower);
  if (exact) return exact;

  // 2. Chinese script/region mapping: macOS commonly reports `zh-Hans-CN` or `zh-Hans`.
  if (lower === "zh" || lower === "zh-hans" || lower.startsWith("zh-hans-") || lower === "zh-cn" || lower === "zh-sg") {
    const hans = byLower.get("zh-cn") ?? byLower.get("zh-hans");
    if (hans) return hans;
  }
  if (lower === "zh-hant" || lower.startsWith("zh-hant-") || lower === "zh-tw" || lower === "zh-hk" || lower === "zh-mo") {
    const hant = byLower.get("zh-tw") ?? byLower.get("zh-hant");
    if (hant) return hant;
  }

  // 3. Drop trailing subtags progressively (`en-GB` -> `en`).
  const parts = norm.split("-");
  for (let len = parts.length - 1; len >= 1; len--) {
    const prefix = parts.slice(0, len).join("-").toLowerCase();
    if (prefix === "zh" && (lower.includes("hant") || lower.endsWith("-tw") || lower.endsWith("-hk") || lower.endsWith("-mo"))) {
      continue;
    }
    const found = byLower.get(prefix);
    if (found) return found;
  }

  return null;
}

/** Resolve the best built-in locale from a user's preferred language list. */
export function resolveSystemLocale(
  preferred: readonly string[] = localeSettings().languages,
  available: readonly string[] = BUILTIN_LOCALES.map((item) => item.locale),
): LocaleTag {
  for (const candidate of preferred) {
    const matched = matchAvailableLocale(candidate, available);
    if (matched) return matched as LocaleTag;
  }
  return "en";
}

/** Only a user-selected language may override the platform preferences. */
export const languageOverride = computed<LocaleTag | null>(() => {
  const pref = settings().language?.trim();
  return pref && pref.toLowerCase() !== "auto" ? matchAvailableLocale(pref) : null;
});

export const resolvedLocale = computed<LocaleTag>(() => languageOverride() ?? resolveSystemLocale());

// NSH puts an override first in localeSettings().languages. Only show the
// system's resolved name while actually following the platform.
export function systemLanguageLabel(): string {
  return languageOverride() ? t("language.followSystem")
    : t("language.systemDefault", { name: languageDisplayName(resolvedLocale()) });
}

/** Display name for a locale tag (`"zh-CN"` -> `"简体中文"`). */
export function languageDisplayName(localeTag: string): string {
  const norm = normalizeLocaleTag(localeTag).toLowerCase();
  const found = BUILTIN_LOCALES.find((item) => item.locale.toLowerCase() === norm);
  return found?.label ?? localeTag;
}

export type TranslationArgs<K extends TranslationKey> = K extends keyof Translations
  ? keyof Translations[K] extends never
    ? [options?: { locale?: LocaleTag }]
    : [options: Translations[K] & { locale?: LocaleTag }]
  : [options?: { locale?: LocaleTag; [name: string]: unknown }];

/** Reactive translation lookup backed by NSH's compiled `locales/*.json` catalogs. */
export function t<K extends TranslationKey>(key: K, ...args: TranslationArgs<K>): string {
  const options = args[0] as Record<string, unknown> | undefined;
  const target = (typeof options?.locale === "string" ? options.locale : resolvedLocale()) as LocaleTag;
  const nextOptions = options ? { ...options, locale: target } : { locale: target };
  return (nshT as (k: string, opts?: Record<string, unknown>) => string)(key as string, nextOptions);
}

/** Looks up the canonical English string (used for bilingual Command Palette & Settings search). */
export function tEn<K extends TranslationKey>(key: K, ...args: TranslationArgs<K>): string {
  const options = args[0] as Record<string, unknown> | undefined;
  const nextOptions = options ? { ...options, locale: "en" } : { locale: "en" };
  return (nshT as (k: string, opts?: Record<string, unknown>) => string)(key as string, nextOptions);
}

/** Persist the user's display language choice (`"auto"` or a built-in locale tag). */
export function setLanguage(language: string): void {
  const trimmed = language.trim();
  const value = !trimmed || trimmed.toLowerCase() === "auto" ? "auto" : normalizeLocaleTag(trimmed);
  setSetting("language", value);
}

/** Clear the native override in Auto so language and regional changes reach the app. */
export function startI18n(): void {
  let lastApplied: LocaleTag | null = null;
  effect(() => {
    const target = languageOverride();
    if (target === lastApplied) return;
    lastApplied = target;
    untracked(() => {
      try {
        nshSetLocale(target);
      } catch {
        // Headless test environments without full Intl data still work through `t()`.
      }
    });
  });
}
