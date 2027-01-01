import { mount, View } from "nsh";
import { MarkdownBlock } from "../src/ui/markdown";

const body = [
  "<!-- private template hint -->", "",
  "## Review", "",
  "<details open>", "<summary><strong>One follow-up</strong></summary>", "",
  '- <picture><source srcset="https://images.invalid/tracker"><img alt="Minor" src="https://images.invalid/badge"></picture> Update docs',
  "", "</details>", "",
  '<a href="file:///private/token">Local link</a> [Website](https://links.invalid/out)',
  "", "![Photo](https://images.invalid/photo)", "", '<img src="file:///private/test.png" alt="Diagram">',
  "", "<script>do_not_run()</script>", "",
  '~~~html', '<details>example code</details>', '~~~',
].join("\n");

mount(() => (
  <View class="p-4">
    <MarkdownBlock testID="review" text={body} />
  </View>
));
