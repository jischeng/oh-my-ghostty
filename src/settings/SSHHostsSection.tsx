import { cleanup, computed, signal, Text, View } from "nsh";
import { newRemoteTab, runPaneCommand } from "../nex/actions";
import { currentSession, focusedPaneTarget, status } from "../nex/client";
import type { PaneTarget } from "../nex/target";
import { setSetting, settings } from "../state/settings";
import { hostKey, isSSHDestination, readSSHHosts, sshDestinations, toggleSSHFavorite, type HostCatalog } from "../state/sshHosts";
import { settingsOpen } from "../state/ui";
import { Button, Card, IconButton, Row, SearchField, Section } from "../ui";

const discovery = {
  missing: "No SSH config found. Enter a host or user@host.",
  limited: "Showing only the first 1 MiB or 1,024 aliases.",
  unreadable: "Could not read SSH config. Enter a host or user@host.",
  ok: "Only explicit Host entries in the main config are listed.",
  unsupported: "Managed SSH is unavailable on this platform.",
};

function RuntimeCheck(props: { target: PaneTarget; revision: string }) {
  const result = signal<{ target: PaneTarget; revision: string; text: string } | null>(null);
  const label = () => {
    const t = props.target;
    return t.location === "Local" ? "" : t.location.Ssh.host;
  };
  const message = () => {
    const r = result();
    return r?.target === props.target && r.revision === props.revision ? r.text : "";
  };
  async function check() {
    const { target, revision } = props;
    if (target.location === "Local" || focusedPaneTarget() !== target || !/^[a-f0-9]{1,128}$/i.test(revision)) return;
    result.set({ target, revision, text: "Checking…" });
    // Use only the already attached relay. Never open a new SSH connection
    // (even a config probe could run Match exec). No runtime is executed.
    try {
      const reply = await runPaneCommand(target, [
        "/bin/sh", "-c",
        'file="$HOME/.local/share/oh-my-ghostty/session-runtime/versions/$1/omgd"; test -f "$file" && test -x "$file"',
        "omg-check", revision,
      ], 5000);
      if (reply) result.set({ target, revision, text: reply.code === 0
        ? "Matching omgd installed" : "Matching omgd not found at the default path" });
    } catch {
      result.set({ target, revision, text: "Could not check this connection" });
    }
  }
  return (
    <Row label={label()} description={message() || "Check the active SSH host for this revision."}
      control={<Button testID="ssh-check" label="Check version" disabled={message() === "Checking…"} onPress={() => void check()} />} />
  );
}

export function SSHHostsSection() {
  const catalog = signal<HostCatalog | null>(null);
  const search = signal("");
  const connecting = signal(false);
  const error = signal("");
  const limit = signal(8);
  let request = 0;
  let mounted = true;
  cleanup(() => { mounted = false; ++request; });
  async function refresh() {
    const id = ++request;
    const next = await readSSHHosts();
    if (id === request) catalog.set(next);
  }
  void refresh();
  const query = () => search().trim();
  const rows = computed(() => sshDestinations(settings().sshFavorites, settings().sshRecent, catalog()?.aliases ?? [], query()));
  const manual = () => isSSHDestination(query()) && !rows().some((r) => hostKey(r.host) === hostKey(query()));
  const available = () => catalog()?.status !== "unsupported" && currentSession() != null && status().state === "connected" && (status().server?.protocol ?? 0) >= 9;
  async function connect(host: string) {
    const session = currentSession();
    if (!session || !available() || connecting() || !isSSHDestination(host)) return;
    connecting.set(true);
    error.set("");
    const opened = await newRemoteTab(session.id, host);
    if (!mounted) return;
    connecting.set(false);
    if (opened) settingsOpen.set(false);
    else error.set("Could not open this SSH tab. Check the server and omgd runtime.");
  }
  const controls = (host: string, favorite: boolean) => (
    <View class="flex-row items-center gap-2">
      <IconButton icon="pin" label={favorite ? "Remove favorite " + host : "Favorite " + host}
        pressed={favorite} active={favorite} testID={"ssh-pin-" + host} onPress={() => toggleSSHFavorite(host)} />
      <Button testID={"ssh-connect-" + host} label="Connect" disabled={!available() || connecting()} onPress={() => void connect(host)} />
    </View>
  );
  const visibleRows = computed(() => rows().slice(0, limit()));
  const firstIsManual = () => manual();
  const hasEmptyRow = () => (query() && !manual() && !rows().length) || (!query() && !rows().length && !!catalog());

  return (
    <>
      <Section title="OMG SSH" subtitle={catalog() ? discovery[catalog()!.status] : "Reading SSH config…"}
        trailing={<IconButton icon="refresh" label="Reload SSH hosts" testID="ssh-refresh" onPress={() => void refresh()} />}
        footnote="Favorites and recent connections are saved in OMG. OpenSSH config is read-only. Connect only to hosts you trust.">
        <SearchField
          testID="ssh-search"
          label="SSH host"
          placeholder="Filter aliases or enter user@host"
          value={search()}
          onChange={(v) => { search.set(v); limit.set(8); error.set(""); }}
          onClear={() => { search.set(""); limit.set(8); error.set(""); }}
        />
        <Card>
          {firstIsManual() ? <Row first label={query()} description="New destination" control={controls(query(), false)} /> : null}
          {visibleRows().map((r, i) => (
            <Row first={!firstIsManual() && i === 0} testID={"ssh-row-" + r.host} label={r.host}
              description={r.favorite ? "Favorite" : r.recent ? "Recent" : "SSH config"} control={controls(r.host, r.favorite)} />
          ))}
          {query() && !manual() && !rows().length ? <Row first testID="ssh-invalid" label="Enter one alias or user@host without options." /> : null}
          {!query() && !rows().length && catalog() ? <Row first testID="ssh-empty" label="No SSH hosts yet" /> : null}
          {rows().length > limit() ? (
            <View>
              <View class="h-px bg-separator" />
              <View class="py-2 items-center">
                <Button label="Show more" variant="link" onPress={() => limit.update((v) => v + 20)} />
              </View>
            </View>
          ) : null}
          {settings().sshRecent.length ? <Row first={!firstIsManual() && !visibleRows().length && !hasEmptyRow()} label="Recent connections"
            control={<Button testID="ssh-clear" label="Clear recent" variant="link" onPress={() => setSetting("sshRecent", [])} />} /> : null}
        </Card>
        {!available() || error() ? <Text testID="ssh-error" class="px-2.5 text-[12px] text-status-error">
          {error() || "Select a session on a compatible server to connect."}
        </Text> : null}
      </Section>
      <Section title="Session Runtime">
        <Card>
          <Row first label="App omgd" description={catalog()?.revision ?? (catalog() ? "Revision unavailable" : "Checking…")} />
          {catalog()?.revision && focusedPaneTarget() && focusedPaneTarget()!.location !== "Local"
            ? <RuntimeCheck target={focusedPaneTarget()!} revision={catalog()!.revision!} /> : null}
        </Card>
      </Section>
    </>
  );
}
