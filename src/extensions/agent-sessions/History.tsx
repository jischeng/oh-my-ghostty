import { cleanup, computed, List, Text, View, type InputRef } from "nsh";
import { Button, Icon, IconButton, PanelSearch, Pressable } from "../../ui";
import { filterHistory } from "./model";
import { idle, type Session } from "./session";

export function History(props: { chat: Session; query: string; change: (value: string) => void; focused: boolean }) {
  const chat = props.chat;
  const items = computed(() => filterHistory(chat.state().history ?? [], props.query));
  const hasQuery = () => !!props.query.trim();
  let search: InputRef | undefined;
  let live = true;
  cleanup(() => { live = false; });

  async function more() {
    await chat.history(true);
    if (live && props.focused && hasQuery()) search?.focus();
  }

  const submit = () => {
    const results = items();
    if (hasQuery() && props.focused && results.length === 1 && idle(chat.state().phase)) {
      void chat.load(results[0]);
    }
  };

  return (
    <View class="flex-1 gap-2.5 py-3" testID="agent-history">
      <View class="flex-row items-center gap-2">
        <Text class="flex-1 text-[13px] font-semibold text-foreground">Sessions in this folder</Text>
        <IconButton icon="close" label="Back to conversation" testID="agent-history-back" onPress={() => chat.closeHistory()} />
      </View>
      <PanelSearch
        testID="agent-history-search"
        ref={r => { search = r; }}
        placeholder="Search by title, ID or date"
        value={props.query}
        autoFocus={props.focused}
        onChange={props.change}
        onSubmit={submit}
        trailing={hasQuery() ? (
          <View class="flex-row items-center gap-1">
            <Text testID="agent-history-count" class="text-[11px] text-fg-secondary" style={{ fontVariant: ["tabular-nums"] }}>
              {String(items().length)}
            </Text>
            <IconButton
              testID="agent-history-clear"
              label="Clear search"
              icon="close"
              variant="plain"
              onPress={() => props.change("")}
            />
          </View>
        ) : undefined}
      />
      {!items().length ? (
        <Text testID="agent-history-empty" class="text-[12px] text-fg-secondary py-2">
          {hasQuery()
            ? (chat.state().cursor ? "No matches in the loaded sessions." : "No matching session.")
            : "No sessions in this folder."}
        </Text>
      ) : null}
      <List class="flex-1" each={items()} keyExtractor={item => item.id} estimatedItemSize={42}>
        {(item, i) => (
          <Pressable
            testID={"agent-resume-" + i()}
            label={item().title}
            onPress={() => void chat.load(item())}
            class="flex-row items-center h-10 gap-2.5 px-2.5 hover:bg-tab-hover rounded-[8px]"
          >
            <Icon name="history" tone="fg-muted" size={13} />
            <Text class="flex-1 line-clamp-1 text-[13px] text-foreground">{item().title}</Text>
            <Text class="text-[11px] text-fg-muted" style={{ fontVariant: ["tabular-nums"] }}>
              {item().updated.slice(0, 10)}
            </Text>
            <Icon name="chevronRight" size={12} tone="fg-muted" />
          </Pressable>
        )}
      </List>
      {chat.state().cursor ? (
        <Button
          testID="agent-history-more"
          label="Load more"
          variant="quiet"
          disabled={chat.state().phase === "listing"}
          onPress={() => void more()}
        />
      ) : null}
    </View>
  );
}
