// Public entry point for the standalone OMG 1.x AI Rename extension.
//
// Wires together configuration, persistent scope-isolated title storage,
// opt-in AI title generation service, 4-slot title resolution, lifecycle
// coordinator, host adapters, and native Nex UI components without modifying
// any shared host files.

import type { Accessor } from "nsh";
import {
  createAiRenameConfigStore,
  createDefaultStorageHost,
  createMemorySecretStoreHost,
  createSystemClockHost,
  resolveEffectiveLanguage,
  type AiRenameConfigStore,
} from "./config";
import {
  createAiRenameCoordinator,
  type AiRenameCoordinator,
  type RegenerateTabOptions,
} from "./coordinator";
import {
  createDefaultHttpHost,
  createInMemoryTitleSlotHost,
  createNexWorkspaceHost,
  createNullAgentSessionHost,
} from "./host-adapters";
import type { ResolvedTitleResult } from "./resolver";
import { createAiTitleService, type AiTitleService } from "./service";
import { createTitleStore, type TitleStore } from "./store";
import type {
  AgentSessionHost,
  AiRenameConfig,
  AiRenameRuntimeStatus,
  ClockHost,
  HttpHost,
  ManualRenameResult,
  ModelTitleGenerator,
  RestoreAutoResult,
  SecretStoreHost,
  StorageHost,
  TitleSlotHost,
  WorkspaceHost,
} from "./types";
import type { AiRenameActionsProps } from "./ui/AiRenameActions";
import type { AiRenameSettingsPageProps, ConnectionTestResult } from "./ui/AiRenameSettingsPage";

// ---------------------------------------------------------------------------
// Top-Level Host Bundle & Extension Factory
// ---------------------------------------------------------------------------

export interface AiRenameHostBundle {
  readonly workspace: WorkspaceHost;
  readonly titleSlots: TitleSlotHost;
  readonly agentSessions: AgentSessionHost;
  readonly storage: StorageHost;
  readonly secrets: SecretStoreHost;
  readonly http: HttpHost;
  readonly clock: ClockHost;
}

/** Builds a default host bundle combining live read-only Nex adapters with
 * conservative injectable fallbacks for not-yet-wired host hooks. */
export function createDefaultAiRenameHost(
  overrides: Partial<AiRenameHostBundle> = {},
): AiRenameHostBundle {
  return {
    workspace: overrides.workspace ?? createNexWorkspaceHost(),
    titleSlots: overrides.titleSlots ?? createInMemoryTitleSlotHost(),
    agentSessions: overrides.agentSessions ?? createNullAgentSessionHost(),
    storage: overrides.storage ?? createDefaultStorageHost(),
    secrets: overrides.secrets ?? createMemorySecretStoreHost(),
    http: overrides.http ?? createDefaultHttpHost(),
    clock: overrides.clock ?? createSystemClockHost(),
  };
}

export interface AiRenameExtensionOptions {
  /** Partial or full host dependency injection overrides. */
  readonly host?: Partial<AiRenameHostBundle>;
  /** Optional pre-constructed config store (caller owns disposal if injected). */
  readonly configStore?: AiRenameConfigStore;
  /** Optional pre-constructed title store (caller owns disposal if injected). */
  readonly titleStore?: TitleStore;
  /** Optional custom/mock model generator (replaces default `createAiTitleService`). */
  readonly modelGenerator?: ModelTitleGenerator;
  /** Initial configuration patch applied when creating the internal config store. */
  readonly initialConfig?: Partial<AiRenameConfig>;
  /** Optional custom storage key for config persistence. */
  readonly configStorageKey?: string;
  /** Optional custom storage key for title store persistence. */
  readonly titleStorageKey?: string;
  /** Persistence debounce in ms for internal stores (default `150` for config, `0` for titles). */
  readonly persistDelayMs?: number;
  /** Locale string or getter used when `config.language === "auto"`. */
  readonly locale?: string | (() => string | null | undefined);
  /** Local home directory used for project name extraction and path abbreviation. */
  readonly homeDir?: string | null;
  /** Automatically load persisted stores and enable (if `config.enabled`) upon creation (default `false`). */
  readonly autoStart?: boolean;
}

export interface AiRenameExtension {
  readonly host: AiRenameHostBundle;
  readonly configStore: AiRenameConfigStore;
  readonly titleStore: TitleStore;
  /** Default `AiTitleService` when created internally, or `null` when a custom `modelGenerator` was injected. */
  readonly service: AiTitleService | null;
  readonly modelGenerator: ModelTitleGenerator;
  readonly coordinator: AiRenameCoordinator;
  /** Reactive runtime status signal for UI bindings. */
  readonly status: Accessor<AiRenameRuntimeStatus>;

  /** Loads persisted config & titles from `StorageHost` and enables the coordinator when `config.enabled` is true. */
  start(): Promise<void>;
  /** Enables the extension (persisting `enabled: true` if needed) and starts lifecycle listeners. */
  enable(): void;
  /** Disables the coordinator and releases all active listeners, timers, and in-flight requests. */
  disable(): void;
  /** Permanently disposes coordinator and all internally created stores/services. */
  dispose(): void;
  /** Whether the extension is currently active, enabled, and not disposed. */
  isEnabled(): boolean;

  /** Resolves the effective display title for a tab via 4-slot precedence. */
  resolveTabTitle(tabId: number): ResolvedTitleResult;
  /** Resolves the effective display title for a pane via 4-slot precedence. */
  resolvePaneTitle(paneId: number): ResolvedTitleResult;

  /** Manually regenerates the focused tab's title (or a specific tab). */
  regenerateTab(tabId: number, options?: RegenerateTabOptions): Promise<ManualRenameResult>;
  regenerateFocusedTab(options?: RegenerateTabOptions): Promise<ManualRenameResult>;
  regenerateAllTabs(): Promise<ManualRenameResult[]>;

  /** Unlocks manual rename override and restores automatic naming. */
  restoreAutoNaming(tabId: number): Promise<RestoreAutoResult>;
  restoreAutoNamingFocusedTab(): Promise<RestoreAutoResult>;

  /** Runs a lightweight opt-in connectivity test against the configured AI endpoint. */
  testConnection(): Promise<ConnectionTestResult>;

  /** Ready-to-spread props for mounting `<AiRenameSettingsPage />`. */
  getSettingsProps(): AiRenameSettingsPageProps;
  /** Ready-to-spread props for mounting `<AiRenameActions />`. */
  getActionsProps(overrides?: Partial<Pick<AiRenameActionsProps, "sectionTitle" | "compact">>): AiRenameActionsProps;
}

/** Creates a fully wired, independently toggleable OMG 1.x AI Rename extension instance. */
export function createAiRenameExtension(options: AiRenameExtensionOptions = {}): AiRenameExtension {
  const host = createDefaultAiRenameHost(options.host);

  const ownsConfigStore = !options.configStore;
  const configStore =
    options.configStore ??
    createAiRenameConfigStore({
      storage: host.storage,
      secrets: host.secrets,
      storageKey: options.configStorageKey,
      clock: host.clock,
      persistDelayMs: options.persistDelayMs,
      initialConfig: options.initialConfig,
    });

  const ownsTitleStore = !options.titleStore;
  const titleStore =
    options.titleStore ??
    createTitleStore({
      storage: host.storage,
      storageKey: options.titleStorageKey,
      clock: host.clock,
      maxWidth: () => configStore.config().maxWidth,
      persistDelayMs: options.persistDelayMs ?? 0,
    });

  const ownsService = !options.modelGenerator;
  const internalService: AiTitleService | null = ownsService
    ? createAiTitleService({
        configStore,
        http: host.http,
        clock: host.clock,
      })
    : null;
  const modelGenerator: ModelTitleGenerator = options.modelGenerator ?? internalService!;

  const coordinator = createAiRenameCoordinator({
    workspace: host.workspace,
    titleSlots: host.titleSlots,
    agentSessions: host.agentSessions,
    configStore,
    titleStore,
    modelGenerator,
    clock: host.clock,
    locale: options.locale,
    homeDir: options.homeDir,
  });

  let disposed = false;
  let manuallyDisabled = false;
  let startPromise: Promise<void> | null = null;

  async function start(): Promise<void> {
    if (disposed) return;
    if (startPromise) return startPromise;
    startPromise = (async () => {
      // Load config first so `titleStore` reads the user's persisted `maxWidth` on reload.
      await configStore.load();
      if (disposed) return;
      await titleStore.load();
      if (disposed || manuallyDisabled) return;
      if (configStore.config().enabled) {
        coordinator.enable();
      }
    })();
    return startPromise;
  }

  function enable(): void {
    if (disposed) return;
    manuallyDisabled = false;
    if (!configStore.config().enabled) {
      configStore.setEnabled(true);
    }
    coordinator.enable();
  }

  function disable(): void {
    if (disposed) return;
    manuallyDisabled = true;
    coordinator.disable();
    internalService?.onConfigChanged();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    manuallyDisabled = true;
    coordinator.dispose();
    if (ownsService) {
      internalService?.dispose();
    }
    if (ownsTitleStore) {
      titleStore.dispose();
    }
    if (ownsConfigStore) {
      configStore.dispose();
    }
  }

  function resolveCurrentTabId(): number | null {
    const focusedPaneId = host.workspace.getFocusedPaneId();
    if (focusedPaneId == null) return null;
    return host.workspace.getTabOfPane(focusedPaneId)?.tab.id ?? null;
  }

  function currentTabLabel(): string | null {
    // Track reactive coordinator/store signals so UI bindings update cleanly.
    coordinator.status();
    titleStore.revision();
    const tabId = resolveCurrentTabId();
    if (tabId == null) return null;
    return coordinator.resolveTabTitle(tabId).title;
  }

  function isCurrentTabLocked(): boolean {
    coordinator.status();
    titleStore.revision();
    const tabId = resolveCurrentTabId();
    if (tabId == null) return false;
    return coordinator.resolveTabTitle(tabId).isLocked;
  }

  async function testConnection(): Promise<ConnectionTestResult> {
    if (disposed || manuallyDisabled) {
      return { ok: false, message: "Enable AI Rename before testing the connection." };
    }
    const cfg = configStore.config();
    if (!cfg.enabled) {
      return { ok: false, message: "Enable AI Rename before testing the connection." };
    }
    if (!cfg.allowExternalRequests) {
      return { ok: false, message: "Enable external AI opt-in before testing the connection." };
    }
    const localeVal = typeof options.locale === "function" ? options.locale() : options.locale;
    const outcome = await modelGenerator.generateTitle({
      firstPrompt: "Verify terminal session title endpoint connectivity",
      language: resolveEffectiveLanguage(cfg.language, localeVal),
      maxWidth: cfg.maxWidth,
      customPrompt: cfg.customPrompt,
      force: true,
    });
    if (outcome.status === "ok") {
      return { ok: true, message: `Connection succeeded (sample title: “${outcome.title}”).` };
    }
    return {
      ok: false,
      message: outcome.reason ?? `Connection test failed (${outcome.status}).`,
    };
  }

  function getSettingsProps(): AiRenameSettingsPageProps {
    return {
      configStore,
      status: coordinator.status,
      currentTabLabel,
      isCurrentTabLocked,
      onRegenerateCurrent: () => coordinator.regenerateFocusedTab(),
      onRestoreAutoCurrent: () => coordinator.restoreAutoNamingFocusedTab(),
      onTestConnection: testConnection,
    };
  }

  function getActionsProps(
    overrides: Partial<Pick<AiRenameActionsProps, "sectionTitle" | "compact">> = {},
  ): AiRenameActionsProps {
    return {
      enabled: () => !disposed && coordinator.status().enabled,
      status: coordinator.status,
      currentTabLabel,
      isCurrentTabLocked,
      onRegenerateCurrent: () => coordinator.regenerateFocusedTab(),
      onRestoreAutoCurrent: () => coordinator.restoreAutoNamingFocusedTab(),
      sectionTitle: overrides.sectionTitle,
      compact: overrides.compact,
    };
  }

  if (options.autoStart) {
    void start();
  }

  return {
    host,
    configStore,
    titleStore,
    service: internalService,
    modelGenerator,
    coordinator,
    status: coordinator.status,
    start,
    enable,
    disable,
    dispose,
    isEnabled: () => !disposed && coordinator.isEnabled(),
    resolveTabTitle: (tabId) => coordinator.resolveTabTitle(tabId),
    resolvePaneTitle: (paneId) => coordinator.resolvePaneTitle(paneId),
    regenerateTab: (tabId, regenOpts) => coordinator.regenerateTab(tabId, regenOpts),
    regenerateFocusedTab: (regenOpts) => coordinator.regenerateFocusedTab(regenOpts),
    regenerateAllTabs: () => coordinator.regenerateAllTabs(),
    restoreAutoNaming: (tabId) => coordinator.restoreAutoNaming(tabId),
    restoreAutoNamingFocusedTab: () => coordinator.restoreAutoNamingFocusedTab(),
    testConnection,
    getSettingsProps,
    getActionsProps,
  };
}

// ---------------------------------------------------------------------------
// Re-exports (explicit to keep `isolatedModules: true` clean & collision-free)
// ---------------------------------------------------------------------------

// Core Types & Scope Helpers (`types.ts`)
export {
  AGENT_KIND_PATTERN,
  CONVERSATION_ID_PATTERN,
  KNOWN_AGENT_KINDS,
  MAX_CONVERSATION_ID_BYTES,
  STORED_TITLE_SOURCE_RANK,
  isKnownAgentKind,
  isValidAgentKind,
  isValidConversationId,
  isVerifiedScope,
  makeConversationKey,
  normalizeScopeHost,
  normalizeVerifiedScope,
  parseConversationKey,
  parseScopeKey,
  sameSessionScope,
  serializeConversationKey,
  serializeScopeKey,
} from "./types";
export type {
  AgentConversationKey,
  AgentKind,
  AgentSessionHost,
  AiModelConfig,
  AiProviderConfig,
  AiProviderKind,
  AiRenameCircuitState,
  AiRenameConfig,
  AiRenameErrorCode,
  AiRenameErrorInfo,
  AiRenameRuntimeStatus,
  AiRenameTrigger,
  AiTitleRoute,
  ClockHost,
  ConversationTitleSeed,
  HttpFetchFn,
  HttpHost,
  HttpRequestInit,
  HttpResponseLike,
  KnownAgentKind,
  LegacyImportResult,
  LegacyOmgSettingsInput,
  LegacyRexConfigInput,
  LegacyRexEndpointInput,
  ManualRenameResult,
  ModelTitleGenerator,
  PaneAgentBinding,
  ResolvedEndpointConfig,
  ResolvedTitle,
  ResolvedTitleLanguage,
  RestoreAutoResult,
  SecretStoreHost,
  SessionScope,
  StorageHost,
  StoredTitleRecord,
  StoredTitleSource,
  TimerHandle,
  TitleChangeNotification,
  TitleChangeReason,
  TitleGenerationOutcome,
  TitleGenerationRequest,
  TitleLanguage,
  TitleNamingMode,
  TitleSlots,
  TitleSlotHost,
  TitleSource,
  TitleStoreArchive,
  VerifiedSessionScope,
  WorkspaceHost,
  WorkspaceToast,
} from "./types";

// Config Store & Legacy Importers (`config.ts`)
export {
  AI_RENAME_CONFIG_STORAGE_KEY,
  AI_RENAME_SECRET_KEY_PREFIX,
  DEFAULT_AI_RENAME_CONFIG,
  DEFAULT_RETRY_DELAYS_MS,
  DEFAULT_TITLE_MAX_WIDTH,
  LEGACY_OMG_V1_PROVIDER_ID,
  LEGACY_REX_PROVIDER_ID,
  MAX_BASE_URL_LEN,
  MAX_CUSTOM_PROMPT_LEN,
  MAX_MODEL_ID_LEN,
  MAX_MODELS_PER_PROVIDER,
  MAX_PROVIDER_ID_LEN,
  MAX_PROVIDER_NAME_LEN,
  MAX_PROVIDERS,
  MAX_TITLE_MAX_WIDTH,
  MAX_TOKEN_LIMIT,
  MIN_TITLE_MAX_WIDTH,
  clampMaxWidth,
  cloneConfig,
  createAiRenameConfigStore,
  createDefaultStorageHost,
  createMemorySecretStoreHost,
  createMemoryStorageHost,
  createSystemClockHost,
  importLegacyOmgConfig,
  importLegacyRexConfig,
  isExternalAiReady,
  normalizeConfig,
  normalizeProviderConfig,
  parseTitleLanguage,
  parseTokenLimit,
  resolveActiveProvider,
  resolveEffectiveLanguage,
  resolveRouteMaxOutputTokens,
  secretKeyForProvider,
} from "./config";
export type {
  AiRenameConfigStore,
  AiRenameConfigStoreOptions,
  ConfigChangeListener,
  ConfigChangeMeta,
} from "./config";

// Redaction & Prompt Cleaning (`redactor.ts`)
export {
  DEFAULT_XML_CLOSING_TAGS,
  REDACTED_PLACEHOLDER,
  SECRET_REDACTION_RULE_COUNT,
  cleanPromptSeedText,
  escapeXmlClosingTags,
  extractProjectName,
  redactContext,
  redactForTitle,
  redactSecrets,
  redactSensitivePaths,
  truncateUtf8Bytes,
  utf8ByteLength,
} from "./redactor";
export type { CleanPromptSeedOptions } from "./redactor";

// Sanitizer & Display Width (`sanitizer.ts`)
export {
  NATIVE_TITLE_MAX_WIDTH,
  cleanTerminalTail,
  containsCJK,
  displayWidth,
  extractLocalFallbackTitle,
  graphemeDisplayWidth,
  isGenericShell,
  isGenericTerminalTitle,
  isMeaningfulTerminalSignal,
  normalizeDisplayTitle,
  sanitizeTitle,
  segmentGraphemes,
  segmentGraphemesFallback,
  stripAgentDecoratedTerminalTitle,
  stripAnsiAndEscapes,
  stripFencedCodeBlocks,
  trimTrailingEllipsis,
  truncateDisplayColumns,
} from "./sanitizer";
export type { AgentTerminalTitleContext, SanitizeTitleOptions } from "./sanitizer";

// Endpoint Validation & HTTP Client (`endpoint.ts`)
export {
  ANTHROPIC_API_VERSION,
  AiHttpError,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  EndpointValidationError,
  MAX_RESPONSE_BYTES,
  buildAuthHeaders,
  buildHttpRequest,
  buildRequestBody,
  buildRequestUrl,
  createAiHttpClient,
  formatErrorDetail,
  isLocalHost,
  parseAnthropicResponse,
  parseOpenAIResponse,
  stripThinkBlocks,
  tryValidateBaseUrl,
  validateBaseUrl,
} from "./endpoint";
export type {
  AiHttpClient,
  AiHttpClientOptions,
  AiHttpErrorCode,
  AiHttpErrorOptions,
  BuiltHttpRequest,
  CompleteTitleParams,
  CompleteTitleResult,
  EndpointValidationErrorCode,
  OutputLimitField,
  ParsedModelResponse,
} from "./endpoint";

// AI Title Service (`service.ts`)
export {
  DEFAULT_MAX_CUSTOM_PROMPT_CHARS,
  DEFAULT_MAX_NATIVE_TITLE_BYTES,
  DEFAULT_MAX_PROJECT_NAME_BYTES,
  DEFAULT_MAX_PROMPT_BYTES,
  DEFAULT_POLL_INTERVAL_MS,
  buildTitleSystemPrompt,
  buildTitleUserMessage,
  createAiTitleService,
} from "./service";
export type {
  AiTitleService,
  AiTitleServiceOptions,
  BuildSystemPromptOptions,
  BuildUserMessageOptions,
} from "./service";

// Title Store (`store.ts`)
export {
  AI_RENAME_TITLE_STORE_STORAGE_KEY,
  DEFAULT_MAX_TITLE_RECORDS,
  DEFAULT_TITLE_RETENTION_MS,
  TITLE_STORE_ARCHIVE_VERSION,
  createTitleStore,
  isRecordVisibleInMode,
} from "./store";
export type {
  ConversationKeyInput,
  TitleStore,
  TitleStoreChangeEvent,
  TitleStoreChangeType,
  TitleStoreListener,
  TitleStoreOptions,
  TitleStoreSetOptions,
} from "./store";

// 4-Slot Title Resolver (`resolver.ts`)
export {
  abbreviateLocalPath,
  abbreviateRemotePath,
  formatScopeLocation,
  getAgentDisplayName,
  pathBaseName,
  resolvePaneTitle,
  resolveTabTitle,
} from "./resolver";
export type {
  PaneTitleInput,
  ResolveTitleOptions,
  ResolvedTitleResult,
  TabTitleInput,
} from "./resolver";

// Lifecycle Coordinator (`coordinator.ts`)
export { createAiRenameCoordinator } from "./coordinator";
export type {
  AiRenameCoordinator,
  AiRenameCoordinatorOptions,
  RegenerateTabOptions,
} from "./coordinator";

// Host & Test Adapters (`host-adapters.ts`)
export {
  createDefaultHttpHost,
  createInMemoryTitleSlotHost,
  createMockAgentSessionHost,
  createMockWorkspaceHost,
  createNexWorkspaceHost,
  createNullAgentSessionHost,
} from "./host-adapters";
export type {
  InMemoryTitleSlotHost,
  InMemoryTitleSlotHostOptions,
  MockAgentSessionHost,
  MockSeedResolver,
  MockWorkspaceHost,
  NexWorkspaceHostOptions,
} from "./host-adapters";

// Native Nex UI Components (`ui/`)
export { AiRenameActions, describeRuntimeStatus } from "./ui/AiRenameActions";
export type {
  AiRenameActionFeedback,
  AiRenameActionsProps,
  RuntimeStatusPresentation,
} from "./ui/AiRenameActions";
export { AiRenameSettingsPage, DEFAULT_UI_PROVIDER_ID } from "./ui/AiRenameSettingsPage";
export type {
  AiRenameSettingsPageProps,
  ConnectionTestResult,
} from "./ui/AiRenameSettingsPage";
