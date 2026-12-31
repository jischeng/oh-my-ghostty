// Native Nex Settings page for OMG 1.x AI Rename.
// Built strictly from `src/ui` components and semantic `theme.json` tokens
// (zero raw hex colors, zero custom control restyling, pure NSH signals).

import { platform, signal, Text, View } from "nsh";
import {
  Badge,
  Button,
  Card,
  Icon,
  PopupSelect,
  Row,
  Section,
  Segmented,
  StatusCard,
  Stepper,
  Switch,
  TextArea,
  TextField,
  type Option,
} from "../../../ui";
import { t } from "../../../state/i18n";
import {
  MAX_TITLE_MAX_WIDTH,
  MIN_TITLE_MAX_WIDTH,
  resolveActiveProvider,
  type AiRenameConfigStore,
} from "../config";
import { tryValidateBaseUrl } from "../endpoint";
import type {
  AiProviderConfig,
  AiProviderKind,
  AiRenameRuntimeStatus,
  ManualRenameResult,
  RestoreAutoResult,
  TitleLanguage,
  TitleNamingMode,
} from "../types";
import {
  AiRenameActions,
  describeRuntimeStatus,
  type AiRenameActionFeedback,
} from "./AiRenameActions";

export const DEFAULT_UI_PROVIDER_ID = "default-ai-rename-provider";

const MODE_OPTIONS: Option<TitleNamingMode>[] = [
  { value: "off", get label() { return t("common.off"); } },
  { value: "native", get label() { return t("ext.aiRename.modeAgentOnly"); } },
  { value: "generate", get label() { return t("ext.aiRename.modeGenerate"); } },
];

const LANGUAGE_OPTIONS: Option<TitleLanguage>[] = [
  { value: "auto", get label() { return t("ext.aiRename.langAuto"); } },
  { value: "zh-CN", get label() { return t("ext.aiRename.langZhCn"); } },
  { value: "en", get label() { return t("ext.aiRename.langEn"); } },
];

const PROVIDER_KIND_OPTIONS: Option<AiProviderKind>[] = [
  { value: "openai", get label() { return t("ext.aiRename.openaiCompatible"); } },
  { value: "anthropic", label: "Anthropic" },
];

export interface ConnectionTestResult {
  ok: boolean;
  message: string;
}

export interface AiRenameSettingsPageProps {
  /** The built-in host owns the only enable switch. */
  managed?: boolean;
  canRegenerate?: () => boolean;
  configStore: AiRenameConfigStore;
  status: () => AiRenameRuntimeStatus;
  onRegenerateCurrent: () => Promise<ManualRenameResult>;
  onRestoreAutoCurrent: () => Promise<RestoreAutoResult>;
  currentTabLabel?: () => string | null;
  isCurrentTabLocked?: () => boolean;
  onTestConnection?: () => Promise<ConnectionTestResult>;
}

export function AiRenameSettingsPage(props: AiRenameSettingsPageProps) {
  const cfg = props.configStore.config;
  const enabled = () => cfg().enabled;

  // Draft values only track unsaved provider form edits (never clobbering user
  // typing on async config reload, following `src/settings/PluginsPage.tsx`).
  const draftKind = signal<AiProviderKind | null>(null);
  const draftBaseUrl = signal<string | null>(null);
  const draftModel = signal<string | null>(null);
  const draftApiKey = signal<string>("");
  const savingProvider = signal(false);
  const testingConnection = signal(false);
  const providerFeedback = signal<AiRenameActionFeedback | null>(null);

  const primaryProvider = (): AiProviderConfig | null =>
    resolveActiveProvider(cfg()) ?? cfg().providers[0] ?? null;

  const activeProviderId = () => primaryProvider()?.id ?? DEFAULT_UI_PROVIDER_ID;
  const savedKind = (): AiProviderKind => primaryProvider()?.kind ?? "openai";
  const savedBaseUrl = () => primaryProvider()?.baseURL ?? "";
  const savedModel = () => cfg().route?.model ?? primaryProvider()?.models[0]?.id ?? "";

  const kind = (): AiProviderKind => draftKind() ?? savedKind();
  const baseUrl = () => draftBaseUrl() ?? savedBaseUrl();
  const modelId = () => draftModel() ?? savedModel();
  const sameEndpoint = () => baseUrl().trim() === savedBaseUrl() && kind() === savedKind();
  const hasSavedKey = () => sameEndpoint() && Boolean(props.configStore.secretPresence()[activeProviderId()]);

  const providerDirty = () =>
    (draftKind() !== null && draftKind() !== savedKind()) ||
    (draftBaseUrl() !== null && draftBaseUrl()!.trim() !== savedBaseUrl()) ||
    (draftModel() !== null && draftModel()!.trim() !== savedModel()) ||
    draftApiKey().trim().length > 0;

  const statusInfo = () => describeRuntimeStatus(props.status());
  const canConsent = () => enabled() && !!props.configStore.activeProvider() && !providerDirty() && !savingProvider();

  const saveProvider = async () => {
    if (!enabled() || savingProvider()) return;
    const trimmedUrl = baseUrl().trim();
    const trimmedModel = modelId().trim();
    const trimmedKey = draftApiKey().trim();

    if (!trimmedUrl) {
      providerFeedback.set({ kind: "error", message: "Enter a provider base URL before saving." });
      return;
    }
    const validatedUrl = tryValidateBaseUrl(trimmedUrl);
    if (!validatedUrl.ok) {
      providerFeedback.set({ kind: "error", message: validatedUrl.message });
      return;
    }
    if (!trimmedModel) {
      providerFeedback.set({ kind: "error", message: "Enter a model ID before saving." });
      return;
    }

    savingProvider.set(true);
    providerFeedback.set(null);
    try {
      const existing = primaryProvider();
      const id = activeProviderId();
      const existingModels = existing?.models ?? [];
      const models = existingModels.some((m) => m.id === trimmedModel)
        ? existingModels
        : [{ id: trimmedModel }, ...existingModels];
      const defaultName = kind() === "anthropic" ? "Anthropic" : "OpenAI Compatible";
      const usesDefaultName =
        !existing?.name ||
        existing.name === "OpenAI Compatible" ||
        existing.name === "Anthropic";
      const provider: AiProviderConfig = {
        id,
        name: usesDefaultName ? defaultName : existing.name,
        kind: kind(),
        baseURL: validatedUrl.url,
        enabled: true,
        models,
      };
      const saved = props.configStore.upsertProvider(provider);
      if (!saved) {
        providerFeedback.set({ kind: "error", message: "Provider settings contain invalid characters or exceed limits." });
        return;
      }
      props.configStore.setRoute({ kind: "provider", providerId: saved.id, model: trimmedModel });
      if (trimmedKey) {
        await props.configStore.setProviderApiKey(saved.id, trimmedKey);
        draftApiKey.set("");
      }
      draftKind.set(null);
      draftBaseUrl.set(null);
      draftModel.set(null);
      await props.configStore.flush();
      providerFeedback.set({
        kind: "success",
        message: trimmedKey ? "Provider settings and API key saved." : "Provider settings saved.",
      });
    } catch (err) {
      providerFeedback.set({ kind: "error", message: String((err as Error)?.message ?? err) });
    } finally {
      savingProvider.set(false);
    }
  };

  const clearApiKey = async () => {
    if (!enabled() || savingProvider()) return;
    savingProvider.set(true);
    providerFeedback.set(null);
    try {
      await props.configStore.setProviderApiKey(activeProviderId(), "");
      draftApiKey.set("");
      providerFeedback.set({ kind: "info", message: "Saved API key cleared." });
    } catch (err) {
      providerFeedback.set({ kind: "error", message: String((err as Error)?.message ?? err) });
    } finally {
      savingProvider.set(false);
    }
  };

  const runConnectionTest = async () => {
    if (!props.onTestConnection || !enabled() || testingConnection()) return;
    testingConnection.set(true);
    providerFeedback.set(null);
    try {
      const res = await props.onTestConnection();
      providerFeedback.set({ kind: res.ok ? "success" : "error", message: res.message });
    } catch (err) {
      providerFeedback.set({ kind: "error", message: String((err as Error)?.message ?? err) });
    } finally {
      testingConnection.set(false);
    }
  };

  return (
    <View testID="page-ai-rename">
      <Section>
        <StatusCard
          testID="ai-rename-status-card"
          icon={statusInfo().icon}
          tone={statusInfo().tone}
          title={statusInfo().title}
          detail={statusInfo().detail}
          trailing={
            <View testID="ai-rename-status-badge">
              <Badge label={statusInfo().badgeLabel} tone={statusInfo().badgeTone} />
            </View>
          }
        />
      </Section>

      <Section title={t("ext.aiRename.namingSection")} subtitle={t("ext.aiRename.namingSubtitle")}>
        <Card>
          {!props.managed ? (
            <Row
              first
              label={t("ext.aiRename.enableLabel")}
              description={t("ext.aiRename.enableDesc")}
              control={
                <Switch
                  testID="ai-rename-enabled"
                  label={t("ext.aiRename.enableLabel")}
                  checked={enabled()}
                  onChange={(v) => props.configStore.setEnabled(v)}
                />
              }
            />
          ) : null}
          <Row
            first={props.managed}
            disabled={!enabled()}
            label={t("ext.aiRename.modeLabel")}
            description={t("ext.aiRename.modeDesc")}
            control={
              <Segmented<TitleNamingMode>
                testID="ai-rename-mode"
                label={t("ext.aiRename.modeLabel")}
                value={cfg().mode}
                options={MODE_OPTIONS}
                onChange={(v) => {
                  if (enabled()) props.configStore.setMode(v);
                }}
              />
            }
          />
          <Row
            disabled={!enabled() || cfg().mode !== "generate"}
            label={t("ext.aiRename.alwaysPreferAi")}
            description={t("ext.aiRename.alwaysPreferAiDesc")}
            control={
              <Switch
                testID="ai-rename-always-use-ai"
                label={t("ext.aiRename.alwaysPreferAi")}
                disabled={!enabled() || cfg().mode !== "generate"}
                checked={cfg().alwaysUseAI}
                onChange={(v) => props.configStore.setAlwaysUseAI(v)}
              />
            }
          />
        </Card>
      </Section>

      <Section title={t("ext.aiRename.styleSection")}>
        <Card>
          <Row
            first
            disabled={!enabled()}
            label={t("ext.aiRename.titleLanguage")}
            description={t("ext.aiRename.titleLanguageDesc")}
            control={
              <PopupSelect<TitleLanguage>
                testID="ai-rename-language"
                label={t("ext.aiRename.titleLanguage")}
                disabled={!enabled()}
                value={cfg().language}
                options={LANGUAGE_OPTIONS}
                onChange={(v) => props.configStore.setLanguage(v)}
              />
            }
          />
          <Row
            disabled={!enabled()}
            label={t("ext.aiRename.maxWidth")}
            description={t("ext.aiRename.maxWidthDesc")}
            control={
              <Stepper
                testID="ai-rename-max-width"
                label={t("ext.aiRename.maxWidth")}
                unit="cols"
                min={MIN_TITLE_MAX_WIDTH}
                max={MAX_TITLE_MAX_WIDTH}
                step={2}
                width={76}
                value={cfg().maxWidth}
                onChange={(v) => {
                  if (enabled()) props.configStore.setMaxWidth(v);
                }}
              />
            }
          />
          <View class={enabled() ? "" : "opacity-45"}>
            <View class="h-px bg-separator" />
            <View class="py-2.5 gap-1.5">
              <View class="gap-0.5">
                <Text class="text-[13px] text-foreground">{t("ext.aiRename.customPrompt")}</Text>
                <Text class="text-[11px] text-fg-muted">
                  {t("ext.aiRename.customPromptDesc")}
                </Text>
              </View>
              <TextArea
                testID="ai-rename-custom-prompt"
                label={t("ext.aiRename.customPrompt")}
                mono={false}
                height={68}
                placeholder="e.g. Prefer module names over verbs"
                value={cfg().customPrompt}
                onChange={(v) => {
                  if (enabled()) props.configStore.setCustomPrompt(v);
                }}
              />
            </View>
          </View>
        </Card>
      </Section>

      <Section
        title={t("ext.aiRename.providerSection")}
        footnote={platform.os === "macos"
          ? "Changing the endpoint resets consent. Terminal output, commands and drafts stay private."
          : "Disabling AI Rename or quitting clears the API key. Changing the endpoint resets consent. Terminal output, commands and drafts stay private."}
      >
        <Card>
          <Row
            first
            disabled={!canConsent() && !cfg().allowExternalRequests}
            label={t("ext.aiRename.allowExternal")}
            description={canConsent() || cfg().allowExternalRequests
              ? t("ext.aiRename.allowExternalDesc")
              : t("ext.aiRename.allowExternalSaveFirst")}
            control={
              <Switch
                testID="ai-rename-allow-external"
                label={t("ext.aiRename.allowExternal")}
                disabled={!enabled() || (!canConsent() && !cfg().allowExternalRequests)}
                checked={cfg().allowExternalRequests}
                onChange={(v) => props.configStore.setAllowExternalRequests(v)}
              />
            }
          />
          <Row
            disabled={!enabled()}
            label={t("ext.aiRename.providerApi")}
            control={
              <Segmented<AiProviderKind>
                testID="ai-rename-provider-kind"
                label={t("ext.aiRename.providerApi")}
                value={kind()}
                options={PROVIDER_KIND_OPTIONS}
                onChange={(v) => {
                  if (!enabled()) return;
                  if (v !== kind()) draftApiKey.set("");
                  draftKind.set(v);
                  providerFeedback.set(null);
                }}
              />
            }
          />
          <Row
            disabled={!enabled()}
            label={t("ext.aiRename.baseUrl")}
            description={t("ext.aiRename.baseUrlDesc")}
            control={
              <TextField
                testID="ai-rename-base-url"
                label={t("ext.aiRename.baseUrl")}
                width={260}
                mono
                value={baseUrl()}
                placeholder={kind() === "anthropic" ? "https://api.anthropic.com" : "https://api.openai.com/v1"}
                onChange={(v) => {
                  if (!enabled()) return;
                  if (v !== baseUrl()) draftApiKey.set("");
                  draftBaseUrl.set(v);
                  providerFeedback.set(null);
                }}
                onSubmit={() => void saveProvider()}
              />
            }
          />
          <Row
            disabled={!enabled()}
            label={t("ext.aiRename.model")}
            control={
              <TextField
                testID="ai-rename-model-id"
                label={t("ext.aiRename.model")}
                width={260}
                mono
                value={modelId()}
                placeholder={kind() === "anthropic" ? "claude-3-5-haiku-latest" : "gpt-4o-mini"}
                onChange={(v) => {
                  if (!enabled()) return;
                  draftModel.set(v);
                  providerFeedback.set(null);
                }}
                onSubmit={() => void saveProvider()}
              />
            }
          />
          <Row
            disabled={!enabled()}
            label={t("ext.aiRename.apiKey")}
            description={platform.os === "macos" ? t("ext.aiRename.apiKeyKeychain") : t("ext.aiRename.apiKeyMemory")}
            control={
              <TextField
                testID="ai-rename-api-key"
                label={t("ext.aiRename.apiKey")}
                width={260}
                masked
                value={draftApiKey()}
                placeholder={hasSavedKey() ? t("ext.aiRename.keySaved") : t("ext.aiRename.pasteApiKey")}
                onChange={(v) => {
                  if (!enabled()) return;
                  draftApiKey.set(v);
                  providerFeedback.set(null);
                }}
                onSubmit={() => void saveProvider()}
              />
            }
          />
          {providerFeedback() ? (
            <View>
              <View class="h-px bg-separator" />
              <View testID="ai-rename-provider-feedback" class="flex-row items-center gap-2 py-2.5">
                <Icon
                  name={
                    providerFeedback()!.kind === "success"
                      ? "doneCircle"
                      : providerFeedback()!.kind === "error"
                        ? "errorCircle"
                        : "info"
                  }
                  size={14}
                  tone={
                    providerFeedback()!.kind === "success"
                      ? "status-done"
                      : providerFeedback()!.kind === "error"
                        ? "status-error"
                        : "fg-secondary"
                  }
                />
                <Text
                  class={`flex-1 text-[12px] ${
                    providerFeedback()!.kind === "success"
                      ? "text-success"
                      : providerFeedback()!.kind === "error"
                        ? "text-status-error"
                        : "text-fg-secondary"
                  }`}
                >
                  {providerFeedback()!.message}
                </Text>
              </View>
            </View>
          ) : null}
        </Card>
        <View class="flex-row items-center justify-end gap-2 mt-1">
          {hasSavedKey() ? (
            <Button
              testID="ai-rename-clear-key"
              variant="destructive"
              label={t("ext.aiRename.clearKey")}
              disabled={!enabled() || savingProvider()}
              onPress={() => void clearApiKey()}
            />
          ) : null}
          {props.onTestConnection ? (
            <Button
              testID="ai-rename-test-connection"
              variant="secondary"
              label={testingConnection() ? t("ext.aiRename.testing") : t("ext.aiRename.testConnection")}
              disabled={!enabled() || savingProvider() || testingConnection() || providerDirty() || !props.configStore.externalAiReady()}
              onPress={() => void runConnectionTest()}
            />
          ) : null}
          <Button
            testID="ai-rename-save-provider"
            variant="primary"
            label={savingProvider() ? t("common.saving") : t("ext.aiRename.saveProvider")}
            disabled={!enabled() || savingProvider() || !providerDirty()}
            onPress={() => void saveProvider()}
          />
        </View>
      </Section>

      <AiRenameActions
        enabled={enabled}
        status={props.status}
        currentTabLabel={props.currentTabLabel}
        isCurrentTabLocked={props.isCurrentTabLocked}
        canRegenerate={props.canRegenerate}
        onRegenerateCurrent={props.onRegenerateCurrent}
        onRestoreAutoCurrent={props.onRestoreAutoCurrent}
      />
    </View>
  );
}
