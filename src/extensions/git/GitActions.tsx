import { cleanup, computed, signal, Text, View } from "nsh";
import { Button, PopupSelect, TextArea } from "../../ui";
import { t } from "../../state/i18n";
import type { GitSource, GitState } from "./model";
import type { Write } from "./actions";
import { commitDraftModel } from "../ai-rename/integration";
import { CommitDraft } from "./CommitDraftPanel";
import type { StagedSource } from "./commitDraft";

interface Props {
  state: GitState;
  source: GitSource;
  editing: (value: boolean) => void;
  compact?: boolean;
  write: (expected: GitState, action: Write) => void;
}

type Draft = {
  owner: GitSource;
  state: GitState;
  kind: "commit" | "amend";
  pending?: boolean;
  error?: string;
};

function CommitActions(props: Props) {
  const draft = signal<Draft | null>(null);
  cleanup(() => props.editing(false));
  // Keep the native multiline input mounted throughout editing and IME.
  const text = signal("");
  const reviewing = signal(false);
  const fullReview = () => !!props.compact && reviewing();
  const count = () => props.state.repo!.changes.filter((c) => c.area === "staged").length;
  const active = () => {
    const d = draft();
    return d && d.owner === props.source && d.state.repo?.guard === props.state.repo?.guard ? d : null;
  };
  const review = computed<StagedSource | null>(() => {
    const d = active();
    const repo = d?.state.repo;
    const guard = repo?.guard;
    const run = d?.owner.operate;
    // Never replace a hand-written message or an existing Amend message.
    if (!d || d.kind !== "commit" || !repo || !guard || !run || text() !== "") return null;
    const current = () => active() === d && !props.state.loading && !props.state.error && text() === "";
    return {
      changes: repo.changes, current,
      async validate() {
        if (!current()) return false;
        const fresh = await run({ kind: "snapshot" });
        return current() && fresh.guard === guard && fresh.root === repo.root && !fresh.error;
      },
      async review(path: string) {
        if (!current()) throw new Error("Stale draft");
        const result = await run({ kind: "review", guard, area: "staged", path });
        if (!current() || result.error || result.patch == null) throw new Error("Stale patch");
        return result.patch;
      },
    };
  });
  async function begin(kind: Draft["kind"]) {
    const state = props.state;
    const owner = props.source;
    const guard = state.repo?.guard;
    if (!owner.operate || !guard || state.loading) return;
    const start: Draft = { owner, state, kind, pending: kind === "amend" };
    text.set("");
    props.editing(true);
    draft.set(start);
    if (kind === "amend") {
      try {
        const result = await owner.operate({ kind: "message", guard });
        if (active() === start) {
          text.set(result.message ?? "");
          draft.set({ ...start, pending: false, error: result.error });
        }
      } catch {
        if (active() === start) draft.set({ ...start, pending: false, error: t("ext.git.couldNotReadCommit") });
      }
    }
  }
  function submit() {
    const d = active();
    if (!d || d.pending || d.error || !text().trim() || props.state.loading) return;
    // A background refresh is acceptable only for exactly the same guard.
    props.write(props.state, { kind: d.kind, message: text() });
  }
  const hasChanges = () => props.state.repo!.changes.length > 0;
  return (
    <If when={active() || hasChanges()}>
      <View class={props.compact
        ? "flex-1 min-h-0 gap-2 px-3 py-2"
        : "gap-2 px-3 py-2 border-t border-separator"} testID="git-commit-actions">
        {active() ? (
          <>
            <Text class="text-[12px] font-semibold text-foreground line-clamp-2">
              {active()!.kind === "amend" ? "Replace " + props.state.repo!.oid.slice(0, 8) + " · " : "Commit · "}
              {count() + " staged · " + props.source.host + " / " + props.state.repo!.branch}
            </Text>
            {active()!.kind === "amend" ? <Text class="text-[11px] text-status-blocked">{t("ext.git.amendWarning")}</Text> : null}
            {fullReview() ? null : active()!.error || active()!.pending
              ? <Text class="text-[12px] text-fg-secondary">{active()!.error ?? t("ext.git.readingCommit")}</Text>
              : <TextArea testID="git-message" label={t("ext.git.commitMessage")} placeholder={t("ext.git.commitMessage")} height={64} mono={false}
                  value={text()} onChange={(value) => text.set(value)} />}
            {review() && commitDraftModel() ? (
              <CommitDraft source={review()!} model={commitDraftModel()!} full={fullReview()} onOpen={reviewing.set}
                apply={(subject) => { if (review()?.current()) text.set(subject); }} />
            ) : null}
            {fullReview() ? null : <View class="flex-row justify-end gap-2">
              <Button testID="git-cancel" label={t("common.cancel")} variant="quiet" onPress={() => { draft.set(null); props.editing(false); }} />
              <Button testID="git-confirm" label={active()!.kind === "amend" ? t("ext.git.amend") : t("ext.git.commit")}
                variant={active()!.kind === "amend" ? "destructive" : "primary"}
                disabled={!!active()!.error || !text().trim() || !!active()!.pending} onPress={submit} />
            </View>}
          </>
        ) : (
          <View class="flex-row items-center justify-end gap-2">
            {!count() ? (
              <Text class="flex-1 text-[11px] text-fg-muted line-clamp-1">{t("ext.git.stageToCommit")}</Text>
            ) : null}
            {props.state.repo!.oid !== "(initial)" ? (
              <Button testID="git-amend" label={t("ext.git.amendEllipsis")} size="sm" variant="quiet" onPress={() => void begin("amend")} />
            ) : null}
            <Button testID="git-commit" label={t("ext.git.commitCount", { count: count() })} size="sm" variant={count() ? "primary" : "quiet"}
              disabled={!count()} onPress={() => void begin("commit")} />
          </View>
        )}
      </View>
    </If>
  );
}

function FileActions(props: Props) {
  const choice = signal<{ state: GitState; index: number } | null>(null);
  const selected = () => choice()?.state === props.state ? choice()!.index : 0;
  const staged = () => {
    const item = props.state.selection;
    return item && "area" in item && item.area === "staged";
  };
  const ranges = () => props.state.review?.hunks ?? [];
  return (
    <View class="px-3 py-2 gap-1 border-t border-separator" testID="git-file-actions">
      {ranges().length ? (
        <View class="flex-row items-center justify-between gap-1">
          <View class="flex-1 overflow-hidden">
            <PopupSelect testID="git-hunk-choice" label={t("ext.git.hunkRange")} value={String(selected())}
              options={ranges().map((range, i) => ({ value: String(i), label: range }))}
              onChange={(i) => choice.set({ state: props.state, index: Number(i) })} />
          </View>
          <Button testID="git-stage-hunk" label={t("ext.git.stageHunk")} size="sm"
            onPress={() => props.write(props.state, { kind: "hunk", hunk: selected() })} />
        </View>
      ) : null}
      <Button testID="git-stage-file" label={staged() ? t("ext.git.unstageFile") : t("ext.git.stageFile")} variant="tinted"
        onPress={() => props.write(props.state, { kind: staged() ? "unstage" : "stage" })} />
    </View>
  );
}

export function GitActions(props: Props) {
  const reason = () => props.state.loading === "write" ? t("ext.git.applyingChange") : props.state.notice ?? props.state.readOnly;
  return (
    <>
      {reason() ? (
        <Text class="px-3 py-2 text-[11px] text-fg-secondary line-clamp-3" testID="git-write-note">{reason()}</Text>
      ) : props.state.loading || !props.state.repo?.guard || props.state.error ? null
        : props.state.review ? <FileActions state={props.state} source={props.source} editing={props.editing} write={props.write} />
        : !props.state.selection && !props.state.repo.changes.some((c) => c.area === "conflict")
          ? <CommitActions compact={props.compact} state={props.state} source={props.source} editing={props.editing} write={props.write} /> : null}
    </>
  );
}
