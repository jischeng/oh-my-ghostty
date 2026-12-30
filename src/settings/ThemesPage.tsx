// Settings ▸ Themes: a row of tiles per appearance (the default, on
// Omarchy the system's theme, which follows `omarchy theme set` and so sits
// in both rows, then the person's own and the built-ins), each drawn in the theme's own colours
// with Rex's accent ring on the one in use; "⊕ New" in each header opens
// the theme editor, a right click on a tile edits, duplicates or deletes
// it, and "Import Theme" reads a Ghostty or iTerm theme file.

import { Picker, Text, View } from "nsh";
import { AlertDialog } from "nsh/base";
import { Menu } from "nsh/desktop";
import { appearance, omarchyTheme } from "../state/appearance";
import { addImportedTheme, deleteCustomTheme, duplicateTheme, editTheme, newTheme, savedThemes } from "../state/customThemes";
import { setSetting, settings } from "../state/settings";
import { t } from "../state/i18n";
import { builtInThemes, type TerminalTheme } from "../state/themes";
import { parseThemesFromFile, ThemeImportError } from "../state/themeImport";
import { showToast } from "../state/toasts";
import { Button, Card, CardRule, Row, Section, SectionHeader, ThemeArt, Tile, TileCaption, WheelScroll } from "../ui";
import { ThemeEditor } from "./ThemeEditor";

const DEFAULT_ID = { light: "merino-light", dark: "merino-dark" } as const;

async function confirmDelete(t_: TerminalTheme) {
  const { action } = await AlertDialog.show({
    title: t("settings.themes.deleteTitle", { name: t_.name }),
    description: t("settings.themes.deleteDesc"),
    actions: [
      { id: "cancel", label: t("common.cancel"), role: "cancel" },
      { id: "delete", label: t("common.delete"), role: "destructive" },
    ],
  });
  if (action === "delete") deleteCustomTheme(t_.id);
}

function tileMenu(t_: TerminalTheme, at: { x: number; y: number }) {
  return Menu.popup(
    t_.builtIn
      ? [{ label: t("settings.themes.duplicate"), onSelect: () => duplicateTheme(t_) }]
      : [
          { label: t("settings.themes.edit"), onSelect: () => editTheme(t_.id) },
          { label: t("settings.themes.duplicate"), onSelect: () => duplicateTheme(t_) },
          { type: "separator" },
          { label: t("settings.themes.deleteEllipsis"), onSelect: () => void confirmDelete(t_) },
        ],
    at,
  );
}

function ThemeTile(props: { theme: TerminalTheme; mode: "light" | "dark" }) {
  const current = () => (props.mode === "dark" ? settings().darkTheme : settings().lightTheme);
  return (
    <View testID={`theme-tile-${props.theme.id}`} onContextMenu={(e) => void tileMenu(props.theme, e.pagePosition)}>
      <Tile
        width={112}
        height={68}
        edge={props.theme.appearance === "light" ? "light" : "dark"}
        selected={current() === props.theme.id}
        label={props.theme.name}
        onPress={() => setSetting(props.mode === "dark" ? "darkTheme" : "lightTheme", props.theme.id)}
      >
        <ThemeArt theme={props.theme} inverse={props.theme.id === DEFAULT_ID[props.mode]} />
      </Tile>
    </View>
  );
}

function TileGroup(props: { caption: string; themes: TerminalTheme[]; mode: "light" | "dark" }) {
  return (
    <View class="gap-1">
      <View class="px-1">
        <TileCaption text={props.caption} />
      </View>
      <View class="flex-row">
        {props.themes.map((t) => (
          <ThemeTile theme={t} mode={props.mode} />
        ))}
      </View>
    </View>
  );
}

function ThemeRow(props: { mode: "light" | "dark" }) {
  const of = (list: TerminalTheme[]) => list.filter((t) => t.appearance === props.mode);
  const defaults = () => builtInThemes.filter((t) => t.id === DEFAULT_ID[props.mode]);
  const custom = () => of(savedThemes());
  const builtIns = () => of(builtInThemes).filter((t) => t.id !== DEFAULT_ID[props.mode]);
  return (
    <WheelScroll class="pt-2.5 pb-2" contentClass="gap-2.5" testID={`theme-row-${props.mode}`}>
      {omarchyTheme() ? (
        <>
          <TileGroup caption={t("settings.themes.system")} themes={[omarchyTheme()!]} mode={props.mode} />
          <CardRule vertical />
        </>
      ) : null}
      <TileGroup caption={t("settings.themes.default")} themes={defaults()} mode={props.mode} />
      <CardRule vertical />
      {custom().length > 0 ? (
        <>
          <TileGroup caption={t("settings.themes.custom")} themes={custom()} mode={props.mode} />
          <CardRule vertical />
        </>
      ) : null}
      <TileGroup caption={t("settings.themes.builtIn")} themes={builtIns()} mode={props.mode} />
    </WheelScroll>
  );
}

function NewButton(props: { mode: "light" | "dark" }) {
  return (
    <Button
      testID={`theme-new-${props.mode}`}
      variant="link"
      icon="circlePlus"
      label={t("settings.themes.new")}
      tooltip={props.mode === "dark" ? t("settings.themes.newDark") : t("settings.themes.newLight")}
      onPress={() => newTheme(props.mode)}
    />
  );
}

/** Picks theme files and adds each that reads as one or more themes. */
export async function importThemes() {
  let files;
  try {
    files = await Picker.pickFiles({ multiple: true, limit: 20, maxSize: 5 * 1024 * 1024 });
  } catch {
    showToast({ kind: "error", title: t("settings.themes.pickerError") });
    return;
  }
  for (const f of files) {
    if (f.status !== "read" || !f.file) {
      showToast({ kind: "error", title: t("settings.themes.importFailedTitle", { name: f.name }), body: t("settings.themes.tooLarge") });
      continue;
    }
    try {
      const parsed = parseThemesFromFile(f.name, await f.file.text());
      const added = parsed.map((theme) => addImportedTheme(theme));
      if (added.length === 1) {
        const theme = added[0];
        showToast({ kind: "success", title: t("settings.themes.importedOne", { name: theme.name }), body: theme.appearance === "dark" ? t("settings.themes.addedToDark") : t("settings.themes.addedToLight") });
      } else {
        showToast({ kind: "success", title: t("settings.themes.importedMany", { count: added.length }), body: t("settings.themes.loadedFrom", { name: f.name }) });
      }
    } catch (e) {
      showToast({
        kind: "error",
        title: t("settings.themes.importFailedTitle", { name: f.name }),
        body: e instanceof ThemeImportError ? e.message : t("settings.themes.notATheme"),
      });
    }
  }
}

export function ThemesPage() {
  return (
    <View testID="page-themes">
      <Section>
        <SectionHeader title={t("settings.themes.lightMode")} suffix={appearance() === "light" ? t("settings.themes.activeSuffix") : undefined} trailing={<NewButton mode="light" />} />
        <Card>
          <ThemeRow mode="light" />
        </Card>
      </Section>
      <Section>
        <SectionHeader title={t("settings.themes.darkMode")} suffix={appearance() === "dark" ? t("settings.themes.activeSuffix") : undefined} trailing={<NewButton mode="dark" />} />
        <Card>
          <ThemeRow mode="dark" />
        </Card>
      </Section>
      <Section title={t("settings.themes.importSection")}>
        <Card>
          <Row
            first
            label={t("settings.themes.importLabel")}
            description={t("settings.themes.importDesc")}
            control={<Button testID="theme-import" label={t("settings.themes.importButton")} onPress={() => void importThemes()} />}
          />
        </Card>
      </Section>
      <ThemeEditor />
    </View>
  );
}
