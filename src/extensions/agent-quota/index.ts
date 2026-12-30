// Public entry point for the standalone OMG 1.x Agent Quota extension.

export * from "./types";
export * from "./format";
export * from "./persistence";
export * from "./host";
export * from "./store";
export * from "./registry";

export {
  codexQuotaProvider,
  claudeQuotaProvider,
  antigravityQuotaProvider,
  createBuiltInQuotaProviders,
  createProviderRegistry,
  parseCodexRateLimitsPayload,
  parseCodexTranscriptJsonl,
  parseClaudeStatusLinePayload,
  parseClaudeSettingsReadOnly,
  parseAntigravityUsagePayload,
  parseAntigravityBannerText,
} from "./providers/index";

export {
  QuotaBar,
  QuotaToneDot,
  QuotaProvenanceBadge,
  QuotaFixedRefreshSlot,
} from "./ui/primitives";
export { CompactQuotaView, type CompactQuotaViewProps } from "./ui/CompactView";
export { InspectorQuotaView, type InspectorQuotaViewProps } from "./ui/InspectorView";
export { DetailQuotaView, type DetailQuotaViewProps } from "./ui/DetailView";
