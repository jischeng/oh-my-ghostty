// Built-in provider exports and extensible provider registry.

import type {
  AgentQuotaProviderId,
  QuotaProvider,
  QuotaProviderRegistry,
} from "../types";
import {
  antigravityQuotaProvider,
  parseAntigravityBannerText,
  parseAntigravityUsagePayload,
} from "./antigravity";
import {
  claudeQuotaProvider,
  parseClaudeSettingsReadOnly,
  parseClaudeStatusLinePayload,
} from "./claude";
import {
  codexQuotaProvider,
  parseCodexRateLimitsPayload,
  parseCodexTranscriptJsonl,
} from "./codex";

export {
  antigravityQuotaProvider,
  claudeQuotaProvider,
  codexQuotaProvider,
  parseAntigravityBannerText,
  parseAntigravityUsagePayload,
  parseClaudeSettingsReadOnly,
  parseClaudeStatusLinePayload,
  parseCodexRateLimitsPayload,
  parseCodexTranscriptJsonl,
};

export function createBuiltInQuotaProviders(): QuotaProvider[] {
  return [codexQuotaProvider, claudeQuotaProvider, antigravityQuotaProvider];
}

export function createProviderRegistry(
  initialProviders?: readonly QuotaProvider[],
): QuotaProviderRegistry {
  const entries = new Map<AgentQuotaProviderId, QuotaProvider>();
  const seed = initialProviders ?? createBuiltInQuotaProviders();
  for (const provider of seed) {
    entries.set(provider.id, provider);
  }

  return {
    get(id: AgentQuotaProviderId): QuotaProvider | undefined {
      return entries.get(id);
    },
    list(): readonly QuotaProvider[] {
      return Array.from(entries.values());
    },
    ids(): readonly AgentQuotaProviderId[] {
      return Array.from(entries.keys());
    },
    has(id: AgentQuotaProviderId): boolean {
      return entries.has(id);
    },
    register(provider: QuotaProvider): void {
      entries.set(provider.id, provider);
    },
    unregister(id: AgentQuotaProviderId): boolean {
      return entries.delete(id);
    },
  };
}
