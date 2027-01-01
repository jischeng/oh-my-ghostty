import { cleanup, Clipboard, computed, keymap, openUrl, Scroll, signal, Text, View } from "nsh";
import { t } from "../../state/i18n";
import { settings } from "../../state/settings";
import { dismissToast, showToast } from "../../state/toasts";
import { Badge, Button, Icon, IconButton, InspectorPillSwitch, MarkdownBlock, tooltip } from "../../ui";
import { closeEditor } from "../editor";
import { dialogsOpen, overlay } from "../../state/ui";
import { DiffViewer } from "../code-viewer/DiffViewer";
import { ViewerToolbar } from "../code-viewer/ViewerBars";
import { age, failure, indicator, service, statusLabel } from "./format";
import { problem } from "./inbox";
import { reference } from "./list";
import type { Detail, Discussion, Item, Problem, Provider, Repository } from "./model";
import { itemUrl } from "./remotes";

function useRead<T>(read: () => Promise<T>, current: () => boolean) {
  const data = signal<T | null>(null);
  const error = signal<Problem | null>(null);
  const loading = signal(false);
  async function load() {
    if (!current() || loading()) return;
    loading.set(true);
    error.set(null);
    data.set(null);
    try {
      const result = await read();
      if (current()) data.set(result);
    } catch (e) {
      if (current()) error.set(problem(e));
    } finally {
      if (current()) loading.set(false);
    }
  }
  return { load, data, error, loading };
}

function Metadata(props: { item: Item }) {
  const item = () => props.item;
  const stats = () => [
    item().additions != null ? "+" + item().additions : "",
    item().deletions != null ? "−" + item().deletions : "",
    item().files != null ? t("ext.forge.files", { n: item().files! }) : "",
  ].filter(Boolean).join("  ");
  return (
    <View class="gap-2 min-w-0">
      {item().head && item().base ? (
        <View class="flex-row items-center min-w-0 gap-1.5" testID="forge-branches">
          <Icon name="gitBranch" size={13} tone="fg-muted" />
          <Text class="text-[12px] font-mono text-fg-secondary line-clamp-1 shrink min-w-0"
            style={{ textOverflow: "ellipsis-middle" }} tooltip={tooltip(item().head)}>{item().head}</Text>
          <Icon name="arrowRight" size={12} tone="fg-muted" />
          <Text testID="forge-base" class="text-[12px] font-mono text-fg-secondary line-clamp-1 shrink-0 max-w-[42%]"
            style={{ textOverflow: "ellipsis-middle" }} tooltip={tooltip(item().base)}>{item().base}</Text>
        </View>
      ) : null}
      {stats() ? <Text testID="forge-stats" class="font-mono text-[12px] text-fg-secondary">{stats()}</Text> : null}
      {item().assignees.length ? <Text testID="forge-assignees" class="text-[12px] text-fg-secondary">
        {t("ext.forge.assignees") + "   " + item().assignees.map(u => "@" + u).join(", ")}
      </Text> : null}
      {item().labels.length ? <Text testID="forge-labels" class="text-[12px] text-fg-secondary">
        {t("ext.forge.labels") + "   " + item().labels.join(" · ")}
      </Text> : null}
    </View>
  );
}

function Conversation(props: { data: Discussion; site: string }) {
  return (
    <View testID="forge-thread" class="gap-4">
      {props.data.partial ? <Text class="text-[12px] text-fg-muted">{t("ext.forge.partial", { site: props.site })}</Text> : null}
      {!props.data.entries.length ? <Text class="text-[13px] text-fg-secondary">
        {props.data.partial ? t("ext.forge.noRecent") : t("ext.forge.noComments")}
      </Text> : null}
      <Each of={props.data.entries}>{entry => (
        <View class="gap-2 min-w-0 pb-4 border-b border-separator/60" testID="forge-comment">
          <View class="flex-row items-center gap-2 min-w-0">
            <Text class="text-[13px] font-semibold text-foreground shrink min-w-0 line-clamp-1">
              {entry().author || t("common.unknown")}
            </Text>
            {entry().review ? <Badge label={t(`ext.forge.review.${entry().review!}`)}
              tone={entry().review === "approved" ? "success" : "neutral"} /> : null}
            <Text class="text-[11px] text-fg-muted shrink-0" tooltip={tooltip(entry().at)}>{age(entry().at)}</Text>
          </View>
          {entry().path || entry().resolved != null ? (
            <View class="flex-row gap-2 items-center min-w-0" testID="forge-comment-location">
              <Icon name="discussion" size={13} tone="fg-muted" />
              <Text class="font-mono text-[12px] text-fg-secondary min-w-0 shrink line-clamp-1"
                style={{ textOverflow: "ellipsis-middle" }} tooltip={tooltip(entry().path ?? "")}>
                {(entry().path ?? "") + (entry().line ? ":" + entry().line : "")}
              </Text>
              {entry().outdated ? <Badge label={t("ext.forge.outdated")} tone="neutral" /> : null}
              {entry().resolved != null ? <Badge label={t(entry().resolved ? "ext.forge.resolved" : "ext.forge.unresolved")}
                tone={entry().resolved ? "success" : "neutral"} /> : null}
            </View>
          ) : null}
          {entry().body ? <MarkdownBlock text={entry().body} /> : null}
        </View>
      )}</Each>
    </View>
  );
}

function Patch(props: { data: string; title: string; back: () => void }) {
  // Bind before the viewer so Find still owns the innermost Escape.
  cleanup(keymap.bind("escape", () => {
    if (!overlay() && !dialogsOpen()) props.back();
  }, { when: "always", overFocused: true }));
  return <DiffViewer testID="forge-diff" title={props.title} input={{ kind: "patch", patch: props.data }} onClose={props.back} />;
}

export function ForgeDetail(props: {
  repo: Repository;
  item: Item;
  provider: Provider;
  patch: () => Promise<string>;
  current: () => boolean;
  onClose: () => void;
}) {
  const { repo, item, provider } = props;
  const url = itemUrl(repo, item);
  const site = service(repo);
  const compact = signal(false);
  const narrow = signal(false);
  let confirmation: number | undefined;
  const tab = signal<"details" | "discussion" | "changes">("details");
  let alive = true;
  const current = () => alive && props.current();
  cleanup(() => {
    alive = false;
    if (confirmation != null) dismissToast(confirmation);
    props.onClose();
  });
  const details = useRead<Detail>(() => provider.detail(item), current);
  const discussion = useRead<Discussion>(() => provider.discussion(item), current);
  const patch = useRead<string>(props.patch, current);
  const selected = () => tab() === "details" ? details : tab() === "changes" ? patch : discussion;
  const showPatch = computed(() => tab() === "changes" && !!patch.data());
  const info = computed(() => details.data() ?? item);
  const openLabel = () => t("ext.forge.open", { site });
  const commentLabel = () => {
    const loaded = discussion.data();
    const n = loaded ? loaded.entries.length : info().comments;
    return t("ext.forge.discussion") + (n ? " · " + n + (loaded?.partial ? "+" : "") : "");
  };
  void details.load();

  async function copy() {
    if (!current()) return;
    const result = await Clipboard.writeText(url).catch(() => "failed");
    if (!current()) return;
    if (result === "written") showToast({ kind: "success", title: t("ext.forge.copied") }, 2000);
    if (result === "failed") showToast({ kind: "error", title: t("ext.forge.copyFailed") });
  }
  function open() {
    if (!current() || settings().linkHandling === "neverOpen") return;
    const run = async () => {
      if (!current() || settings().linkHandling === "neverOpen") return;
      if (!(await openUrl(url).catch(() => null))?.opened) showToast({ kind: "error", title: t("ext.forge.openFailed") });
    };
    if (settings().linkHandling === "alwaysOpen") void run();
    else {
      if (confirmation != null) dismissToast(confirmation);
      confirmation = showToast({ kind: "info", title: openLabel(), body: url, action: { label: t("common.open"), run } });
    }
  }

  return (
    <View testID="forge-detail" class="flex-1 min-w-0 min-h-0 bg-pane"
      onLayout={e => {
        compact.set(e.bounds.size.height < 420 || e.bounds.size.width < 370);
        narrow.set(e.bounds.size.width < 285);
      }}>
      {showPatch() ? (
        <Patch data={patch.data()!} title={repo.path + " " + reference(repo, item)} back={() => tab.set("details")} />
      ) : (
        <View class="flex-1 min-h-0 min-w-0 flex-col">
          <ViewerToolbar id="forge-detail" title={repo.path + " " + reference(repo, item)} path={url}
            icon={item.kind === "pr" ? "gitPullRequest" : "issue"} onClose={closeEditor}
            loading={selected().loading()} onReload={() => void selected().load()} reloadLabel={t("common.refresh")}
            actions={<>
              <IconButton testID="forge-copy" variant="pane" icon="link" label={t("ext.forge.copy")} onPress={() => void copy()} />
              {settings().linkHandling !== "neverOpen" ? <IconButton testID="forge-open" variant="pane" icon="externalLink"
                label={openLabel()} tooltip={url} onPress={open} /> : null}
            </>} />
          <Scroll testID="forge-document" class="flex-1 min-h-0" contentClass="items-center">
            <View class={compact() ? "w-full px-4 py-2 gap-2 min-w-0" : "w-full px-5 py-5 gap-4 min-w-0"} style={{ maxWidth: 850 }}>
              <View class={compact() ? "gap-1 min-w-0" : "gap-2.5 min-w-0"}>
                <View class="flex-row items-center min-w-0 gap-2">
                  <Text class="text-[13px] font-medium text-fg-secondary line-clamp-1 shrink min-w-0">{info().author || t("common.unknown")}</Text>
                  <Text class="text-[12px] text-fg-muted line-clamp-1 shrink min-w-0" tooltip={tooltip(repo.host)}>{repo.host}</Text>
                  <Text class="text-[12px] text-fg-muted shrink-0" tooltip={tooltip(info().updated)}>{age(info().updated)}</Text>
                </View>
                <Text testID="forge-heading" role="header" class="font-bold text-foreground"
                  style={{ fontSize: compact() ? 17 : 21, userSelect: "text" }}>{info().title}</Text>
                <View class="flex-row items-center gap-2 min-w-0">
                  <Icon name={indicator(info().status).icon} tone={indicator(info().status).tone} size={15} />
                  <Text testID="forge-status" class={`text-[13px] font-semibold text-${indicator(info().status).tone}`}>
                    {statusLabel(info().status)}
                  </Text>
                  {info().review && info().review !== "changes" && info().status !== "review" ? (
                    <Badge label={t(`ext.forge.review.${info().review!}`)} tone={info().review === "approved" ? "success" : "neutral"} />
                  ) : null}
                </View>
                {info().check || info().blocker ? (
                  <View class="flex-row flex-wrap items-center gap-2 min-w-0" testID="forge-checks">
                    {info().check ? (
                      <View class="flex-row items-center gap-1">
                        <Icon size={13} name={info().check === "passed" ? "doneCircle" : info().check === "failed" ? "errorCircle" : "activity"}
                          tone={info().check === "passed" ? "status-done" : info().check === "failed" ? "status-error" : "fg-muted"} />
                        <Text class="text-[12px] text-fg-secondary">{t(`ext.forge.check.${info().check!}`)}</Text>
                      </View>
                    ) : null}
                    {info().blocker ? <Text class="text-[12px] text-fg-secondary min-w-0 shrink">
                      {t(`ext.forge.blocker.${info().blocker!}`)}
                    </Text> : null}
                  </View>
                ) : null}
              </View>
              <View class="flex-row border-b border-separator/70 pb-3">
                <InspectorPillSwitch testID="forge-sections" collapsed={narrow()} label={t("ext.forge.details")}
                  options={[{ value: "details", label: t("ext.forge.details") }, { value: "discussion", label: commentLabel() },
                    ...(item.kind === "pr" ? [{ value: "changes" as const, label: t("ext.forge.diff") }] : [])] as const}
                  value={tab()} onChange={v => {
                    tab.set(v);
                    if (selected().data() == null) void selected().load();
                  }} />
              </View>
              {selected().loading() ? <Text testID="forge-detail-loading" class="text-[13px] text-fg-secondary">{t("common.loading")}</Text> : null}
              {selected().error() ? (
                <View class="gap-3 items-start" testID="forge-detail-error">
                  <Text class="text-[13px] text-destructive">{failure(selected().error()!, repo)}</Text>
                  <Button label={t("common.retry")} onPress={() => void selected().load()} />
                </View>
              ) : null}
              {tab() === "details" && details.data() ? (
                <View class="gap-4 min-w-0" testID="forge-overview">
                  <Metadata item={info()} />
                  {details.data()!.body ? <MarkdownBlock text={details.data()!.body} testID="forge-body" /> :
                    <Text class="text-[13px] text-fg-muted">{t("ext.forge.noBody")}</Text>}
                </View>
              ) : null}
              {tab() === "discussion" && discussion.data() ? <Conversation data={discussion.data()!} site={site} /> : null}
              {tab() === "changes" && patch.data() === "" ? <Text class="text-[13px] text-fg-muted">{t("ext.forge.emptyDiff")}</Text> : null}
            </View>
          </Scroll>
        </View>
      )}
    </View>
  );
}
