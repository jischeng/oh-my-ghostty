// The theme editor sheet (Themes ▸ ⊕ New, or Edit… on a custom theme):
// the name, the appearance the background puts it in, and the colours —
// Terminal (Background, Text, Cursor, Cursor Text, Selection, Selected
// Text), ANSI Standard and ANSI Bright — each a swatch that opens a colour
// picker. "Preview" shows the theme being edited in the terminals while the
// sheet is open. Revert... goes back to the colours it opened with; Cancel
// drops the changes; Save & Apply saves the theme and uses it for its
// appearance.
//
// Rex's "Extended Palette" (the 256-colour cube and grey ramp) is left out:
// the terminal renderer takes 16 ANSI colours only, so its controls would
// do nothing.

import { cleanup, effect, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import { AlertDialog, Dialog } from "nsh/base";
import { closeThemeEditor, saveCustomTheme, setDraftPreview, themeEditor, type ThemeEditorState } from "../state/customThemes";
import { setSetting } from "../state/settings";
import { t } from "../state/i18n";
import type { TerminalTheme } from "../state/themes";
import { appearanceFor } from "../state/themeImport";
import { Button, ColorSwatchButton, Icon, IconBadge, shadow, Switch, TextField } from "../ui";

type ColorKey = "background" | "foreground" | "cursor" | "cursorText" | "selection" | "selectionText";

/** The Terminal swatches, in pairs as Rex groups them. */
const terminalPairs = (): { key: ColorKey; label: string }[][] => [
  [
    { key: "background", label: t("settings.themes.editor.background") },
    { key: "foreground", label: t("settings.themes.editor.text") },
  ],
  [
    { key: "cursor", label: t("settings.themes.editor.cursor") },
    { key: "cursorText", label: t("settings.themes.editor.cursorText") },
  ],
  [
    { key: "selection", label: t("settings.themes.editor.selection") },
    { key: "selectionText", label: t("settings.themes.editor.selectedText") },
  ],
];

const ansiNames = () => [
  t("settings.themes.editor.ansiBlack"),
  t("settings.themes.editor.ansiRed"),
  t("settings.themes.editor.ansiGreen"),
  t("settings.themes.editor.ansiYellow"),
  t("settings.themes.editor.ansiBlue"),
  t("settings.themes.editor.ansiMagenta"),
  t("settings.themes.editor.ansiCyan"),
  t("settings.themes.editor.ansiWhite"),
];

function sameColors(a: TerminalTheme, b: TerminalTheme): boolean {
  return (
    a.name === b.name &&
    a.background === b.background &&
    a.foreground === b.foreground &&
    a.cursor === b.cursor &&
    a.cursorText === b.cursorText &&
    a.selection === b.selection &&
    a.selectionText === b.selectionText &&
    a.ansi.every((c, i) => c === b.ansi[i])
  );
}

function GroupTitle(props: { text: string }) {
  return (
    <Text role="header" class="text-[12px] font-bold text-foreground">
      {props.text}
    </Text>
  );
}

function AnsiRow(props: { title: string; offset: number; theme: TerminalTheme; onChange: (index: number, hex: string) => void }) {
  return (
    <View class="gap-1.5">
      <GroupTitle text={props.title} />
      <View class="flex-row gap-1.5">
        {ansiNames().map((name, i) => (
          <ColorSwatchButton
            testID={`swatch-ansi-${props.offset + i}`}
            group={props.title}
            label={name}
            width={64}
            value={props.theme.ansi[props.offset + i]}
            onChange={(hex) => props.onChange(props.offset + i, hex)}
          />
        ))}
      </View>
    </View>
  );
}

function EditorSheet(props: { state: ThemeEditorState }) {
  const original = untracked(() => props.state.theme);
  const isNew = untracked(() => props.state.isNew);
  const draft = signal<TerminalTheme>({ ...original, ansi: [...original.ansi] });
  const preview = signal(true);

  const mode = () => appearanceFor(draft().background);
  const dirty = () => !sameColors(draft(), original);
  const canSave = () => draft().name.trim().length > 0;

  // Preview: the draft in the terminals while the sheet is open.
  effect(() => {
    const t = draft();
    if (preview()) setDraftPreview(t);
    else setDraftPreview(null);
  });
  cleanup(() => setDraftPreview(null));

  // Editing any terminal colour invalidates precomputed Rex chrome tokens so
  // the preview and saved theme derive chrome from the edited palette.
  const setColor = (key: ColorKey, hex: string) => draft.update((t) => ({ ...t, [key]: hex, tokens: undefined }));
  const setAnsi = (index: number, hex: string) =>
    draft.update((t) => ({ ...t, ansi: t.ansi.map((c, i) => (i === index ? hex : c)), tokens: undefined }));

  const save = () => {
    if (!canSave()) return;
    const t = saveCustomTheme({ ...draft(), name: draft().name.trim() });
    setSetting(t.appearance === "dark" ? "darkTheme" : "lightTheme", t.id);
    closeThemeEditor();
  };

  const revert = async () => {
    const { action } = await AlertDialog.show({
      title: isNew ? t("settings.themes.editor.revertNewTitle") : t("settings.themes.editor.revertExistingTitle", { name: original.name }),
      description: t("settings.themes.editor.revertDesc"),
      actions: [
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
        { id: "revert", label: t("common.revert"), role: "destructive" },
      ],
    });
    if (action === "revert") draft.set({ ...original, ansi: [...original.ansi] });
  };

  return (
    <Dialog
      testID="theme-editor"
      open
      animation="fade"
      accessibilityLabel={isNew ? t("settings.themes.editor.newTitle") : t("settings.themes.editor.editTitle", { name: original.name })}
      closeOnBackdropPress={false}
      onOpenChange={(e) => {
        if (!e.open) closeThemeEditor();
      }}
      backdropClass="bg-scrim"
      class="m-auto w-[613px] max-w-full rounded-[16px] border border-chrome-border bg-settings-detail overflow-hidden"
      style={{ boxShadow: shadow.panel, maxHeight: Math.max(360, windowSize().height - 48) }}
    >
      {/* Header: the palette glyph, the name, the appearance badge. */}
      <View class="h-16 flex-row items-center gap-3 px-4 border-b border-separator">
        <View class="w-8 h-8 items-center justify-center">
          <Icon name="palette" size={28} tone="foreground" />
          <View class="absolute right-[-2px] top-[-1px] w-3.5 h-3.5 rounded-full bg-foreground items-center justify-center">
            <Icon name="plus" size={10} tone="settings-detail" />
          </View>
        </View>
        <TextField
          testID="theme-name"
          label={t("settings.themes.editor.themeName")}
          large
          autoFocus
          width={264}
          value={draft().name}
          onChange={(v) => draft.update((t_) => ({ ...t_, name: v }))}
          onSubmit={save}
        />
        <View class="flex-1" />
        <IconBadge icon={mode() === "dark" ? "moon" : "sun"} label={mode() === "dark" ? t("settings.themes.editor.darkTheme") : t("settings.themes.editor.lightTheme")} />
      </View>

      {/* Body: the colours. */}
      <Scroll class="shrink">
        <View class="px-5 pt-4 pb-5 gap-2">
          <View class="flex-row items-center px-2.5 h-7">
            <Text role="header" class="flex-1 text-[13px] font-bold text-foreground">
              {t("settings.themes.editor.colors")}
            </Text>
            <View class="flex-row items-center gap-2">
              <Text class="text-[13px] text-foreground">{t("settings.themes.editor.preview")}</Text>
              <Switch testID="theme-preview" label={t("settings.themes.editor.preview")} checked={preview()} onChange={(v) => preview.set(v)} />
            </View>
          </View>
          <View class="rounded-(--radius-card) bg-card p-2.5 gap-3.5">
            <View class="gap-1.5">
              <GroupTitle text={t("settings.themes.editor.terminal")} />
              <View class="flex-row gap-5">
                {terminalPairs().map((pair) => (
                  <View class="flex-row gap-[7px]">
                    {pair.map((c) => (
                      <ColorSwatchButton
                        testID={`swatch-${c.key}`}
                        label={c.label}
                        width={82}
                        value={draft()[c.key]}
                        onChange={(hex) => setColor(c.key, hex)}
                      />
                    ))}
                  </View>
                ))}
              </View>
            </View>
            <AnsiRow title={t("settings.themes.editor.ansiStandard")} offset={0} theme={draft()} onChange={setAnsi} />
            <AnsiRow title={t("settings.themes.editor.ansiBright")} offset={8} theme={draft()} onChange={setAnsi} />
          </View>
        </View>
      </Scroll>

      {/* Footer: Revert... on the left, Cancel and Save & Apply on the right. */}
      <View class="h-[62px] flex-row items-center gap-2.5 px-4 border-t border-separator">
        <Button testID="theme-revert" label={t("settings.themes.editor.revertEllipsis")} variant="tinted" size="lg" disabled={!dirty()} onPress={() => void revert()} />
        <View class="flex-1" />
        <Button testID="theme-cancel" label={t("common.cancel")} variant="tinted" size="lg" onPress={closeThemeEditor} />
        <Button testID="theme-save" label={t("settings.themes.editor.saveApply")} variant="primary" size="lg" disabled={!canSave()} onPress={save} />
      </View>
    </Dialog>
  );
}

/** The sheet, while `themeEditor` holds a theme. */
export function ThemeEditor() {
  return <If when={themeEditor()}>{(s) => <EditorSheet state={s()} />}</If>;
}
