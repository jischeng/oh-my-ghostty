// The gallery always previews the contributed pack, even if another is active.
import { Text, View } from "nsh";
import { agentNames, currentAgentIcons, type AgentKind } from "../../state/agentIcons";
import { setSetting } from "../../state/settings";
import { t } from "../../state/i18n";
import { Button, Card, ProgramGlyph, Row, Section, Value } from "../../ui";
import { classicAgentIcons } from "./classic";

const marks = (Object.keys(classicAgentIcons.marks) as AgentKind[]).filter(id => id !== "qodercn");

export function ClassicIconSettings() {
  const selected = () => currentAgentIcons().id === classicAgentIcons.id;
  return (
    <View testID="page-classic-agent-icons">
      <Section title={t("ext.agentIcons.section")} footnote={t("ext.agentIcons.footnote")}>
        <Card>
          <Row first label={t("ext.agentIcons.activeTheme")} control={
            <View class="flex-row items-center gap-2">
              <Value text={currentAgentIcons().label} />
              {selected() ? null : <Button testID="use-classic-icons" label={t("ext.agentIcons.useClassic")}
                onPress={() => setSetting("agentIconTheme", classicAgentIcons.id)} />}
            </View>
          } />
        </Card>
      </Section>
      <Section title={t("ext.agentIcons.includedLogos")} footnote={t("ext.agentIcons.includedFootnote")}>
        <Card class="py-1.5">
          <View class="flex-row flex-wrap">
            {marks.map(id => (
              <View class="flex-row items-center gap-2 h-9 pl-1" style={{ width: "33.33%" }}>
                <ProgramGlyph kind={id} theme={classicAgentIcons} size={19} />
                <Text class="text-[12px] text-foreground">{id === "qoder" ? "Qoder / CN" : agentNames[id]}</Text>
              </View>
            ))}
          </View>
        </Card>
      </Section>
    </View>
  );
}
