import { cleanup, Clipboard, computed, effect, linkedSignal, signal, Text, untracked, View } from "nsh";
import { Nex } from "nex-native";
import { focusedPaneTarget, status } from "../nex/client";
import type { PaneTarget } from "../nex/target";
import { settingsOpen } from "../state/ui";
import { Button, Card, Row, Section, TextField } from "../ui";

type Forward = { id: number; local: number; remote: number; connections: number; failures: number };
type Action = "List" | { Open: { local: number; remote: number } } | { Close: { id: number } };

export function parsePort(value: string, local = false): number | null {
  const normalized = value.trim();
  if (!normalized && local) return 0;
  if (!/^[0-9]{1,5}$/.test(normalized)) return null;
  const n = Number(normalized);
  return n >= (local ? 1024 : 1) && n <= 65535 ? n : null;
}

function sshPane() {
  const pane = focusedPaneTarget();
  return pane && pane.location !== "Local" ? pane : null;
}

export function ForwardSection() {
  const target = computed(() => settingsOpen() ? sshPane() : null);
  const supported = () => (status().server?.protocol ?? 0) >= 11;
  const host = () => {
    const location = target()?.location;
    return location && location !== "Local" ? location.Ssh.host : "";
  };
  const fields = (): string => { target(); return ""; };
  const remote = linkedSignal(fields);
  const local = linkedSignal(fields);
  const entry = computed(() => ({ local: parsePort(local(), true), remote: parsePort(remote()) }));
  const problem = () => {
    if (remote().trim() && entry().remote === null) return "Remote port must be 1–65535.";
    if (entry().local === null) return "Use 1024–65535 or leave the local port empty.";
    if (rows().some(r => r.remote === entry().remote)) return "This remote port is already forwarded.";
    return "";
  };
  const rows = linkedSignal<Forward[]>(() => { target(); return []; });
  const error = linkedSignal(fields);
  const busy = signal(false);
  const copied = linkedSignal<number | null>(() => { target(); return null; });
  let seq = 0;
  let disposed = false;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => {
    disposed = true;
    ++seq;
    clearTimeout(copyTimer);
  });

  async function request(owner: PaneTarget, action: Action) {
    if (disposed || target() !== owner || !supported()) return;
    const id = ++seq;
    const current = () => !disposed && id === seq && owner === target();
    busy.set(true);
    error.set("");
    try {
      const result = await Nex.request({ PortForward: {
        pane: owner.pane, generation: owner.generation, action,
      } }) as { PortForwards?: Forward[] };
      if (!current()) return;
      if (!Array.isArray(result.PortForwards)) throw new Error("No port list returned.");
      rows.set(result.PortForwards);
      if (action !== "List" && "Open" in action) { remote.set(""); local.set(""); }
    } catch (e) {
      if (!current()) return;
      error.set(e instanceof Error ? e.message : "Could not confirm port forwarding. Refresh to check.");
    } finally {
      if (current()) busy.set(false);
    }
  }
  effect(() => {
    const owner = target();
    if (owner && supported()) untracked(() => { void request(owner, "List"); });
  });
  function open() {
    const owner = target();
    const ports = entry();
    if (owner && !busy() && !problem() && ports.local !== null && ports.remote !== null) {
      void request(owner, { Open: { local: ports.local, remote: ports.remote } });
    }
  }
  async function copy(owner: PaneTarget, item: Forward) {
    if (owner !== target() || !rows().includes(item)) return;
    await Clipboard.writeText("127.0.0.1:" + item.local);
    if (disposed || owner !== target()) return;
    copied.set(item.id);
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => copied.set(null), 1500);
  }

  return (
    <If when={target()}>
      {(owner) => (
        <Section title="Port Forwarding"
          subtitle={host()}
          trailing={supported() ? <Button size="sm" testID="ports-refresh" label="Refresh" disabled={busy()}
            onPress={() => void request(owner(), "List")} /> : undefined}
          footnote={supported()
            ? "Only this computer can connect. Each connection uses SSH to reach the remote host’s loopback. Disconnecting or closing the pane stops forwarding."
            : "Restart the session server to manage forwarded ports."}>
          {supported() ? (
            <>
              <Card>
                <Row first label="Remote port" control={<TextField testID="ports-remote" label="Remote port" width={96}
                  value={remote()} placeholder="3000" onChange={remote.set} onSubmit={open} />} />
                <Row label="Local port" control={
                  <View class="flex-row items-center gap-2">
                    <TextField testID="ports-local" label="Local port" width={96} value={local()} placeholder="Automatic"
                      onChange={local.set} onSubmit={open} />
                    <Button testID="ports-open" label="Forward" variant="primary"
                      disabled={busy() || !!problem() || entry().remote === null} onPress={open} />
                  </View>
                } />
                {rows().map(item => (
                  <Row testID={"ports-row-" + item.remote}
                    label={"127.0.0.1:" + item.local + " → " + item.remote}
                    description={"Listening · " + item.connections + " active" + (item.failures ? " · " + item.failures + " failed" : "")}
                    control={
                      <View class="flex-row items-center gap-2">
                        <Button testID={"ports-copy-" + item.remote} size="sm" label={copied() === item.id ? "Copied" : "Copy"}
                          onPress={() => void copy(owner(), item)} />
                        <Button testID={"ports-stop-" + item.remote} size="sm" label="Stop" variant="destructive"
                          disabled={busy()} onPress={() => void request(owner(), { Close: { id: item.id } })} />
                      </View>
                    } />
                ))}
              </Card>
              {problem() || error() ? (
                <Text class="px-2.5 text-[12px] text-status-error" testID="ports-error">{problem() || error()}</Text>
              ) : null}
            </>
          ) : null}
        </Section>
      )}
    </If>
  );
}
