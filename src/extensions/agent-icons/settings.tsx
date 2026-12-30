// The gallery always previews the contributed pack, even if another is active.
import { Text, View } from "nsh";
import { agentNames, currentAgentIcons, type AgentKind } from "../../state/agentIcons";
import { setSetting } from "../../state/settings";
import { Button, Card, ProgramGlyph, Row, Section, Value } from "../../ui";
import { classicAgentIcons } from "./classic";

const marks = (Object.keys(classicAgentIcons.marks) as AgentKind[]).filter(id => id !== "qodercn");

export function ClassicIconSettings() {
  const selected = () => currentAgentIcons().id === classicAgentIcons.id;
  return (
    <View testID="page-classic-agent-icons">
      <Section title="Agent icons" footnote="Change the icon theme and split layout independently in Interface › Customize tabs.">
        <Card>
          <Row first label="Active theme" control={
            <View class="flex-row items-center gap-2">
              <Value text={currentAgentIcons().label} />
              {selected() ? null : <Button testID="use-classic-icons" label="Use OMG Classic"
                onPress={() => setSetting("agentIconTheme", classicAgentIcons.id)} />}
            </View>
          } />
        </Card>
      </Section>
      <Section title="Included logos" footnote="Qoder and Qoder CN share one logo. Agents without a classic logo, including Gemini, keep the Nex icon.">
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
