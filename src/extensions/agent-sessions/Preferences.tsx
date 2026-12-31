// Settings ▸ Agents: Tern-inspired configuration for built-in & custom ACP
// agents, chat transcript appearance/folding, and MCP servers.

import { cleanup, Clipboard, computed, effect, signal, Text, untracked, View } from "nsh";
import { Menu, type MenuItem } from "nsh/desktop";
import {
  agentPermissionModes,
  setSetting,
  settings,
  type AgentChatStyle,
  type AgentDiffLayout,
  type CustomAgentDef,
  type McpServerDef,
  type McpTransportKind,
} from "../../state/settings";
import { t } from "../../state/i18n";
import { permissionLabels } from "./permissions";
import {
  Badge,
  Button,
  Card,
  IconButton,
  PickerButton,
  PopupSelect,
  ProgramGlyph,
  Row,
  Section,
  Segmented,
  Stepper,
  Switch,
  TextField,
} from "../../ui";
import {
  agentFor,
  agentProbeCache,
  agentResolvedPath,
  allAgents,
  BUILTIN_AGENTS,
  BUILTIN_AGENT_IDS,
  customAgentSpec,
  formatCustomCommand,
  probeAgents,
  validateCustomAgentId,
  validateMcpServer,
  type AgentSpec,
} from "./catalog";

/** Splits a shell-like argument string on whitespace while preserving `"..."` groups. */
export function splitArgs(typed: string): string[] {
  const args: string[] = [];
  let arg = "";
  let quoted = false;
  let started = false;
  for (let i = 0; i < typed.length; i++) {
    const c = typed[i];
    if (c === '"') {
      quoted = !quoted;
      started = true;
    } else if (/\s/.test(c) && !quoted) {
      if (started) {
        args.push(arg);
        arg = "";
        started = false;
      }
    } else {
      arg += c;
      started = true;
    }
  }
  if (started) args.push(arg);
  return args;
}

/** Joins arguments back into a string that `splitArgs` round-trips cleanly. */
export function joinArgs(args: readonly string[]): string {
  return args.map(a => (!a || /\s/.test(a) ? `"${a}"` : a)).join(" ");
}

function nextCustomAgentId(existing: readonly CustomAgentDef[]): string {
  const taken = new Set([...BUILTIN_AGENT_IDS, ...existing.map(a => a.id.trim().toLowerCase())]);
  for (let n = 1; n <= existing.length + 2; n++) {
    const candidate = `agent-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `agent-${Date.now()}`;
}

function nextMcpServerName(existing: readonly McpServerDef[]): string {
  const taken = new Set(existing.map(s => s.name.trim().toLowerCase()));
  for (let n = 1; n <= existing.length + 2; n++) {
    const candidate = `server-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `server-${Date.now()}`;
}

function transportLabel(t: McpTransportKind): string {
  return t === "http" ? "HTTP" : t === "sse" ? "SSE" : "Stdio";
}

function retransport(server: McpServerDef, next: McpTransportKind): McpServerDef {
  if (server.transport === next) return server;
  if (next === "stdio") {
    return {
      name: server.name,
      enabled: server.enabled,
      agents: server.agents,
      transport: "stdio",
      command: server.command ?? "",
      args: server.args ?? [],
      env: server.env ?? {},
    };
  }
  return {
    name: server.name,
    enabled: server.enabled,
    agents: server.agents,
    transport: next,
    url: server.url ?? "",
    headers: server.headers ?? {},
  };
}

function servedLabel(agentIds: readonly string[], catalog: readonly AgentSpec[]): string {
  if (!agentIds.length) return t("ext.agentSessions.prefs.allAgents");
  return agentIds
    .map(id => catalog.find(a => a.id === id)?.label ?? id)
    .join(", ");
}

function effectiveCustomAgents(): CustomAgentDef[] {
  const s = settings();
  if (s.agentCustomAgents.length > 0) return s.agentCustomAgents;
  const legacy = s.agentCustomCommand.trim();
  if (legacy) {
    return [{ id: "custom", name: "Custom", command: legacy, args: [], env: {} }];
  }
  return [];
}

function writeCustomAgents(next: CustomAgentDef[]) {
  setSetting("agentCustomAgents", next);
  const legacyEntry = next.find(a => a.id.trim().toLowerCase() === "custom");
  if (legacyEntry) {
    setSetting("agentCustomCommand", formatCustomCommand(legacyEntry));
  } else if (untracked(() => settings().agentCustomCommand)) {
    setSetting("agentCustomCommand", "");
  }
  const currentDefault = untracked(() => settings().agentDefault);
  if (!BUILTIN_AGENT_IDS.has(currentDefault) && !next.some(a => a.id.trim().toLowerCase() === currentDefault)) {
    setSetting("agentDefault", "codex");
  }
}

function CustomAgentRow(props: {
  index: number;
  agent: () => CustomAgentDef;
  allCustom: () => readonly CustomAgentDef[];
  onChange: (patch: Partial<CustomAgentDef>) => void;
  onRemove: () => void;
}) {
  const argsText = signal(joinArgs(props.agent().args));
  const idError = () => {
    const clean = props.agent().id.trim().toLowerCase();
    const baseErr = validateCustomAgentId(clean);
    if (baseErr) return baseErr;
    const dup = props.allCustom().some((other, j) => j !== props.index && other.id.trim().toLowerCase() === clean);
    return dup ? `Duplicate ID "${clean}".` : null;
  };
  const statusBadge = () => {
    if (!props.agent().command.trim()) return null;
    const path = agentResolvedPath(customAgentSpec(props.agent()));
    if (path === undefined) return null;
    return path ? <Badge label={t("ext.agentSessions.prefs.installed")} tone="success" /> : <Badge label={t("ext.agentSessions.prefs.notFound")} tone="neutral" />;
  };
  return (
    <View testID={`agent-custom-${props.index}`}>
      {props.index === 0 ? null : <View class="h-px bg-separator" />}
      <View class="py-2.5 gap-2">
        <View class="flex-row items-center gap-2">
          <View class="flex-1">
            <TextField
              testID={`agent-custom-name-${props.index}`}
              label={t("ext.agentSessions.prefs.agentName")}
              placeholder={t("ext.agentSessions.prefs.myAgent")}
              value={props.agent().name}
              onChange={v => props.onChange({ name: v })}
            />
          </View>
          <View class="w-[140px]">
            <TextField
              testID={`agent-custom-id-${props.index}`}
              label={t("ext.agentSessions.prefs.agentId")}
              placeholder="my-agent"
              mono
              value={props.agent().id}
              onChange={v => props.onChange({ id: v })}
            />
          </View>
          {statusBadge()}
          <IconButton
            testID={`agent-custom-remove-${props.index}`}
            icon="trash"
            label={t("ext.agentSessions.prefs.removeName", { name: props.agent().name.trim() || t("ext.agentSessions.prefs.customAgent") })}
            onPress={props.onRemove}
          />
        </View>
        <View class="flex-row items-center gap-2">
          <View class="flex-1">
            <TextField
              testID={`agent-custom-command-${props.index}`}
              label={t("ext.agentSessions.prefs.command")}
              placeholder="/path/to/agent"
              mono
              value={props.agent().command}
              onChange={v => props.onChange({ command: v })}
            />
          </View>
          <View class="flex-1">
            <TextField
              testID={`agent-custom-args-${props.index}`}
              label={t("ext.agentSessions.prefs.args")}
              placeholder="--acp"
              mono
              value={argsText()}
              onChange={v => {
                argsText.set(v);
                props.onChange({ args: splitArgs(v) });
              }}
            />
          </View>
        </View>
        {idError() ? (
          <Text testID={`agent-custom-error-${props.index}`} class="text-[11px] text-status-error">
            {idError()}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

function McpServerRow(props: {
  index: number;
  server: () => McpServerDef;
  catalog: () => readonly AgentSpec[];
  onChange: (next: McpServerDef) => void;
  onRemove: () => void;
}) {
  const argsText = signal(joinArgs(props.server().args ?? []));
  const validationError = () => (props.server().enabled ? validateMcpServer(props.server()) : null);

  const openAgentsMenu = () => {
    const s = props.server();
    const listed = s.agents;
    const cat = props.catalog();
    const unknown = listed
      .filter(id => !cat.some(a => a.id === id))
      .map(id => ({ id, label: id }));
    const choices = [...cat.map(a => ({ id: a.id, label: a.label })), ...unknown];
    const items: MenuItem[] = [
      {
        label: t("ext.agentSessions.prefs.allAgents"),
        checked: listed.length === 0,
        onSelect: () => props.onChange({ ...props.server(), agents: [] }),
      },
      { type: "separator" },
      ...choices.map(c => ({
        label: c.label,
        checked: listed.includes(c.id),
        onSelect: () => {
          const cur = props.server().agents;
          const next = cur.includes(c.id) ? cur.filter(x => x !== c.id) : [...cur, c.id];
          props.onChange({ ...props.server(), agents: next });
        },
      })),
    ];
    void Menu.popup(items);
  };

  return (
    <View testID={`agent-mcp-${props.index}`}>
      {props.index === 0 ? null : <View class="h-px bg-separator" />}
      <View class="py-2.5 gap-2">
        <View class="flex-row items-center gap-2">
          <View class="flex-1">
            <TextField
              testID={`agent-mcp-name-${props.index}`}
              label={t("ext.agentSessions.prefs.serverName")}
              placeholder="server-1"
              value={props.server().name}
              onChange={v => props.onChange({ ...props.server(), name: v })}
            />
          </View>
          <PopupSelect
            testID={`agent-mcp-transport-${props.index}`}
            label={t("ext.agentSessions.prefs.transport")}
            value={props.server().transport}
            options={[
              { value: "stdio" as McpTransportKind, label: transportLabel("stdio") },
              { value: "http" as McpTransportKind, label: transportLabel("http") },
              { value: "sse" as McpTransportKind, label: transportLabel("sse") },
            ]}
            onChange={t => {
              const next = retransport(props.server(), t);
              if (t === "stdio") argsText.set(joinArgs(next.args ?? []));
              props.onChange(next);
            }}
          />
          <Switch
            testID={`agent-mcp-enabled-${props.index}`}
            label={t("ext.agentSessions.prefs.enableName", { name: props.server().name.trim() || t("ext.agentSessions.prefs.mcpServer") })}
            checked={props.server().enabled}
            onChange={enabled => props.onChange({ ...props.server(), enabled })}
          />
          <IconButton
            testID={`agent-mcp-remove-${props.index}`}
            icon="trash"
            label={t("ext.agentSessions.prefs.removeName", { name: props.server().name.trim() || t("ext.agentSessions.prefs.mcpServer") })}
            onPress={props.onRemove}
          />
        </View>
        {props.server().transport === "stdio" ? (
          <View class="flex-row items-center gap-2">
            <View class="flex-1">
              <TextField
                testID={`agent-mcp-command-${props.index}`}
                label={t("ext.agentSessions.prefs.command")}
                placeholder="npx"
                mono
                value={props.server().command ?? ""}
                onChange={v => props.onChange({ ...props.server(), command: v })}
              />
            </View>
            <View class="flex-1">
              <TextField
                testID={`agent-mcp-args-${props.index}`}
                label={t("ext.agentSessions.prefs.args")}
                placeholder="-y @modelcontextprotocol/server-filesystem ."
                mono
                value={argsText()}
                onChange={v => {
                  argsText.set(v);
                  props.onChange({ ...props.server(), args: splitArgs(v) });
                }}
              />
            </View>
          </View>
        ) : (
          <TextField
            testID={`agent-mcp-url-${props.index}`}
            label="URL"
            placeholder="https://example.com/mcp"
            mono
            value={props.server().url ?? ""}
            onChange={v => props.onChange({ ...props.server(), url: v })}
          />
        )}
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-[11px] text-sidebar-label shrink-0">{t("ext.agentSessions.prefs.targetAgents")}</Text>
          <PickerButton
            testID={`agent-mcp-agents-${props.index}`}
            label={t("ext.agentSessions.prefs.targetAgents")}
            hint={t("ext.agentSessions.prefs.chooseTargets")}
            value={servedLabel(props.server().agents, props.catalog())}
            align="end"
            onPress={openAgentsMenu}
          />
        </View>
        {validationError() ? (
          <Text testID={`agent-mcp-error-${props.index}`} class="text-[11px] text-status-error">
            {validationError()}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

export function Preferences() {
  const s = settings;
  const copied = signal("");
  const probing = signal(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let uidSeq = 0;
  const customKeys = signal<number[]>([]);
  const mcpKeys = signal<number[]>([]);

  cleanup(() => {
    if (copyTimer) clearTimeout(copyTimer);
  });

  const catalog = computed(() => allAgents());
  const customList = computed(() => effectiveCustomAgents());
  const mcpList = computed(() => s().agentMcpServers);

  // Keep stable row keys aligned with list lengths without remounting edited rows.
  effect(() => {
    const len = customList().length;
    untracked(() => {
      const cur = customKeys();
      if (cur.length === len) return;
      if (cur.length < len) {
        const next = [...cur];
        while (next.length < len) next.push(++uidSeq);
        customKeys.set(next);
      } else {
        customKeys.set(cur.slice(0, len));
      }
    });
  });

  effect(() => {
    const len = mcpList().length;
    untracked(() => {
      const cur = mcpKeys();
      if (cur.length === len) return;
      if (cur.length < len) {
        const next = [...cur];
        while (next.length < len) next.push(++uidSeq);
        mcpKeys.set(next);
      } else {
        mcpKeys.set(cur.slice(0, len));
      }
    });
  });

  const runProbe = async () => {
    probing.set(true);
    try {
      await probeAgents(untracked(catalog));
    } finally {
      probing.set(false);
    }
  };

  // Probe availability on mount and when the command set changes.
  const commandSig = computed(() => catalog().map(a => a.binary).join("\n"));
  effect(() => {
    commandSig();
    const timer = setTimeout(() => void runProbe(), 150);
    cleanup(() => clearTimeout(timer));
  });

  const copyInstall = async (spec: AgentSpec) => {
    if (!spec.install) return;
    await Clipboard.writeText(spec.install);
    copied.set(spec.id);
    if (copyTimer) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => copied.set(""), 2400);
  };

  const defaultOptions = computed(() => {
    const cache = agentProbeCache();
    return catalog().map(a => {
      const path = agentResolvedPath(a, cache);
      const label = !a.command.trim() ? t("ext.agentSessions.prefs.unconfigured", { name: a.label })
        : path === null ? t("ext.agentSessions.prefs.unavailable", { name: a.label }) : a.label;
      return { value: a.id, label };
    });
  });

  const addCustomAgent = () => {
    const cur = customList();
    const id = nextCustomAgentId(cur);
    customKeys.update(keys => [...keys, ++uidSeq]);
    writeCustomAgents([...cur, { id, name: t("ext.agentSessions.prefs.myAgent"), command: "", args: [], env: {} }]);
  };

  const updateCustomAgent = (index: number, patch: Partial<CustomAgentDef>) => {
    const cur = customList();
    if (index < 0 || index >= cur.length) return;
    const isDefault = cur[index].id.trim().toLowerCase() === untracked(() => s().agentDefault);
    const next = cur.map((item, i) => (i === index ? { ...item, ...patch } : item));
    writeCustomAgents(next);
    if (patch.id && isDefault) {
      const nextId = patch.id.trim().toLowerCase();
      const unique = !next.some((a, i) => i !== index && a.id.trim().toLowerCase() === nextId);
      if (unique && !validateCustomAgentId(nextId)) setSetting("agentDefault", nextId);
    }
  };

  const removeCustomAgent = (index: number) => {
    const cur = customList();
    if (index < 0 || index >= cur.length) return;
    customKeys.update(keys => keys.filter((_, i) => i !== index));
    writeCustomAgents(cur.filter((_, i) => i !== index));
  };

  const addMcpServer = () => {
    const cur = mcpList();
    const name = nextMcpServerName(cur);
    mcpKeys.update(keys => [...keys, ++uidSeq]);
    setSetting("agentMcpServers", [
      ...cur,
      { name, enabled: true, agents: [], transport: "stdio", command: "", args: [], env: {} },
    ]);
  };

  const updateMcpServer = (index: number, nextItem: McpServerDef) => {
    const cur = mcpList();
    if (index < 0 || index >= cur.length) return;
    setSetting("agentMcpServers", cur.map((item, i) => (i === index ? nextItem : item)));
  };

  const removeMcpServer = (index: number) => {
    const cur = mcpList();
    if (index < 0 || index >= cur.length) return;
    mcpKeys.update(keys => keys.filter((_, i) => i !== index));
    setSetting("agentMcpServers", cur.filter((_, i) => i !== index));
  };

  const statusDescription = (spec: AgentSpec): string => {
    const path = agentResolvedPath(spec, agentProbeCache());
    if (typeof path === "string") return `${spec.command} · ${path}`;
    if (path === null) return spec.command;
    return probing() ? `${spec.command} · ${t("common.checking")}` : spec.command;
  };

  return (
    <View testID="page-agent-sessions">
      <Section
        title={t("ext.agentSessions.prefs.defaultSection")}
        footnote={t("ext.agentSessions.prefs.defaultFootnote")}
      >
        <Card>
          <Row
            first
            label={t("ext.agentSessions.prefs.defaultAgent")}
            description={t("ext.agentSessions.prefs.defaultAgentDesc")}
            control={
              <PopupSelect
                label={t("ext.agentSessions.prefs.defaultAgent")}
                testID="agent-default"
                maxLabelWidth={174}
                value={agentFor(s().agentDefault).id}
                options={defaultOptions()}
                onChange={v => setSetting("agentDefault", v)}
              />
            }
          />
          <Row
            label={t("ext.agentSessions.prefs.permission")}
            description={t(`ext.agentSessions.prefs.${s().agentPermissionMode}` as const)}
            control={
              <PopupSelect
                testID="agent-permission-mode"
                label={t("ext.agentSessions.prefs.permission")}
                value={s().agentPermissionMode}
                options={agentPermissionModes.map(value => ({ value, label: permissionLabels[value] }))}
                onChange={v => setSetting("agentPermissionMode", v)}
              />
            }
          />
        </Card>
      </Section>

      <Section title={t("ext.agentSessions.prefs.chatSection")}>
        <Card>
          <Row
            first
            label={t("ext.agentSessions.prefs.chatStyle")}
            description={t("ext.agentSessions.prefs.chatStyleDesc")}
            control={
              <Segmented
                testID="agent-chat-style"
                label={t("ext.agentSessions.prefs.chatStyle")}
                value={s().agentChatStyle}
                options={[
                  { value: "reader" as AgentChatStyle, label: t("ext.agentSessions.prefs.styleReader") },
                  { value: "spine" as AgentChatStyle, label: t("ext.agentSessions.prefs.styleSpine") },
                  { value: "console" as AgentChatStyle, label: t("ext.agentSessions.prefs.styleConsole") },
                ]}
                onChange={v => setSetting("agentChatStyle", v)}
              />
            }
          />
          <Row
            label={t("ext.agentSessions.prefs.foldWork")}
            description={t("ext.agentSessions.prefs.foldWorkDesc")}
            control={
              <Switch
                testID="agent-fold-work"
                label={t("ext.agentSessions.prefs.foldWork")}
                checked={s().agentFoldWork}
                onChange={on => setSetting("agentFoldWork", on)}
              />
            }
          />
          <Row
            label={t("ext.agentSessions.prefs.foldFinished")}
            disabled={!s().agentFoldWork}
            description={t("ext.agentSessions.prefs.foldFinishedDesc")}
            control={
              <Switch
                testID="agent-fold-finished"
                label={t("ext.agentSessions.prefs.foldFinished")}
                disabled={!s().agentFoldWork}
                checked={s().agentFoldFinished}
                onChange={on => setSetting("agentFoldFinished", on)}
              />
            }
          />
          <Row
            label={t("ext.agentSessions.prefs.foldThinking")}
            description={t("ext.agentSessions.prefs.foldThinkingDesc")}
            control={
              <Switch
                testID="agent-fold-thinking"
                label={t("ext.agentSessions.prefs.foldThinking")}
                checked={s().agentFoldThinking}
                onChange={on => setSetting("agentFoldThinking", on)}
              />
            }
          />
          <Row
            label={t("ext.agentSessions.prefs.thoughtLines")}
            disabled={!s().agentFoldThinking}
            description={t("ext.agentSessions.prefs.thoughtLinesDesc")}
            control={
              <Stepper
                testID="agent-thought-lines"
                disabled={!s().agentFoldThinking}
                label={t("ext.agentSessions.prefs.thoughtLines")}
                min={1}
                max={5}
                step={1}
                width={64}
                value={s().agentThoughtLines}
                onChange={v => setSetting("agentThoughtLines", Math.min(5, Math.max(1, Math.round(v))))}
              />
            }
          />
          <Row
            label={t("ext.agentSessions.prefs.contextBar")}
            description={t("ext.agentSessions.prefs.contextBarDesc")}
            control={
              <Switch
                testID="agent-context-bar"
                label={t("ext.agentSessions.prefs.contextBar")}
                checked={s().agentContextBar}
                onChange={on => setSetting("agentContextBar", on)}
              />
            }
          />
          <Row
            label={t("ext.agentSessions.prefs.diffLayout")}
            description={t("ext.agentSessions.prefs.diffLayoutDesc")}
            control={
              <Segmented
                testID="agent-diff-layout"
                label={t("ext.agentSessions.prefs.diffLayout")}
                value={s().agentDiffLayout}
                options={[
                  { value: "inline" as AgentDiffLayout, label: t("ext.agentSessions.prefs.diffInline") },
                  { value: "split" as AgentDiffLayout, label: t("ext.agentSessions.prefs.diffSplit") },
                ]}
                onChange={v => setSetting("agentDiffLayout", v)}
              />
            }
          />
        </Card>
      </Section>

      <Section
        title={t("ext.agentSessions.prefs.acpSection")}
        trailing={
          <Button
            testID="agent-probe-refresh"
            size="sm"
            icon="refresh"
            label={probing() ? t("common.checking") : t("common.refresh")}
            disabled={probing()}
            onPress={() => void runProbe()}
          />
        }
        footnote={t("ext.agentSessions.prefs.acpFootnote")}
      >
        <Card>
          {BUILTIN_AGENTS.map((spec, i) => {
            const path = () => agentResolvedPath(spec, agentProbeCache());
            const found = () => typeof path() === "string";
            return (
              <Row
                first={i === 0}
                testID={`agent-builtin-${spec.id}`}
                icon={<ProgramGlyph kind={spec.program} size={15} tone="fg-secondary" />}
                label={spec.label}
                description={statusDescription(spec)}
                control={
                  <View class="flex-row items-center gap-2">
                    {path() !== undefined ? (
                      <Badge label={found() ? t("ext.agentSessions.prefs.installed") : t("ext.agentSessions.prefs.notFound")} tone={found() ? "success" : "neutral"} />
                    ) : null}
                    <Button
                      variant="link"
                      size="sm"
                      testID={"agent-install-" + spec.id}
                      icon={copied() === spec.id ? "check" : "copy"}
                      label={copied() === spec.id ? t("common.copied") : t("ext.agentSessions.prefs.copyInstall")}
                      tooltip={spec.install}
                      onPress={() => void copyInstall(spec)}
                    />
                  </View>
                }
              />
            );
          })}
        </Card>
      </Section>

      <Section
        title={t("ext.agentSessions.prefs.customSection")}
        trailing={<Button testID="agent-custom-add" size="sm" icon="plus" label={t("common.add")} onPress={addCustomAgent} />}
        footnote={t("ext.agentSessions.prefs.customFootnote")}
      >
        <Card>
          {customList().length === 0 ? (
            <Row
              first
              testID="agent-custom-empty"
              label={t("ext.agentSessions.prefs.noCustomAgents")}
              description={t("ext.agentSessions.prefs.noCustomAgentsDesc")}
            />
          ) : (
            <Each of={customKeys()} key={k => k}>
              {(_k, idx) => (
                <CustomAgentRow
                  index={idx()}
                  agent={() => customList()[idx()] ?? { id: "", name: "", command: "", args: [], env: {} }}
                  allCustom={customList}
                  onChange={patch => updateCustomAgent(idx(), patch)}
                  onRemove={() => removeCustomAgent(idx())}
                />
              )}
            </Each>
          )}
        </Card>
      </Section>

      <Section
        title={t("ext.agentSessions.prefs.mcpSection")}
        trailing={<Button testID="agent-mcp-add" size="sm" icon="plus" label={t("common.add")} onPress={addMcpServer} />}
        footnote={t("ext.agentSessions.prefs.mcpFootnote")}
      >
        <Card>
          {mcpList().length === 0 ? (
            <Row
              first
              testID="agent-mcp-empty"
              label={t("ext.agentSessions.prefs.noMcpServers")}
              description={t("ext.agentSessions.prefs.noMcpServersDesc")}
            />
          ) : (
            <Each of={mcpKeys()} key={k => k}>
              {(_k, idx) => (
                <McpServerRow
                  index={idx()}
                  server={() =>
                    mcpList()[idx()] ?? {
                      name: "",
                      enabled: true,
                      agents: [],
                      transport: "stdio",
                      command: "",
                      args: [],
                      env: {},
                    }
                  }
                  catalog={catalog}
                  onChange={next => updateMcpServer(idx(), next)}
                  onRemove={() => removeMcpServer(idx())}
                />
              )}
            </Each>
          )}
        </Card>
      </Section>
    </View>
  );
}
