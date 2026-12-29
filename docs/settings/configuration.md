# OMG Settings

Stable OMG preferences are stored in:

```text
~/.config/oh-my-ghostty/settings.json
```

Development builds use an isolated file:

```text
~/.config/oh-my-ghostty-dev/settings.json
```

On first launch, OMG Dev copies the stable file as a starting point when the
Dev file does not exist. The files are independent after that copy, so local
builds and tests cannot rewrite the main terminal's preferences.

The file is a flat, sorted JSON object. Only values explicitly chosen by the user are written. It is safe to edit with a text editor, script, or configuration-management tool.

## Example

```json
{
  "agents.openQuickInputOnStart": true,
  "appearance.backgroundBlur": "enabled",
  "appearance.backgroundOpacity": 0.75,
  "appearance.darkTheme": "Catppuccin Mocha",
  "appearance.lightTheme": "Catppuccin Latte",
  "editor.backgroundMode": "followTerminal",
  "editor.fontFamily": "jetbrainsMono",
  "editor.fontSize": 13,
  "editor.keymapPreset": "idea",
  "editor.fileOpenDestination": "currentPane",
  "editor.directoryOpenDestination": "currentPane",
  "editor.syntaxTheme": "followTerminal",
  "editor.tabWidth": 4,
  "editor.wordWrap": false,
  "general.quitWithoutConfirmation": true,
  "keyboard.quickInput": "shift+command+e",
  "keyboard.quickInputHeight": 165,
  "notifications.taskComplete": false,
  "tabs.grouping": "project",
  "tabs.inboxGrouping": "date",
  "tabs.inboxOrdering": "recentlyUsed",
  "tabs.layout": "vertical",
  "tabs.ordering": "manual",
  "tabs.pathDisplay": "folderName",
  "tabs.sidebarView": "tabs",
  "tabs.sidebarWidth": 300
}
```

Reload the file with **Settings > Advanced > Reload** or Ghostty's **Reload Configuration** command. Changing `tabs.layout` in Settings switches the current window and sets the default for new windows. The same tabs, panes and terminal processes stay in place. A switch requested during a native fullscreen transition waits for the transition to finish.

## AI, Git and Remote Machines

**AI** owns general-purpose model providers (API services and Local CLI models),
Terminal Coding Agents (status extensions and CLI updates in a modal sheet), and
Agent History. Feature-specific model assignments live on their owning pages
(**Tabs & Sidebar** for conversation titles and **Git** for commit/PR messages);
**Notifications** manages delivery and system permission, **Remote Machines** manages registered SSH
hosts, and **Advanced** manages plugin packages alongside **OMG Doctor**.

### Model Services and Local CLI Models

**AI** separates API services and Local CLIs into distinct cards:

- **API services**: any number of named OpenAI-compatible or Anthropic
  endpoints, listed in the **Model Services** card with an **Add API Service**
  modal sheet (buffered until saved). Each has a name, protocol, base URL, API key and an enabled switch.
  **Fetch Models** calls the service's model list (`GET {base}/models` for
  OpenAI-compatible endpoints, with `/v1` added when the base URL has no path;
  `GET {base}/v1/models` for Anthropic) with the same authentication as a chat
  request and merges the result into the service's list. **Add a model ID**
  covers services that do not implement the list call. Each model can carry an
  optional context window and maximum output, in tokens; blank means the default.
  A response larger than 4 MB is refused and at most 500 models are kept.
- **Local CLI Models**: a dedicated card for `Codex`, `Claude Code`, `Pi`, and
  `OpenCode` in unified order, reached through each CLI's local helper command
  with its own login. Each row shows the CLI state from the last Agent check and
  the number of models last discovered, and opens a modal inspection sheet with
  **Refresh** (plus the OMG-managed Codex ACP helper package updater for Codex).
  Discovery starts a local process only when a CLI sheet or model picker is opened
  or refreshed, never when the AI page is merely shown.

Connections are saved as `ai.providers`. API keys are never written to
`settings.json`: they live in `<Application Support>/AI/credentials.json`
(`0700` directory, `0600` file), keyed by the connection id, and the settings
page only ever shows whether a key is stored. Removing a connection deletes its
key and every model choice that used it. Plain `http://` is accepted only for
loopback, private-range and link-local hosts; redirects are never followed.

### Automatic Tab Titles and Git Commit & PR Messages

Each AI-powered feature configures its model on its own Settings page:

- **Automatic Tab Titles** (**Settings > Tabs & Sidebar**): `agents.sessionTitle.mode`
  (`off`, `native`, or `generate`), `agents.sessionTitle.alwaysUseAI`, and one model from
  either an enabled API service or a logged-in local CLI (`Codex`, `Claude Code`, `Pi`,
  `OpenCode`), saved as `ai.routes.title` (`{kind, provider | agent, model}`; legacy
  `{provider, model}` entries remain compatible). Both **Tabs & Sidebar** and **Git** share
  the same unified model picker sheet and offer a **New API Service…** action. No model
  means no AI generation.
- **Git Commit & PR Messages** (**Settings > Git**): an ordered fallback list, saved as
  `ai.routes.commit`, alongside a **Custom Prompt** sheet (`git.commitAI.prompt`).
  An entry is a model of a local CLI (`kind: agent`) or of an API service (`kind: provider`).
  **Add Models…** opens the unified picker sheet (**API** + **Local CLI**) and adds checked
  models in selection order. Drag entries (or use their arrow buttons) to change priority.
  The first entry is the primary model and every entry below it is a fallback.

An API connection route sends the same prompt as the ACP route, with the
instructions as the system message and the Git context as the user message. It
uses the model's maximum output when set (4096 tokens otherwise), a 75 s request
and 90 s overall limit, and the same output checks as ACP. Nothing is cut to
fit: when a context window is set and the prompt is estimated (about 3 bytes per
token) to be larger, or the answer stops at the output limit, that route fails
with the reason and the next route is tried. Failure notices name the route and
a cause OMG wrote itself; the service's own error text and the key are never shown.

Older builds read `git.commitAI.routes` (`{id, agent, model}`). OMG keeps writing
the agent entries there, reads it only when `ai.routes.commit` is absent, and
prefers `ai.routes.commit` when both exist. The single endpoint of the first AI
build (`ai.endpoint.protocol`, `ai.endpoint.baseURL`, `ai.endpoint.model`) is
converted once into an API connection that becomes the tab-title model; its API
key moves to that connection and the old keys are removed from the file.

The **Edit commit prompt** button under **Git** opens a Save/Cancel editor (`git.commitAI.prompt`) for language, format
and style for all models and fallbacks. Leave it blank to follow recent commits.
For example: “Use Conventional Commits, an English subject under 72 characters,
and Chinese body bullets.” Success/model notices appear above the commit editor
and disappear after five seconds; error notices can be dismissed manually.

In Git's Changes tab, **Generate** fills the commit message without committing.
Only staged changes and recent commit subjects are sent. The CLI or the HTTP
request runs on this Mac even for an SSH repository. Local CLI does not mean
local inference: data may be sent to any configured model service during fallback. Existing drafts require replacement
confirmation, and a draft edited while generating is never overwritten. Cancel stops
further attempts. Patches exceeding 200 KB must be split rather than silently truncated.
Install local ACP adapters `pi-acp`, `@agentclientprotocol/claude-agent-acp` and
`@agentclientprotocol/codex-acp` as needed; OpenCode provides `opencode acp` itself.
In the unified model picker and the Codex sheet under **AI > Local CLI Models**,
checking/reloading inspects the stable Codex ACP npm version. If an update is
available, users can explicitly install it for OMG; the app installs it under its
Application Support directory, removes older OMG-managed versions after activation,
and does not modify a global npm install. Other adapters remain user-managed. There
is no one-shot CLI fallback. An SSH host/new pod does not need any Agent:
only Git reads run remotely, and model calls always start on the Mac, through its
ACP adapter or an API connection.
Prompt guidance lives inside the prompt editor. There is no dedicated
undo-generated-message control.

Session homes and records are under OMG's channel-specific Application Support
`CommitAI/Sessions`, with private directories and 30-day creation-based expiry.
Native auth/provider files are linked to reuse local login; global Agent history
is never swept. External plugins or explicit absolute paths in user config are
outside this cleanup boundary. Cleanup runs on use and while the service is active.
Live contexts are isolated by repository/SSH identity, agent, model and prompt;
reuse stops after five minutes idle, eight turns or 400 KB of input. Reuse can help
provider caching but does not guarantee token savings. Pi extensions/tools remain
disabled, so extension-only providers are not included.

## Git branch operations and browser links

Under **Settings > Git**, **Add Models…** opens the unified searchable API + Local CLI
model picker sheet, and **Custom commit prompt** opens the styled Save/Cancel prompt
editor. There is no inline model-ID TextEditor and no persistent three-paragraph
disclosure in the settings page.

Commit/file context menus expose **Open in Browser** when `remote.origin.url` is a
parseable GitHub/GitLab-compatible origin; otherwise the item is disabled. SSH and
SCP origins are normalized to HTTPS, credentials are removed, and deleted files use
the first parent commit. GitHub and GitLab URL layouts are selected by host family.

Branches add Merge and Rebase. Commit Cherry-pick opens the same target-branch
flow and supports a mainline parent for merge commits. Merge source → target creates
a merge commit; Rebase target onto source preserves existing messages; Cherry-pick
source → target lets the user edit the new commit message. Each dialog can generate
its operation message through the configured model routes from the exact operation diff.
Plans revalidate branch tips and the original branch, require a clean worktree, do
not stash/reset/force-push, and leave conflicts for terminal resolution. Target stays
checked out after success or failure.

**Merge into…** in the pull/push menu opens an in-app source/target and title/
description editor; the target branch is remembered per repository. The configured
model routes can generate the title/description. Creation uses local, already-authenticated `gh pr create` or
`glab mr create`; the target must exist on `origin`, and the source branch is pushed
(with tags via `--follow-tags`) when needed after the user's confirmation. It never
pushes the target and reports missing tools/login or a missing remote target. A remote
request may have been created if a timeout occurs, so retry guidance asks users to
check existing requests.

Commit context menus add **New Tag…**: an annotated-tag dialog whose Generate reads
the branch's merged tag history and suggests the next minor version through the
configured model routes (with a deterministic fallback). Duplicate/invalid names are rejected before writing. Tags are
included in pushes via `--follow-tags`. Operation failures use the same auto-dismissing
bubble style as success notices, and the Git dialogs/settings window follow OMG's theme.

## Appearance synchronization

Application and window appearance share one policy: an explicit light/dark/system
OMG override wins; without an override, the Ghostty-configured appearance applies.
Appearance writes are skipped when the appearance name is unchanged. Config-change
callbacks defer appearance application to the main queue and read the latest config,
not a previously captured theme. Duplicate effective light/dark notifications are
filtered before reporting to libghostty, including synchronous reentrant callbacks.
This prevents appearance changes and conditional-theme config reloads from feeding
back into each other and saturating the main thread when opening Settings.

## Ownership And Precedence

| Layer                | Owns                                                                                                              | Priority |
| -------------------- | ----------------------------------------------------------------------------------------------------------------- | -------- |
| Runtime/window state | Current tab Sidebar visibility/live width, Inspector visibility/width/active pane, collapsed groups, selected tab | Highest  |
| OMG settings         | Optional application and Appearance overrides listed below                                                        | Second   |
| Ghostty config       | Inherited baseline, including `macos-tab-layout`, theme, font, opacity, blur, and cursor                          | Third    |
| Built-in defaults    | Safe values for unset settings                                                                                    | Lowest   |

The fork settings model is the single writer for `settings.json`. Settings UI controls bind directly to that typed model. Runtime code observes the same model; it does not mirror these preferences into a second UserDefaults domain.

Window UI state is intentionally separate: `InspectorPresentationStore` owns last-used Inspector visibility, committed width, and active pane in the application UserDefaults domain. These values are not Ghostty configuration and are not portable user preferences.

## Settings

The sidebar stays visible while you search. Press **⌘F** and type a label in
English or Chinese, or a key such as `tabs.sidebarWidth`. Use **↑** or **↓**
to choose a result and **Return** to open it. **⌘[** returns to the same
results. **Esc** in search or **Clear Search** restores the previous page.
Use **Jump to…** on long pages to go directly to a section.

- **Application:** General (language, launch and closing), Appearance,
  Notifications and Shortcuts.
- **Terminal:** Tabs & Sidebar, Shell & Sessions, Quick Input, and Mouse &
  Clipboard. Use General for what opens on launch, and Shell & Sessions for
  what keeps running after quit or disconnection.
- **Tools & Connections:** Editor, AI, Git, Remote Machines, Mobile Devices and
  Advanced. Configuration files, plugins and diagnostics live in Advanced.

| Key                               | Type    | Default                       | Values / Range                                                                                         | GUI                                | Apply                        |
| --------------------------------- | ------- | ----------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------- | ---------------------------- |
| `tabs.layout`                     | enum    | Ghostty `macos-tab-layout`    | `horizontal`, `vertical`                                                                               | Settings > Tabs & Sidebar          | Current and new windows      |
| `tabs.sidebarWidth`               | number  | `240`                         | `176...480`                                                                                            | Settings > Tabs & Sidebar          | Windows using the default    |
| `tabs.grouping`                   | enum    | `none`                        | `none`, `project`, `date`                                                                              | Settings > Tabs & Sidebar          | Runtime                      |
| `tabs.ordering`                   | enum    | `manual`                      | `manual`, `created`, `recentlyUsed`                                                                    | Settings > Tabs & Sidebar          | Runtime                      |
| `tabs.sidebarView`                | enum    | `tabs`                        | `tabs`, `inbox`                                                                                        | Settings > Tabs & Sidebar          | Runtime                      |
| `tabs.inboxGrouping`              | enum    | `date`                        | `none`, `project`, `date`                                                                              | Settings > Tabs & Sidebar / …      | Runtime                      |
| `tabs.inboxOrdering`              | enum    | `recentlyUsed`                | `manual`, `created`, `recentlyUsed`                                                                    | Settings > Tabs & Sidebar / …      | Runtime                      |
| `tabs.inboxContinueMinutes`       | number  | `15`                          | `1`, `3`, `5`, `10`, `15`, `30`, `60`                                                                  | Settings > Tabs & Sidebar          | Runtime                      |
| `tabs.pathDisplay`                | enum    | `folderName`                  | `fullPath`, `folderName`                                                                               | Settings > Tabs & Sidebar          | Runtime                      |
| `tabs.showShortcutLabels`         | boolean | `true`                        | `true`, `false`                                                                                        | Settings > Tabs & Sidebar          | Runtime                      |
| `tabs.rememberSidebarWidth`       | boolean | `true`                        | `true`, `false`                                                                                        | Settings > Tabs & Sidebar          | Runtime                      |
| `tabs.sidebarVisible`             | boolean | `true`                        | `true`, `false`                                                                                        | Settings > Tabs & Sidebar          | Runtime and new windows      |
| `appearance.windowTheme`          | enum    | Ghostty config                | `system`, `light`, `dark`                                                                              | Settings > Appearance              | Live                         |
| `appearance.lightTheme`           | string  | Ghostty config                | Ghostty theme name                                                                                     | Settings > Appearance              | Live                         |
| `appearance.darkTheme`            | string  | Ghostty config                | Ghostty theme name                                                                                     | Settings > Appearance              | Live                         |
| `appearance.fontFamily`           | string  | Ghostty config                | Installed font family                                                                                  | Settings > Appearance              | Live                         |
| `appearance.fontSize`             | number  | Ghostty config                | `6...72`                                                                                               | Settings > Appearance              | Live                         |
| `appearance.backgroundOpacity`    | number  | Ghostty config                | `0.05...1`                                                                                             | Settings > Appearance              | Live                         |
| `appearance.unfocusedSplitOpacity` | number | `0.9` | `0.15...1`; 1 disables dimming | Settings > Appearance         | Live |
| `appearance.backgroundBlur`       | enum    | Ghostty config                | `disabled`, `enabled`, `macosGlassRegular`, `macosGlassClear`                                          | Settings > Appearance              | Live                         |
| `appearance.cursorStyle`          | enum    | Ghostty config                | `block`, `bar`, `underline`, `block_hollow`                                                            | Settings > Appearance              | Live                         |
| `appearance.tabRowDensity`        | enum    | `comfortable`                 | `compact`, `comfortable`                                                                               | Settings > Tabs & Sidebar          | Runtime                      |
| `appearance.tabIconSize`          | number  | `16`                          | `12...20`                                                                                              | Settings > Tabs & Sidebar          | Runtime                      |
| `editor.keymapPreset`             | enum    | `idea`                        | `idea`, `vscode`                                                                                       | Settings > Editor                  | Runtime                      |
| `editor.fileOpenDestination`      | enum    | `currentPane`                 | `currentPane`, `newTab`, `splitRight`, `splitDown`, `splitLeft`, `splitUp`                             | Settings > Editor                  | Runtime                      |
| `editor.directoryOpenDestination` | enum    | `currentPane`                 | `currentPane`, `newTab`, `splitRight`, `splitDown`, `splitLeft`, `splitUp`                             | Settings > Editor                  | Runtime                      |
| `editor.backgroundMode`           | enum    | `followTerminal`              | `followTerminal`, `system`                                                                             | Settings > Editor                  | Legacy preference only       |
| `editor.syntaxTheme`              | enum    | `followTerminal`              | `oneDark`, `oneLight`, `dracula`, `githubDark`, `nord`, `monokai`, `catppuccinMocha`, `followTerminal` | Settings > Editor                  | Runtime                      |
| `editor.fontFamily`               | enum    | `jetbrainsMono`               | `jetbrainsMono`, `sfMono`, `menlo`, `firaCode`, `system`                                               | Settings > Editor                  | Runtime                      |
| `editor.fontSize`                 | number  | `13`                          | `8...36`                                                                                               | Settings > Editor                  | Runtime                      |
| `editor.tabWidth`                 | number  | `4`                           | `1...12`                                                                                               | Settings > Editor                  | Runtime                      |
| `editor.wordWrap`                 | boolean | `false`                       | `true`, `false`                                                                                        | Settings > Editor                  | Runtime                      |
| `git.autoFetchInterval`           | integer | `5`                           | `0...1440` minutes, `0` disables                                                                       | Settings > Git                     | Runtime                      |
| `git.commitAI.prompt`             | string  | `""`                          | User-defined language, format and style                                                                | Settings > Git                     | Next generation              |
| `git.commitAI.routes`             | array   | `[]`                          | Legacy mirror of the agent entries of `ai.routes.commit`, as `{id, agent, model}`                      | Settings > Git (written by OMG)    | Read only without `ai.routes.commit` |
| `ai.providers`                    | array   | `[]`                          | `{id, name, kind, baseURL, enabled, models: [{id, contextWindow?, maxOutputTokens?}]}`; `kind` is `openai` or `anthropic` | Settings > AI > Model Services     | Next request                 |
| `ai.routes.commit`                | array   | `[]`                          | Ordered `{id, kind, agent \| provider, model}` entries; `kind` is `agent` or `provider`                | Settings > Git                     | Next generation              |
| `ai.routes.title`                 | object  | absent                        | `{kind, agent \| provider, model}` (or legacy `{provider, model}`) of a local CLI or enabled API service | Settings > Tabs & Sidebar          | Next conversation title      |
| `notifications.taskComplete`      | boolean | `true`                        | `true`, `false`                                                                                        | Settings > Notifications           | Runtime policy               |
| `notifications.attention`         | boolean | `true`                        | `true`, `false`                                                                                        | Settings > Notifications           | Runtime policy               |
| `notifications.sound`             | boolean | `false`                       | `true`, `false`                                                                                        | Settings > Notifications           | Runtime policy               |
| `notifications.soundTone`         | enum    | `default`                     | `default`, `Basso`, `Blow`, `Bottle`, `Frog`, `Funk`, `Glass`, `Hero`, `Morse`, `Ping`, `Pop`, `Purr`, `Sosumi`, `Submarine`, `Tink` | Settings > Notifications           | Runtime policy               |
| `notifications.dockBounce` | boolean | `false` | `true`, `false` | Settings > Notifications | Runtime |
| `notifications.agentStatusIcon` | boolean | `true` | `true`, `false` | Settings > Notifications | Runtime |
| `agents.historyBackgroundIndexing` | boolean | `false`                       | `true`, `false`                                                                                        | Settings > AI                      | Runtime index schedule       |
| `agents.historyLimit`             | number  | `10000`                       | `100...50000`                                                                                          | Settings > AI                      | Runtime Agent History reload |
| `agents.antigravityManualQuota`   | boolean | `true`                        | `true`, `false`                                                                                        | Settings > AI                      | Runtime quota refresh policy |
| `agents.statusHooks`              | boolean | `true`                        | `true`, `false`                                                                                        | Settings > AI                      | Runtime ingress policy       |
| `agents.openQuickInputOnStart`    | boolean | `false`                       | `true`, `false`                                                                                        | Settings > Quick Input             | Next Agent start             |
| `agents.openQuickInputOnComplete` | boolean | `false`                       | `true`, `false`                                                                                        | Settings > Quick Input             | Next Agent completion        |
| `agents.sessionTitle.mode`        | enum    | `generate`                    | `off`, `native`, `generate`                                                                            | Settings > Tabs & Sidebar          | Next conversation title      |
| `agents.sessionTitle.alwaysUseAI` | boolean | `false`                       | `true`, `false`                                                                                        | Settings > Tabs & Sidebar          | Next conversation title      |
| `keyboard.inspectorPanel1`        | string  | `option+1`                    | Modifier combination plus one key                                                                      | Settings > Shortcuts               | Runtime                      |
| `keyboard.inspectorPanel2`        | string  | `option+2`                    | Modifier combination plus one key                                                                      | Settings > Shortcuts               | Runtime                      |
| `keyboard.inspectorPanel3`        | string  | `option+3`                    | Modifier combination plus one key                                                                      | Settings > Shortcuts               | Runtime                      |
| `keyboard.inspectorPanel4`        | string  | `option+4`                    | Modifier combination plus one key                                                                      | Settings > Shortcuts               | Runtime                      |
| `keyboard.toggleSidebar`          | string  | `command+b`                   | Modifier combination plus one key                                                                      | Settings > Shortcuts               | Runtime                      |
| `keyboard.toggleInbox`            | string  | `shift+command+i`             | Modifier combination plus one key                                                                      | Settings > Shortcuts               | Runtime                      |
| `keyboard.toggleInspector`        | string  | `shift+command+b`             | Modifier combination plus one key                                                                      | Settings > Shortcuts               | Runtime                      |
| `keyboard.tabNumberModifiers`     | enum    | empty (Ghostty keybinds)      | `command`, `option`, `control`, `control+command`, `option+command`, `control+option`                  | Settings > Shortcuts               | Config reload                |
| `keyboard.quickInput`             | string  | `shift+command+e`             | Modifier combination plus one key                                                                      | Settings > Shortcuts               | Runtime                      |
| `keyboard.quickInputImportShortcut` | string | `auto` | `auto`, external-editor chord(s), or empty to disable | Settings > Quick Input (toggle); JSON (override) | New terminal |
| `keyboard.quickInputHeight`       | number  | `165`                         | `96...480`                                                                                             | Settings > Quick Input / drag card top edge | Runtime              |
| `keyboard.quickInputOpacity`      | number  | `0.7`                         | `0.05...1.0` (UI `5%...100%`)                                                                          | Settings > Quick Input             | Runtime              |
| `keyboard.quickInputHistoryScope` | enum | `tab` | `pane`, `tab`, `global` | Settings > Quick Input      | Runtime |
| `keyboard.quickInputHistoryShareByDirectory` | boolean | `true` | `true`, `false` | Settings > Quick Input      | Runtime |
| `keyboard.quickInputHistoryInsertionMode` | enum | `append` | `append`, `replace` | Settings > Quick Input      | Runtime |
| `keyboard.quickInputHistoryRetentionDays` | number | `7` | Integer days, `1...365` | Settings > Quick Input      | Runtime |
| `keyboard.quickInputHistoryKeepAfterQuit` | boolean | `true` | `true`, `false` | Settings > Quick Input      | Runtime |
| `keyboard.quickInputControlJNewline` | boolean | `false` | `true`, `false` | Settings > Quick Input      | Runtime |
| `terminal.focusedSplitBorder` | boolean | `true` | `true`, `false` | Settings > Appearance         | Runtime |
| `terminal.focusedSplitBorderWidth` | number | `3` | 1–6 points, UI step 0.5 | Settings > Appearance         | Runtime |
| `terminal.focusedSplitBorderPosition` | enum | `bottom` | `top`, `bottom`, `left`, `right` | Settings > Appearance         | Runtime |
| `terminal.resizeRendering` | enum | `onRelease` | `onRelease`, `duringDrag` | Settings > Appearance | Runtime |
| `sessions.startupMode`            | enum    | `restoreSessions`             | `newTerminal`, `restoreTabs`, `restoreSessions`                                                        | Settings > General                 | Next launch                  |
| `sessions.newTabInheritance`      | enum    | `directory`                   | `default`, `directory`, `ssh`, `agent`, `agentResume`                                                  | Settings > Shell & Sessions        | Next tab                     |
| `sessions.newSplitInheritance`    | enum    | `ssh`                         | `default`, `directory`, `ssh`, `agent`, `agentResume`                                                  | Settings > Shell & Sessions        | Next split                   |
| `sessions.localRuntimeEnabled` | boolean | `true` | `true`, `false` | Settings > Shell & Sessions | New local terminals |
| `sessions.quickTerminalRuntimeEnabled` | boolean | `false` | `true`, `false` | Settings > Shell & Sessions | New Quick Terminal |
| `sessions.keepLocalOnQuit` | boolean | `true` | `true`, `false` | Settings > Shell & Sessions | Next app quit |
| `sessions.keepSSHOnQuit` | boolean | `true` | `true`, `false` | Settings > Shell & Sessions | Next app quit |
| `sessions.runtimeDetachedHours` | number | `72` | `0...8760`; 0 removes this limit | Settings > Shell & Sessions | New sessions |
| `sessions.runtimeExpiration` | string | empty | ISO 8601 deadline or empty | Settings > Shell & Sessions | New sessions |
| `sessions.runtimeCloseOnAgentDone` | boolean | `false` | `true`, `false` | Settings > Shell & Sessions | New sessions |
| `sessions.runtimeDoneGraceSeconds` | number | `60` | `1...86400` | Settings > Shell & Sessions | New sessions |
| `sessions.closeUndoRetentionMinutes` | number | `3` | `0...1440`; 0 closes immediately | Settings > Shell & Sessions | Next eligible close |
| `general.language`                | enum    | `system`                      | `system`, `en`, `zh-Hans`                                                                              | Settings > General                 | Live (Settings UI)           |
| `general.quitWithoutConfirmation` | boolean | Release: `false`; Dev: `true` | `true`, `false`                                                                                        | Settings > General                 | Next app quit                |

The selected split marker defaults to a fully opaque, 3pt system accent line
at the bottom of the pane, with no end insets and 2pt corner radii. Its edge and
thickness are adjustable. Existing saved thickness values are preserved.
The focused pane is marked even when it is the only pane in a tab, including
when a split is zoomed. The Focused Pane Marker section follows Background & Opacity
on the Appearance page.
The marker and Ghostty's native unfocused split dimming work together.
Settings > Appearance > Background & Opacity exposes `background-opacity` as focused pane
background opacity (also used by the app shell), and `unfocused-split-opacity`
as the additional native split opacity, defaulting to 0.90. The latter is
relative dimming, not an independent pane background alpha: 1 disables dimming.
Both values pass through the generated Ghostty config overlay and its live
reload path; `unfocused-split-fill` and native cursor styles are unchanged.

Appearance controls resolve each value as `OMG override > Ghostty config > built-in default`. Unfocused split opacity has an OMG default of 0.90. Resetting Appearance removes OMG Appearance, focus marker, and resize-rendering choices, restoring their defaults and inherited values. The app writes a generated `appearance.ghostty` overlay beside `settings.json`; it never edits the user's Ghostty config. The overlay is loaded last and applied with Ghostty's existing live config update API, so current surfaces keep their PTY, shell, and scrollback.

Vertical tabs and the Right Inspector use the active terminal background color and background opacity. There is no independent Sidebar or Inspector theme. On the selected tab, either sidebar slides in or out over about 210 ms. Toggle again to reverse it without waiting. Switching tabs applies the current layout without replaying the slide. Workspaces in the same window share one sidebar width; only the incoming list moves, not the divider or the terminal. Windows without a manual width follow the default in Settings > Tabs & Sidebar, even when you detach a tab. Visibility and Inspector settings stay workspace-specific. With `tabs.rememberSidebarWidth` enabled, a committed drag is restored for that window and seeds new windows opened in that workspace. With it off, a drag lasts for the current window session only. A narrow window temporarily caps the sidebar at half the available width, subject to the 176 pt minimum. Quick Input has a shorter transition (about 150 ms). macOS Reduce Motion skips these transitions. Inspector native content stays lazily mounted after its first opening, but hidden content cannot receive clicks or appear in accessibility navigation. Transparency is painted only on background layers; window alpha, terminal glyphs, cursors, and icons remain opaque.

Settings > Editor owns the native code editor's local editing behavior. `editor.keymapPreset` defaults to `idea` and may be changed to `vscode`; the setting resolves to the native `EditorKeymap.Profile` consumed by the editor command router. `editor.syntaxTheme` defaults to `followTerminal`, inheriting the resolved OMG colors and background effects. Independent themes enable custom editor opacity and blur controls. **Background (Legacy)** keeps the `editor.backgroundMode` preference for older versions. `editor.fontSize`, `editor.tabWidth`, and `editor.wordWrap` are runtime settings consumed by the native editor view.

`tabs.sidebarView` selects what Vertical Tabs lists: the native tab order (`tabs`)
or the inbox (`inbox`), which groups the same open tabs into Continue, Today,
Yesterday and Earlier without reordering the native `NSWindowTabGroup`.
The inbox has its own `tabs.inboxGrouping` (`none`, `project`, `date`; default
`date`) and `tabs.inboxOrdering` (`manual`, `created`, `recentlyUsed`; default
`recentlyUsed`), with the same choices as `tabs.grouping` and `tabs.ordering`,
which keep their meaning in the Tabs view. Continue is shown above the date
sections only with date grouping, and `manual` means the native tab order: the
inbox is display-only. An unknown stored value, such as `recent` from the first
inbox build, falls back to the default. Both **Settings > Tabs & Sidebar > Inbox View**
and the Vertical Tabs sidebar `"…"` menu expose these options.

Agent tabs can show a conversation title instead of the working directory. The
title belongs to the conversation, not to the tab, and a manual rename always
wins. `agents.sessionTitle.mode` chooses `off` (no conversation titles),
`native` (only the title the Agent CLI records) or `generate` (ask the title
model when the CLI reports none). Setting `agents.sessionTitle.alwaysUseAI` to
`true` while `agents.sessionTitle.mode` is `generate` always asks the configured
AI model to shorten conversation titles instead of keeping long native Agent
titles (manual renames still win). `generate` behaves like `native` until
`ai.routes.title` names a model of an enabled API connection or logged-in local CLI,
so the default sends nothing anywhere. OMG sends the first prompt of the conversation,
with likely secrets removed and capped at 1500 bytes, and never project files or
terminal output. HTTP requests ask for the model's maximum output when one is set and
for 1024 tokens otherwise; local CLI routes reuse a warm pooled ACP session (`GitACPService`).
At most two title requests run in flight at once, with a bounded queue (`maxQueueDepth = 64`,
prioritizing explicit manual/batch renames ahead of automatic background requests); after
three consecutive failures OMG pauses for five minutes, and a 401 or 403 pauses until
the title model or its connection changes.
ATS allows local networking, and an empty key sends no authentication header. For
OpenAI-style endpoints the request uses `max_tokens` and retries once with
`max_completion_tokens` when the endpoint asks for it; Anthropic requests use
`/v1/messages` with `anthropic-version: 2023-06-01`.

`tabs.pathDisplay` applies to the path portion of every Vertical Tab label. Local and SSH panes use the same policy: `fullPath` preserves the current full-path presentation, while `folderName` displays only the final folder component. SSH keeps its alias prefix, for example `cloud /home/user/code` becomes `cloud code`.

Settings > Quick Input combines composer, draft and sent-history preferences. Existing `keyboard.*` and `agents.*` configuration keys are unchanged for compatibility. Settings > Shortcuts > Open Composer records `keyboard.quickInput`; the default is `⌘⇧E`. While the composer is open, it participates in the default `⌥⌘` directional focus navigation: `⌥⌘↓` moves from the lowest terminal split into the composer, `⌥⌘↑` returns to the terminal, and left/right can move from the composer to an adjacent split. `agents.openQuickInputOnStart` optionally expands the composer when a focused Pane first enters an Agent activity context, while `agents.openQuickInputOnComplete` optionally expands it on a new normalized `done` transition. Both default to `false`, apply only to the focused Pane, and never steal terminal keyboard focus. When the pane can fit at least `96pt` of composer and `160pt` of terminal, Quick Input docks below the terminal. The terminal grid does not reflow on each animation frame. In shorter panes the composer floats over the terminal instead. Drag the `8pt` region along its top edge to resize it; `keyboard.quickInputHeight` remembers the last committed height (`96...480pt`, default `165pt`), and `keyboard.quickInputOpacity` controls the frosted-glass translucency of Quick Input and its floating capsules (`0.05...1.0`, default `0.7`). For a normal draft, `⌘↩` sends the text plus a real Enter key event, `⌥⌘↩` appends it to the current Pane's in-memory FIFO queue, and Escape closes the composer while preserving the draft. While editing a queued item, `⌘↩` saves it in place without sending, `⌥⌘↩` saves and moves it to the queue end, and Escape keeps the original message. The composer is backed by a native AppKit `NSTextView`, so `⌘A/C/V/X/Z/⇧⌘Z`, selection, undo, and IME marked text use standard macOS behavior. Option+left/right is explicitly mapped to word movement, Option+up/down to paragraph movement, and adding Shift extends the selection. Escape first cancels active Pinyin/IME composition; otherwise the editor consumes it to close the composer without exiting macOS fullscreen. Image-only Command-V reuses OMG's private PNG temporary-file adapter and inserts the generated path, while text/file pasteboards keep native behavior. One queued message is written only when that Pane reports a new normalized `done` Agent transition; `needsAttention` and `idle` do not drain the queue. Queued drafts float without changing terminal grid height: each Pane with queued items shows a compact `28pt` frosted-glass capsule in its own bottom-trailing corner (`14pt` above the bottom edge, `16pt` from the trailing edge) showing the queue count and first preview without obscuring the bottom-left prompt (hidden on the Pane currently targeted by an open composer, where Quick Input's footer Queue switch shows the count + chevron with matching button spacing and hover feedback). Both the per-Pane capsule and the composer footer Queue switch act as toggles: clicking opens an in-window staggered spring fan-out stack of independent `34pt` frosted-glass capsules (`#1…#N` rising directly above the Pane toggle pill or `6pt` above Quick Input's footer Queue switch at `y = 38pt` in card coordinates with dense `.withinWindow` blur so draft text underneath never bleeds through, showing up to 5 visible capsules before scrolling); all `#1…#N` capsules in a stack share one unified width, and expanding the per-Pane toggle pill widens that bottom pill smoothly to match the upper stack width. Each queue capsule includes preview text, full-text tooltip, and hover-boxed `26×26pt` (`22×22pt` hover fill) `Send now`, `Edit`, and destructive-red `Remove` icon buttons plus a native pointing-hand cursor; empty space beside or outside the capsule column passes clicks, scrolls, and hovers straight through to the underlying composer or terminal, while the `7pt` inter-capsule gaps within an expanded stack bridge hit-testing, occlusion, cursor rects, and scroll wheel events so scrolling (`ScrollView` with non-elastic bounds, view-aligned snap stops, and smooth edge scale/fade transitions when `> 5` items) never leaks into the underlying terminal or flickers hover highlights. Clicking the toggle again (or clicking outside the active capsules in the editor/terminal, typing into the draft, dismissing Quick Input, switching panes, opening History, or emptying the queue) collapses the capsules smoothly back into the switch. Queue changes animate independently of the composer and never reserve terminal space. Editor text and Placeholder prefer the active Terminal's Regular font family and point size, with 1pt additional line spacing; an unavailable family falls back to the regular system monospaced font. The CJK fallback is explicitly Regular, and input/caret color follows the terminal's configured foreground rather than bright system-label white. Inside the floating card footer, secondary tools (Import Draft, Pin, History, Queue switch, and status/lock notices) sit on the leading side with uniform `QuickInputFooterButtonStyle` spacing, while compact pill-styled action buttons (`⎋ Cancel`, `⌥⌘↩ Queue`, `⌘↩ Send`) sit on the trailing side; Pin and History remain icon-only with help/accessibility labels. Both the floating composer card (with an even-odd outer cutout drop shadow so 0% shadow darkens behind the card interior, subtle editor/footer divider, and `1pt` specular rim) and each floating queue capsule (using the same single-layer even-odd outer cutout drop shadow with outset clearance inside scrollable stacks) use an in-window `NSVisualEffectView` (`blendingMode = .withinWindow`) tinted translucently with the active Terminal theme color (without a `CALayer.mask` clip around the backdrop blur view) so underlying terminal glyphs stay softly diffused through the card without bleeding harshly through text, while side/bottom margins and unoccluded areas pass clicks, hovers, and scrolls natively to the underlying terminal surface. Placeholder placement is derived from the real AppKit caret geometry rather than `textContainerOrigin` alone. In a real window the editor converts `firstRect(forCharacterRange:)` from screen to local coordinates and draws after `caretRect.maxX + 1 device pixel`; the no-window fallback uses `textContainerOrigin + lineFragmentPadding`. The caret itself is never repositioned. Marked text hides the placeholder immediately, the cursor is clamped to the font size, and the Queue total uses only a static tray icon plus its numeric count. Queue contents move with an in-process Pane move but are cleared when the Pane closes or OMG exits. Every write revalidates the Surface identity, the 1 MiB limit, and Secure Input before writing to the PTY.

`keyboard.quickInputImportShortcut` defaults to `auto`: clicking the Quick Input toolbar's Import Agent Draft button copies the current agent's unsent plain-text input without shortcut setup. Pi, Codex, Claude Code and Antigravity (`agy`) use `control+g`; OpenCode uses `control+x,e`. Other agent activity contexts use the generic `control+g` default. Opening Quick Input never sends editor keys automatically; ordinary shell prompts do not send editor keys in `auto` mode and report a status message when import is requested. Settings exposes an enabled-by-default toggle. For custom keybindings, JSON can override the value (for example `control+x,control+e`); an explicit override also permits invoking a custom agent that OMG does not yet recognize. Empty disables import. New terminal processes receive the editor bridge automatically; existing processes must be restarted in a new terminal. This is an editor-file bridge, independent of the built-in agent catalog: custom agents work when they honor `VISUAL`/`EDITOR` and pass a UTF-8 file to that editor. Up to four comma-separated chords using Control/Option/Shift plus a letter or digit are supported; subsequent chords may be an unmodified letter, for leader sequences such as `control+x,e`. The Host installs a private helper and injects its path as `VISUAL` and `EDITOR` for new surfaces. Persistent local sessions use a stable, channel-scoped helper directory so surviving shells can import after an app restart; ordinary PTYs retain process-scoped ownership. The helper delegates ordinary editor invocations to the previous configured editor (or `nano`); only a short-lived explicit import or send request handles the file. Files are capped at 1 MiB and routed by Surface UUID and request UUID. Imported text appends to an existing Quick Input draft, except when it is empty, identical to the draft, or an exact prefix or suffix of the draft; those snapshots leave text and focus unchanged. Opening history, automatic presentation and closing the composer do not request imports. The composer opens immediately; draft import runs in the background and a timeout only sets a status message. Closing the composer cancels the pending import, and arriving text never reopens it or steals focus. Import leaves the agent's original input present. If the imported CLI draft was nonempty, the next send uses the external-editor bridge to replace the CLI's entire input with the complete Quick Input message and acknowledges its exact contents before Enter. An empty imported draft and later sends after a successful submission use direct terminal input instead. Editing the imported prefix and sending queued messages both use this full replacement; no prefix is removed. An unsuccessful replacement leaves the draft/queue available for retry and does not mark it sent. New edits made while sending are retained. Remote helpers must support the internal `draft-replace` action; older helpers fail before editor invocation instead of sending a partial message. Sending waits for an in-flight import to finish. Explicitly opening Quick Input captures the pane before any screen transition, for both local and SSH sessions. A temporary image above the renderer covers editor screen transitions without stretching the captured glyphs or intercepting input. PTY processing continues; removal follows import completion/failure/cancellation with a short redraw grace interval, or a six-second fallback deadline. Attachments and structured mentions are not transferred. Agents that override the editor themselves, existing processes, and SSH agents are not configured by this local bridge. New OMG SSH sessions provision the unified remote OMG command and configure a session-specific editor entry point after shell startup. For those sessions, the Host arms a short-lived draft request over the exact captured SSH connection, checks the session identity and TTY, and only then sends the external-editor shortcut. UTF-8 drafts return through the same SSH transport with the local 1 MiB limit. Remote Python 3 is required. Local and SSH imports use one shared shortcut and eligibility policy; SSH startup identity wrappers cover every built-in Agent command without replacing user functions/aliases, so newly launched Agents do not need to wait for a Hook before import. The Host also checks the remote TTY's foreground process group with the local Agent detector, covering Agents launched through user aliases/functions without a startup Hook. This is a generic external-editor bridge, not a Pi-specific integration: the CLI must support external editing through `VISUAL`/`EDITOR`, and a default shortcut does not guarantee every CLI supports it. Reconnect and restart or resume existing agents to inherit the editor entry point. Plain SSH and unprepared sessions open the composer without sending editor keys. The remote command delegates ordinary editor calls to the user's previous editor, removes session files on normal shell exit, and expires abandoned session directories after seven days on subsequent session startup. Repeated imports append repeated text. Disabling the setting stops new requests immediately; new terminals restore normal editor environment handling.

Pin (left of History) keeps the floating Quick Input card open and focused after successful Send, Queue or queued-edit Save without ever changing terminal grid height. It does not prevent explicit Cancel/Escape or the composer-toggle shortcut from closing the card, and does not prevent a removed target Pane from losing its local target. Composer visibility and Pin are process-wide OMG state, synchronized across existing and newly created tabs/windows, and are not saved across app restarts. Explicit close (or unpinned automatic close) applies globally; closing/removing a Pane does not change other tabs' visibility. Drafts, queues, history ownership and current targets remain independent, and a new/focused Pane binds the globally visible composer to its own target. A failed send/queue still leaves the draft intact.

Settings > Quick Input > Sent History controls history. Clicking the footer History button or pressing `⌘⇧H` opens an in-window staggered spring fan-out stack of independent frosted-glass capsules directly above the History switch (`6pt` above the footer button at `y = 38pt` with dense `.withinWindow` blur), rather than a separate popover window: a `32pt` base control capsule (search magnifier toggle, always-mounted native search input, clear button when non-empty, and clickable `Pane`/`Tab`/`All Windows` scope pill with match count) sits immediately above the button, with newest-first `34pt` entry capsules (`entries[0]` at the bottom nearest the control capsule, up to 5 visible before scrolling) stacked upward above it; the base control capsule and every entry, empty, or error capsule in the stack share one unified stack width and use single-layer even-odd outer cutout drop shadows with horizontal outset clearance, while the `7pt` inter-capsule gaps bridge hit-testing, cursor rects, and scroll wheel events and longer lists (`> 5` entries) use non-elastic view-aligned capsule scrolling with smooth edge scale/fade transitions so scrolling stays trapped inside the History column without dark bands, half-clipped stops, hover chatter, or background terminal scrolling. `⌘⇧H` opens the composer if necessary and restores the last selected visible/matching record, falling back to the most recent only if the selection is unavailable; pressing it again closes only History and preserves search text/mode. `↑` moves the highlighted selection visually upward to older capsules and `↓` moves downward to newer capsules (scrolling into view when >5). Mouse hover and keyboard navigation share the same accent rim and selection cursor; hovering a capsule moves that cursor, so the next arrow/Enter operates on the hovered item. Hover does not auto-scroll under the pointer; reopening scrolls to the remembered selection. Enter applies the selected full message without sending or changing the queue. Search starts collapsed visually while keeping the native input client active: clicking the search capsule or typing directly in list mode enters search seamlessly, retaining the first character and IME composition. In search mode, Escape first cancels IME composition if active, otherwise exits search without discarding the query; a further Escape closes History. Exiting search shows the unfiltered list. Typing in the composer draft or clicking outside the active capsules collapses History while retaining the query for reopening. `keyboard.quickInputHistoryInsertionMode` defaults to `append` (newline-separated from a nonempty draft); `replace` replaces the current draft. This applies to capsule clicks/Enter, not arrow browsing.

In the composer, unmodified `↑`/`↓` browse sent history in the configured visibility scope. Away from the first/last **visual** line (including wrapped lines and trailing empty lines), arrows retain native caret movement. At a boundary, the first extra press is consumed and a second distinct press in the same direction starts navigation. Key repeat cannot satisfy this initial confirmation. Once browsing, arrows—including repeats—switch records directly without repeating confirmation or requiring traversal of each historical message's lines. The latest unsent draft and UTF-16 selection are restored by going newer past the most recent record. Sent records are immutable: editing a recalled message promotes it to the latest draft and re-arms confirmation; moving the caret also re-arms confirmation without losing the saved latest draft. Browse-only content does not overwrite the latest Pane draft during dismissal or Pane transfer. If expiry, clearing, or a scope change removes a record from the browsing snapshot, navigation returns to the saved latest draft instead of recalling an unavailable record. IME marked text, modified arrows, text selections and queued-item editing keep native behavior. History includes messages as soon as they enter a queue, with Queued, Sent or Cancelled labels. Queue edits update the same record, successful manual/automatic sends mark it Sent without duplication, and cancelling a queue entry keeps its text in history. Old archives load existing messages as Sent. After relaunch, waiting records become Cancelled because pane queues are in memory only. A Sent label means submission to the terminal, not that the Agent accepted or executed the message. The capsule stack shows the `32pt` control capsule plus up to 5 visible `34pt` entry capsules (`237pt` total height when capped); longer histories scroll internally.

`keyboard.quickInputHistoryScope` selects `pane`, `tab` (default, all split panes of the current tab), or `global` (all tabs/windows). Existing explicit scope preferences are retained; the new default applies only when no valid preference is stored. Scope is a visibility filter, not a separate storage partition. `keyboard.quickInputHistoryShareByDirectory` defaults to `true` and works orthogonally with `pane` and `tab` (disabled when scope is `global`): sessions in the same normalized directory (isolated per SSH host vs. local) share sent history, while each pane/tab continues to see its own prior history after changing directories. Duplicate identical texts across panes/sessions are collapsed to the newest entry in the visible list. The History control capsule also provides a one-click folder toggle pill for directory sharing next to the scope pill, and entry tooltips include the recorded directory/host when available. History follows the Surface UUID on Pane moves and joins the destination tab; restored Surface/tab-session UUIDs recover ownership after relaunch. Newly created panes/tabs do not inherit closed identities; retained records from closed panes remain discoverable with the global or same-directory filter until expiry. `keyboard.quickInputHistoryRetentionDays` defaults to 7 and expires records after that many elapsed 24-hour periods, in memory and on disk. Expired records are excluded from results immediately and cleaned at launch, on writes/settings changes, on opening History, every minute while running, and on normal quit. When OMG is not running, disk cleanup waits until the next launch.

`keyboard.quickInputHistoryKeepAfterQuit` defaults to `true`. History is stored locally as unencrypted JSON under the channel-specific Application Support directory's `quick-input-history/history.json` (directory mode 0700, file mode 0600). It may contain secrets or private prompts. Turning retention off deletes the saved copy and keeps only current-process history; re-enabling saves unexpired in-memory records. Clear All Quick Input History removes every scope and the saved copy after confirmation without affecting drafts/queues. Records are bounded to 50 per Pane, 1,000 overall and 8 MiB of prompt text; individual messages are limited to 1 MiB. Consecutive identical sends within a Pane refresh the timestamp instead of adding a duplicate. The history stores pasted-image paths, not image files, so a recalled path may no longer exist. Storage errors are shown in History/Settings without preventing terminal sends.

Settings > AI > Coding Agents on This Mac > Manage… installs the versioned, removable JSON/plugin/TOML/script/YAML integration declared by each bundled Agent manifest. Hermes uses a marker-delimited YAML block in `~/.hermes/config.yaml` and a helper that records bounded per-session state files. OMG matches a live foreground client to its per-TTY session breadcrumb before displaying status or saving restoration identity; synthetic hook-test sessions are ignored. SSH Hermes discovery requires remote TTY metadata from a fresh `omg +ssh` bootstrap. Detector-only Crush uses an explicit Host-owned Install/Update/Remove marker instead of pretending a vendor hook exists; its process/screen fallback is disabled when the marker is removed, and detector markers are reconciled per Agent each launch so a detector bundled after an upgrade is still adopted while an explicit Remove stays removed. Automatic Hook maintenance also integrates Agent CLIs it discovers but has not integrated yet, so installing an Agent CLI is enough for OMG to recognize it. `agents.statusHooks` controls both normalized event ingress and the bounded local foreground-PID fallback used when an agent does not emit `SessionStart`. Vertical Tabs use the focused pane's bundled Agent glyph/title/ring and keep other panes' attention/error/done as trailing alerts; idle has no ring. Normal `done` and unexpected-interruption `error` remain visible even on the currently focused pane; Tab selection/focus does not clear them, and only mouse click or keyboard input in the owning focused terminal acknowledges the terminal state. Horizontal Tabs keep Ghostty's native presentation. **Export SSH Installer…** writes an auditable Python 3 script that the user can explicitly transfer and run in a remote account. Remote hooks work through SSH because they write the bounded event to that remote TTY; OMG does not log in or alter remote accounts automatically.

Settings > Shell & Sessions > New tabs and splits controls `sessions.newTabInheritance` and `sessions.newSplitInheritance` separately. `default` opens a local shell in Ghostty's default directory. `directory` opens a local shell in the focused pane's directory; for an SSH pane this is its local pre-SSH directory. `ssh` reconnects the focused pane's SSH session on the same host and remote directory (local panes behave like `directory`). `agent` additionally starts the focused pane's Agent as a new conversation; `agentResume` resumes the same conversation ID and falls back to a new conversation when no ID is known or the Agent has no resume arguments. Agent options keep the SSH connection for remote Agents; when the pane runs no Agent, or its SSH connection cannot be replayed, they fall back to `ssh`. Resuming one conversation in two live processes makes both append to one transcript without seeing each other's turns, so a later resume may show one branch or a mixed history. Defaults keep the previous behavior: tabs inherit the directory and splits inherit SSH. Ghostty's `tab-inherit-working-directory` / `split-inherit-working-directory` still apply; when they are off, the new pane starts from the default directory.

Settings > General > When OMG Opens controls `sessions.startupMode`. `newTerminal` disables old-window restoration and opens a fresh local Shell. `restoreTabs` restores window/tab/split layout and each pane's local working directory, but opens a fresh local Shell without saved output, command anchors, Agent resume or SSH reconnect. `restoreSessions` keeps the existing best-effort behavior: saved Shell scrollback/validated anchors, SSH reconnect using original OpenSSH argv, and exact validated Agent conversation resume for eligible running sessions. Runtime-backed sessions reconnect to the original process when it is still alive. After a computer restart, an eligible local session starts a new process in its own saved directory. Shell recovery uses the account’s login shell, not a replay of the original startup command or input. Ordinary legacy Ghostty PTYs instead start a new Shell and restore saved context; those PTYs do not keep jobs alive after quitting OMG. `sessions.localRuntimeEnabled` defaults to `true`: newly created local windows, tabs and splits use persistent sessions prepared with the existing Ghostty command, environment, cwd and shell integration. Persistent history is limited to 4 MiB of logical terminal storage, including the active screen; lower configured byte limits (including zero) and line limits are preserved. This is lower than the native Ghostty default of 50,000,000 bytes. Disable this option for larger ordinary PTY histories. Disabling it affects only new local terminals. `restoreTabs` always creates fresh local identities, including when its saved panes used SSH, and `newTerminal` skips saved workspace tabs. The legacy `sessions.restoreOnLaunch` boolean is migrated once (`false` → `newTerminal`, `true` → `restoreSessions`) and removed from the saved settings. Switching modes takes effect on the next launch.

Closing a window detaches persistent sessions. By default, quitting also keeps them available. Choose local and SSH policies separately under **Shell & Sessions > After Quitting OMG** (`sessions.keepLocalOnQuit` and `sessions.keepSSHOnQuit`). A local `omgd host-local` broker and one `omgd session-holder` per live local session can remain after the GUI exits. Check **Shell & Sessions > Manage Sessions > View all sessions…** before ending any session.

Closing a tab or split explicitly holds eligible sessions for Undo (`⌘⇧T` or `⌘Z`) for `sessions.closeUndoRetentionMinutes` (default 3, zero to close immediately). After that interval, undoing a tab close opens a fresh terminal in its directory. The sidebar’s Background Sessions list separates these pending closes from sessions available to attach. Ending a session requires confirmation.

Settings > General > Windows & Closing controls `general.quitWithoutConfirmation`. When enabled, an app-level quit skips the confirmation dialog but still honors the local and SSH retention settings; closing an individual tab or window still uses Ghostty's normal confirmation policy. The safe Release default is `false`; OMG Dev defaults to `true` so replacement installs do not block on an interactive dialog. An explicitly saved value overrides the channel default.

Settings > General > Language controls `general.language`. `system` (the default) follows the macOS preferred language; `en` pins English and `zh-Hans` pins Simplified Chinese. The language applies live to the Settings window and the app-owned static macOS main-menu hierarchy. Dynamic window names, Services entries, terminal content, titles, and Agent events are not translated.

## Machine-readable Schema

[`schema.json`](schema.json) contains stable keys, types, allowed values, ranges, descriptions, categories, and apply requirements. Automation should read that file rather than inspect Swift source.

A future CLI should expose the same registry:

```text
omg +oh-my-config get tabs.layout
omg +oh-my-config set tabs.layout vertical
omg +oh-my-config list --json
```

The configuration action is designed but not implemented in this iteration. It will extend the existing `omg` executable rather than introduce another CLI binary, must call the typed settings registry, and must not introduce another config store.

## Validation Captures

- [`settings-appearance.png`](../images/settings-appearance.png): Dark Appearance, inherited values, source labels, optional overrides, and Reset to Ghostty.
- [`settings-appearance-light.png`](../images/settings-appearance-light.png): the same native Settings hierarchy under explicit Light Appearance.
- [`appearance-transparency-vertical.png`](../images/appearance-transparency-vertical.png): Vertical Tabs and terminal content using the same 58% Ghostty background alpha.
- [`appearance-transparency-horizontal.png`](../images/appearance-transparency-horizontal.png): native Horizontal presentation under the same Ghostty opacity/blur configuration.

### Shared OMG and editor appearance

Settings > Appearance lists the current Light Theme and Dark Theme independently. Open either row to browse the Ghostty theme catalog. In the gallery, **Apply to** selects which appearance will receive the theme. Both modes show the full catalog. Press ⌘F to find a theme and Esc to clear the filter. A single click previews a theme. Double-click or choose **Use in Light Mode** or **Use in Dark Mode** to apply it. **Use Default** removes only the selected override. Returning without applying leaves the active theme unchanged. Larger sample text scales to fit the preview without changing the terminal font size.

The editor defaults to `editor.syntaxTheme = followTerminal` (Follow OMG), using the resolved Ghostty palette, background, opacity and effect. Editor opacity/effect controls are disabled while following OMG; adjust them in OMG Appearance instead. An explicit editor theme enables independent `editor.opacity` (0.05–1, default 1) and `editor.blur` (`disabled`, `enabled`, `macosGlassRegular`, `macosGlassClear`, default `disabled`); switching back preserves these independent values. Existing explicitly selected editor themes are retained. The opacity field displays a percentage. For example, `65%`, `65` and `0.65` all store `0.65`. A bare `1` keeps its original meaning of 100%.

The editor toolbar uses a vertically collapsing rectangle button to hide the editor. Save All and Reload are no longer shown in its overflow menu; save and document keyboard actions remain available.

### Editor completion and typing

Completion stays open while a text transaction refines its prefix, preserves the selected candidate where possible, and uses current-buffer identifiers including short names and identifiers after the first 100,000 UTF-16 units. Buffer candidates are lexical suggestions, not LSP type-aware completion.

`editor.autoClosePairs` defaults to `true`. Typing quotes or brackets inserts a matching partner and places carets inside, including multiple carets; a matching closing character advances past the existing partner. The setting can be disabled in Settings > Editor. Pasted text is not expanded into pairs.

Appearance theme and font controls are selection lists. `editor.themeName` optionally selects an independent theme from the same Ghostty catalog; it overrides the older built-in `editor.syntaxTheme` preset. Theme colors include background, syntax categories, selection and caret, not source-code formatting. Follow OMG clears the independent theme name. Settings windows support Command-W.
