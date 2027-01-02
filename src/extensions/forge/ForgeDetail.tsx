import { cleanup, Clipboard, computed, keymap, openUrl, Scroll, signal, Text, View } from "nsh";
import { t } from "../../state/i18n";
import { settings } from "../../state/settings";
import { dismissToast, showToast } from "../../state/toasts";
import { dialogsOpen, overlay } from "../../state/ui";
import { Badge, Button, color, Icon, IconButton, InspectorPillSwitch, MarkdownBlock, tooltip, translucent, type ColorToken } from "../../ui";
import { closeEditor } from "../editor";
import { DiffViewer } from "../code-viewer/DiffViewer";
import { ViewerToolbar } from "../code-viewer/ViewerBars";
import { repoId, type ForgeCache } from "./cache";
import { age, failure, indicator, service, statusLabel } from "./format";
import { problem } from "./inbox";
import { reference } from "./list";
import type { Detail, Discussion, Item, Problem, Provider, Repository, Status, Thread } from "./model";
import { itemUrl } from "./remotes";

function statusToneToken(status: Status): ColorToken {
  switch (status) {
    case "open":
    case "ready":
      return "status-done";
    case "merged":
    case "review":
      return "status-working";
    case "conflict":
    case "changes":
      return "status-error";
    case "blocked":
      return "status-blocked";
    default:
      return "fg-secondary";
  }
}

function StatusPill(props: { status: Status }) {
  const mark = () => indicator(props.status);
  const tone = () => statusToneToken(props.status);
  return (
    <View
      class="h-6 px-2.5 rounded-full flex-row items-center gap-1.5 shrink-0 border"
      style={{
        backgroundColor: translucent(color(tone()), 0.14),
        borderColor: translucent(color(tone()), 0.34),
      }}
    >
      <Icon name={mark().icon} tone={mark().tone} size={13} />
      <Text testID="forge-status" class={`text-[12px] font-semibold text-${mark().tone}`}>
        {statusLabel(props.status)}
      </Text>
    </View>
  );
}

function BranchAndStats(props: { item: Item }) {
  const item = () => props.item;
  const hasBranches = () => Boolean(item().head && item().base);
  const hasStats = () => item().additions != null || item().deletions != null || item().files != null;
  if (!hasBranches() && !hasStats()) return null;
  return (
    <View class="flex-row flex-wrap items-center gap-x-3 gap-y-1.5 min-w-0">
      {hasBranches() ? (
        <View class="flex-row items-center min-w-0 shrink gap-1.5" testID="forge-branches">
          <Icon name="gitBranch" size={12} tone="fg-muted" />
          <View class="px-1.5 py-0.5 rounded-[4px] bg-field border border-pane-border/70 min-w-0 shrink">
            <Text class="text-[11.5px] font-mono text-foreground line-clamp-1"
              style={{ textOverflow: "ellipsis-middle" }} tooltip={tooltip(item().head)}>{item().head}</Text>
          </View>
          <Icon name="arrowRight" size={11} tone="fg-muted" />
          <View class="px-1.5 py-0.5 rounded-[4px] bg-field border border-pane-border/70 shrink-0 max-w-[42%]">
            <Text testID="forge-base" class="text-[11.5px] font-mono text-foreground line-clamp-1"
              style={{ textOverflow: "ellipsis-middle" }} tooltip={tooltip(item().base)}>{item().base}</Text>
          </View>
        </View>
      ) : null}
      {hasStats() ? (
        <View testID="forge-stats" class="flex-row items-center gap-2 shrink-0">
          {item().additions != null ? (
            <Text class="font-mono text-[12px] font-semibold text-status-done" style={{ fontVariant: ["tabular-nums"] }}>
              {"+" + item().additions}
            </Text>
          ) : null}
          {item().deletions != null ? (
            <Text class="font-mono text-[12px] font-semibold text-status-error" style={{ fontVariant: ["tabular-nums"] }}>
              {"−" + item().deletions}
            </Text>
          ) : null}
          {item().files != null ? (
            <Text class="text-[12px] text-fg-secondary" style={{ fontVariant: ["tabular-nums"] }}>
              {t("ext.forge.files", { n: item().files! })}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function MetaPills(props: { item: Item }) {
  const item = () => props.item;
  if (!item().labels.length && !item().assignees.length) return null;
  return (
    <View class="flex-row flex-wrap items-center gap-1.5 min-w-0">
      {item().labels.length ? (
        <View testID="forge-labels" class="flex-row flex-wrap items-center gap-1.5">
          <Each of={item().labels}>{label => (
            <View class="h-5 px-2 rounded-full bg-field border border-pane-border/80 items-center justify-center">
              <Text class="text-[11px] font-medium text-fg-secondary">{label()}</Text>
            </View>
          )}</Each>
        </View>
      ) : null}
      {item().assignees.length ? (
        <View testID="forge-assignees" class="flex-row flex-wrap items-center gap-1.5">
          <Each of={item().assignees}>{user => (
            <View class="h-5 px-2 rounded-full bg-field/55 border border-pane-border/60 items-center justify-center">
              <Text class="text-[11px] text-fg-secondary">{"@" + user()}</Text>
            </View>
          )}</Each>
        </View>
      ) : null}
    </View>
  );
}

function ChecksBanner(props: { item: Item }) {
  const item = () => props.item;
  const showReview = () => Boolean(item().review && item().review !== "changes" && item().status !== "review");
  if (!item().check && !item().blocker && !showReview()) return null;
  return (
    <View
      testID="forge-checks"
      class="rounded-(--radius-card) border border-pane-border bg-field/40 px-3.5 py-2.5 flex-row flex-wrap items-center gap-2.5 min-w-0"
    >
      {item().check ? (
        <View class="flex-row items-center gap-1.5 shrink-0">
          <Icon
            size={14}
            name={item().check === "passed" ? "doneCircle" : item().check === "failed" ? "errorCircle" : "activity"}
            tone={item().check === "passed" ? "status-done" : item().check === "failed" ? "status-error" : "fg-muted"}
          />
          <Text class="text-[12.5px] font-medium text-foreground">{t(`ext.forge.check.${item().check!}`)}</Text>
        </View>
      ) : null}
      {showReview() ? (
        <Badge label={t(`ext.forge.review.${item().review!}`)} tone={item().review === "approved" ? "success" : "neutral"} />
      ) : null}
      {item().blocker ? (
        <Text class="text-[12px] text-fg-secondary min-w-0 shrink">{t(`ext.forge.blocker.${item().blocker!}`)}</Text>
      ) : null}
    </View>
  );
}

function CommentCard(props: {
  testID?: string;
  author: string;
  at: string;
  badge?: { label: string; tone?: "neutral" | "success" | "accent" };
  location?: { path?: string; line?: number; outdated?: boolean; resolved?: boolean };
  body: string;
  bodyTestID?: string;
  emptyText?: string;
  onLinkPress: (url: string) => void;
}) {
  return (
    <View testID={props.testID} class="rounded-(--radius-card) border border-pane-border overflow-hidden min-w-0 bg-pane">
      <View class="bg-field/65 px-3.5 py-2 border-b border-pane-border/70 flex-row items-center gap-2 min-w-0">
        <Text class="text-[13px] font-semibold text-foreground shrink min-w-0 line-clamp-1">
          {props.author || t("common.unknown")}
        </Text>
        {props.badge ? <Badge label={props.badge.label} tone={props.badge.tone ?? "neutral"} /> : null}
        <View class="flex-1" />
        <Text class="text-[11.5px] text-fg-muted shrink-0" tooltip={tooltip(props.at)}>{age(props.at)}</Text>
      </View>
      {props.location ? (
        <View
          testID="forge-comment-location"
          class="bg-field/30 px-3.5 py-1.5 border-b border-pane-border/55 flex-row gap-2 items-center min-w-0"
        >
          <Icon name="discussion" size={13} tone="fg-muted" />
          <Text class="font-mono text-[12px] text-fg-secondary min-w-0 shrink line-clamp-1"
            style={{ textOverflow: "ellipsis-middle" }} tooltip={tooltip(props.location.path ?? "")}>
            {(props.location.path ?? "") + (props.location.line ? ":" + props.location.line : "")}
          </Text>
          {props.location.outdated ? <Badge label={t("ext.forge.outdated")} tone="neutral" /> : null}
          {props.location.resolved != null ? (
            <Badge label={t(props.location.resolved ? "ext.forge.resolved" : "ext.forge.unresolved")}
              tone={props.location.resolved ? "success" : "neutral"} />
          ) : null}
        </View>
      ) : null}
      <View class="px-4 py-3.5 min-w-0">
        {props.body ? (
          <MarkdownBlock text={props.body} testID={props.bodyTestID} onLinkPress={props.onLinkPress} />
        ) : (
          <Text testID={props.bodyTestID} class="text-[13px] text-fg-muted">{props.emptyText ?? t("ext.forge.noBody")}</Text>
        )}
      </View>
    </View>
  );
}

function Conversation(props: {
  data: Discussion;
  site: string;
  onLinkPress: (url: string) => void;
}) {
  return (
    <View testID="forge-thread" class="gap-3 min-w-0">
      <View class="flex-row items-center gap-2 pt-1">
        <View class="h-px flex-1 bg-separator/60" />
        <Text class="text-[11.5px] font-medium text-fg-muted shrink-0">
          {t("ext.forge.discussion") + (props.data.entries.length ? " · " + props.data.entries.length + (props.data.partial ? "+" : "") : "")}
        </Text>
        <View class="h-px flex-1 bg-separator/60" />
      </View>
      {props.data.partial ? <Text class="text-[12px] text-fg-muted">{t("ext.forge.partial", { site: props.site })}</Text> : null}
      {!props.data.entries.length ? (
        <Text class="text-[12.5px] text-fg-muted">
          {props.data.partial ? t("ext.forge.noRecent") : t("ext.forge.noComments")}
        </Text>
      ) : null}
      <Each of={props.data.entries}>{entry => (
        <CommentCard
          testID="forge-comment"
          author={entry().author}
          at={entry().at}
          badge={entry().review ? {
            label: t(`ext.forge.review.${entry().review!}`),
            tone: entry().review === "approved" ? "success" : "neutral",
          } : undefined}
          location={entry().path || entry().resolved != null ? {
            path: entry().path,
            line: entry().line,
            outdated: entry().outdated,
            resolved: entry().resolved,
          } : undefined}
          body={entry().body}
          onLinkPress={props.onLinkPress}
        />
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
  cache?: ForgeCache;
  scope?: string;
  current: () => boolean;
  onClose: () => void;
}) {
  const { repo, item, provider, cache, scope } = props;
  const url = itemUrl(repo, item);
  const site = service(repo);
  const compact = signal(false);
  const narrow = signal(false);
  let confirmation: number | undefined;
  const tab = signal<"details" | "changes">("details");
  let alive = true;
  const current = () => alive && props.current();
  cleanup(() => {
    alive = false;
    if (confirmation != null) dismissToast(confirmation);
    props.onClose();
  });

  const detailData = signal<Detail | null>(null);
  const discussionData = signal<Discussion | null>(null);
  const detailError = signal<Problem | null>(null);
  const discussionError = signal<Problem | null>(null);
  const threadLoading = signal(false);

  const patchData = signal<string | null>(null);
  const patchError = signal<Problem | null>(null);
  const patchLoading = signal(false);

  async function fetchThread(): Promise<Thread> {
    if (provider.thread) return provider.thread(item);
    const [detailResult, discussionResult] = await Promise.allSettled([provider.detail(item), provider.discussion(item)]);
    if (detailResult.status === "rejected") throw detailResult.reason;
    if (discussionResult.status === "fulfilled") {
      return { detail: detailResult.value, discussion: discussionResult.value };
    }
    return { detail: detailResult.value, discussionError: problem(discussionResult.reason) };
  }

  async function loadThread(force = false) {
    if (!current() || threadLoading()) return;
    threadLoading.set(true);
    detailError.set(null);
    discussionError.set(null);
    let hydrated = detailData() !== null;
    try {
      if (cache && scope) {
        const cached = await cache.getThread(scope, repo, item.kind, item.number, item.updated);
        if (!current()) return;
        if (cached) {
          detailData.set(cached.thread.detail);
          discussionData.set(cached.thread.discussion ?? null);
          hydrated = true;
          if (!force && cached.fresh) return;
        }
      }
      const result = cache && scope
        ? await cache.dedupe(`thread|${scope}|${repoId(repo)}|${item.kind}|${item.number}`, fetchThread)
        : await fetchThread();
      if (!current()) return;
      detailData.set(result.detail);
      if (result.discussion) {
        discussionData.set(result.discussion);
        discussionError.set(null);
        if (cache && scope) void cache.setThread(scope, repo, item.kind, item.number, item.updated, result);
      } else if (result.discussionError) {
        discussionError.set(result.discussionError);
      }
    } catch (e) {
      if (current()) detailError.set(problem(e));
    } finally {
      if (current()) threadLoading.set(false);
    }
  }

  async function loadPatch(force = false) {
    if (!current() || patchLoading()) return;
    patchLoading.set(true);
    patchError.set(null);
    const updated = detailData()?.updated ?? item.updated;
    try {
      if (!force && cache && scope) {
        const cached = cache.getPatch(scope, repo, item.number, updated);
        if (cached !== null) {
          patchData.set(cached);
          return;
        }
      }
      const result = cache && scope
        ? await cache.dedupe(`patch|${scope}|${repoId(repo)}|${item.number}|${updated}`, props.patch)
        : await props.patch();
      if (!current()) return;
      patchData.set(result);
      if (cache && scope) cache.setPatch(scope, repo, item.number, updated, result);
    } catch (e) {
      if (current()) patchError.set(problem(e));
    } finally {
      if (current()) patchLoading.set(false);
    }
  }

  const showPatch = computed(() => tab() === "changes" && !!patchData());
  const info = computed(() => detailData() ?? item);
  const activeLoading = () => tab() === "changes" ? patchLoading() : threadLoading();
  const openLabel = () => t("ext.forge.open", { site });
  const conversationLabel = () => {
    const loaded = discussionData();
    const n = loaded ? loaded.entries.length : info().comments;
    return t("ext.forge.conversation") + (n ? " · " + n + (loaded?.partial ? "+" : "") : "");
  };
  const changesLabel = () => {
    const files = info().files;
    return t("ext.forge.diff") + (files != null ? " · " + files : "");
  };
  void loadThread(false);

  async function copy() {
    if (!current()) return;
    const result = await Clipboard.writeText(url).catch(() => "failed");
    if (!current()) return;
    if (result === "written") showToast({ kind: "success", title: t("ext.forge.copied") }, 2000);
    if (result === "failed") showToast({ kind: "error", title: t("ext.forge.copyFailed") });
  }
  function openExternal(targetUrl: string) {
    if (!current() || settings().linkHandling === "neverOpen") return;
    if (!/^https?:\/\//i.test(targetUrl)) return;
    const run = async () => {
      if (!current() || settings().linkHandling === "neverOpen") return;
      if (!(await openUrl(targetUrl).catch(() => null))?.opened) showToast({ kind: "error", title: t("ext.forge.openFailed") });
    };
    if (settings().linkHandling === "alwaysOpen") void run();
    else {
      if (confirmation != null) dismissToast(confirmation);
      confirmation = showToast({ kind: "info", title: openLabel(), body: targetUrl, action: { label: t("common.open"), run } });
    }
  }

  return (
    <View testID="forge-detail" class="flex-1 min-w-0 min-h-0 bg-pane"
      onLayout={e => {
        compact.set(e.bounds.size.height < 420 || e.bounds.size.width < 370);
        narrow.set(e.bounds.size.width < 285);
      }}>
      {showPatch() ? (
        <Patch data={patchData()!} title={repo.path + " " + reference(repo, item)} back={() => tab.set("details")} />
      ) : (
        <View class="flex-1 min-h-0 min-w-0 flex-col">
          <ViewerToolbar id="forge-detail" title={repo.path + " " + reference(repo, item)} path={url}
            icon={item.kind === "pr" ? "gitPullRequest" : "issue"} onClose={closeEditor}
            loading={activeLoading()}
            onReload={() => tab() === "changes" ? void loadPatch(true) : void loadThread(true)}
            reloadLabel={t("common.refresh")}
            actions={<>
              <IconButton testID="forge-copy" variant="pane" icon="link" label={t("ext.forge.copy")} onPress={() => void copy()} />
              {settings().linkHandling !== "neverOpen" ? <IconButton testID="forge-open" variant="pane" icon="externalLink"
                label={openLabel()} tooltip={url} onPress={() => openExternal(url)} /> : null}
            </>} />
          <Scroll testID="forge-document" class="flex-1 min-h-0" contentClass="items-center">
            <View class={compact() ? "w-full px-4 py-2.5 gap-3 min-w-0" : "w-full px-6 py-5 gap-4 min-w-0"} style={{ maxWidth: 880 }}>
              <View class={compact() ? "gap-2 pb-2.5 border-b border-separator/70 min-w-0" : "gap-2.5 pb-3.5 border-b border-separator/70 min-w-0"}>
                <Text testID="forge-heading" role="header" class="font-bold text-foreground"
                  style={{ fontSize: compact() ? 17 : 21, userSelect: "text" }}>
                  {info().title}
                  <Text class="font-normal text-fg-muted">{" " + reference(repo, item)}</Text>
                </Text>
                <View class="flex-row flex-wrap items-center gap-2 min-w-0">
                  <StatusPill status={info().status} />
                  <Text class="text-[12.5px] font-semibold text-foreground shrink min-w-0 line-clamp-1">
                    {info().author || t("common.unknown")}
                  </Text>
                  <Text class="text-[12px] text-fg-muted line-clamp-1 shrink min-w-0" tooltip={tooltip(repo.host)}>
                    {repo.host}
                  </Text>
                  <Text class="text-[12px] text-fg-muted shrink-0" tooltip={tooltip(info().updated)}>
                    {age(info().updated)}
                  </Text>
                </View>
                <BranchAndStats item={info()} />
                <MetaPills item={info()} />
              </View>

              {item.kind === "pr" ? (
                <View class="flex-row items-center">
                  <InspectorPillSwitch testID="forge-sections" collapsed={narrow()} label={t("ext.forge.conversation")}
                    options={[
                      { value: "details", label: conversationLabel() },
                      { value: "changes", label: changesLabel() },
                    ] as const}
                    value={tab()} onChange={v => {
                      tab.set(v);
                      if (v === "changes" && patchData() == null) void loadPatch(false);
                    }} />
                </View>
              ) : null}

              {tab() === "details" ? (
                <View class="gap-4 min-w-0" testID="forge-overview">
                  {threadLoading() && !detailData() ? (
                    <Text testID="forge-detail-loading" class="text-[13px] text-fg-secondary">{t("common.loading")}</Text>
                  ) : null}
                  {detailError() ? (
                    <View class="gap-3 items-start" testID="forge-detail-error">
                      <Text class="text-[13px] text-destructive">{failure(detailError()!, repo)}</Text>
                      <Button label={t("common.retry")} onPress={() => void loadThread(true)} />
                    </View>
                  ) : null}
                  {detailData() ? (
                    <>
                      <CommentCard
                        author={info().author}
                        at={info().updated}
                        badge={{ label: t("ext.forge.author"), tone: "neutral" }}
                        body={detailData()!.body}
                        bodyTestID="forge-body"
                        emptyText={t("ext.forge.noBody")}
                        onLinkPress={openExternal}
                      />
                      <ChecksBanner item={info()} />
                      {discussionData() ? (
                        <Conversation data={discussionData()!} site={site} onLinkPress={openExternal} />
                      ) : discussionError() ? (
                        <View class="gap-2 items-start" testID="forge-thread-error">
                          <Text class="text-[12.5px] text-destructive">{failure(discussionError()!, repo)}</Text>
                          <Button size="sm" label={t("common.retry")} onPress={() => void loadThread(true)} />
                        </View>
                      ) : null}
                    </>
                  ) : null}
                </View>
              ) : (
                <View class="gap-3 min-w-0">
                  {patchLoading() ? <Text testID="forge-detail-loading" class="text-[13px] text-fg-secondary">{t("common.loading")}</Text> : null}
                  {patchError() ? (
                    <View class="gap-3 items-start" testID="forge-detail-error">
                      <Text class="text-[13px] text-destructive">{failure(patchError()!, repo)}</Text>
                      <Button label={t("common.retry")} onPress={() => void loadPatch(true)} />
                    </View>
                  ) : null}
                  {patchData() === "" ? <Text class="text-[13px] text-fg-muted">{t("ext.forge.emptyDiff")}</Text> : null}
                </View>
              )}
            </View>
          </Scroll>
        </View>
      )}
    </View>
  );
}
