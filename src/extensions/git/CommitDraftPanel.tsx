import { cleanup, effect, linkedSignal, Scroll, Text, View } from "nsh";
import { Button } from "../../ui";
import { prepareDraft, requestDraft, type DraftModel, type DraftPreview, type StagedSource } from "./commitDraft";

type Step =
  | { kind: "reading" | "sending" }
  | { kind: "review"; preview: DraftPreview }
  | { kind: "error"; message: string };

/** Mount once for one open, empty Commit editor. The caller owns its text;
 * no model completion may replace typing that started while waiting. */
export function CommitDraft(props: {
  source: StagedSource;
  full: boolean;
  onOpen: (open: boolean) => void;
  model: DraftModel;
  apply: (subject: string) => void;
}) {
  const step = linkedSignal<Step | null>(() => {
    props.source;
    props.model;
    return null;
  });
  let request: AbortController | null = null;
  function cancel() {
    request?.abort();
    request = null;
    step.set(null);
    props.onOpen(false);
  }
  effect(() => {
    props.model;
    props.source;
    cleanup(() => {
      request?.abort();
      request = null;
      props.onOpen(false);
    });
  });

  async function review() {
    if (request) return;
    const controller = request = new AbortController();
    props.onOpen(true);
    step.set({ kind: "reading" });
    try {
      const preview = await prepareDraft(props.source, () => !controller.signal.aborted && props.model.current());
      if (controller.signal.aborted) return;
      step.set({ kind: "review", preview });
    } catch {
      if (!controller.signal.aborted) step.set({ kind: "error", message: "No staged text available. Refresh Git and review your changes." });
    }
  }

  async function send() {
    const state = step();
    const controller = request;
    const model = props.model;
    const source = props.source;
    if (!controller || state?.kind !== "review") return;
    step.set({ kind: "sending" });
    try {
      const subject = await requestDraft(source, model, state.preview, controller.signal);
      if (controller.signal.aborted || source !== props.source || model !== props.model || !source.current()) return;
      cancel();
      props.apply(subject);
    } catch {
      // Provider messages can contain echoed source, paths and credentials.
      if (!controller.signal.aborted) step.set({ kind: "error", message: "No draft applied. Check Git and your model settings." });
    }
  }

  return (
    <View class={props.full ? "flex-1 min-h-0 gap-1" : "gap-1"} testID="commit-draft">
      <If when={step()} else={
        <View class="flex-row">
          <Button size="sm" variant="quiet" testID="commit-draft-preview" label="Preview AI draft…" onPress={() => void review()} />
        </View>
      }>
        {(state) => (
          <>
            {state().kind === "review" ? (
              <Scroll class={props.full
                ? "flex-1 min-h-0 rounded-(--radius-field) bg-field px-2 py-1"
                : "rounded-(--radius-field) bg-field px-2 py-1"}
                style={props.full ? undefined : { height: 110 }} testID="commit-draft-excerpt">
                <Text class="text-[11px] text-fg-secondary">{props.model.destination}</Text>
                <Text class="text-[11px] font-mono text-foreground">{previewText(state())}</Text>
              </Scroll>
            ) : null}
            <Text testID="commit-draft-status" class="text-[11px] text-fg-secondary">{message(state())}</Text>
            <View class="flex-row justify-end gap-2">
              <Button size="sm" variant="quiet" testID="commit-draft-cancel" label="Dismiss" onPress={cancel} />
              {state().kind === "review" ? (
                <Button size="sm" testID="commit-draft-send" label="Send excerpt" variant="tinted" onPress={() => void send()} />
              ) : null}
            </View>
          </>
        )}
      </If>
    </View>
  );
}

function previewText(step: Step) {
  return step.kind === "review" ? step.preview.text : "";
}

function message(step: Step) {
  if (step.kind === "error") return step.message;
  if (step.kind === "reading") return "Reading the index…";
  if (step.kind === "sending") return "Generating a draft…";
  if (step.kind === "review") {
    const preview = step.preview;
    return preview.included + " of " + preview.total + " staged files · Filtered excerpt" +
      (preview.truncated ? " (shortened)" : "") + ". Check for secrets. This request may incur charges.";
  }
  return "";
}
