# OMG Classic Icons

OMG Classic 是一个随应用打包的图标资源插件。它注册来自 OMG 0.x 的 20 份 SVG，覆盖 21 个 Agent 标识。Qoder 和 Qoder CN 使用同一个图形。Gemini 沿用 Nex 的内置图标。插件不读终端输出、不安装 Hook、不执行命令，也不连接网络。

## 使用

- 在 **Settings → Plugins → Built-in → OMG Classic Icons** 旁打开齿轮，预览整套图标。停用插件会回到 Nex，重新启用时恢复之前选中的主题。
- 在 **Settings → Interface → Customize tabs** 的 **Agent icons** 中选择 **OMG Classic** 或 **Nex**。也可以用命令面板中的 **Tab Icon Settings…** 直接进入。选择同时作用于标签、分屏标题、Activity 和 Agent Quota。主题不覆盖的程序使用宿主默认图标。
- **Split icons** 单独控制多个窗格的显示方式。默认 **Pane layout** 保留分屏方向、嵌套和顺序，先给每个图标留出最小尺寸，再按分屏比例分配余量。当前窗格有底色，切换焦点不会重新排序。**Stacked** 保留原有的 1–3 层堆叠。升级时，曾手动选择 1 或 2 层的配置继续使用堆叠。
- 布局预览只读 Tab 的分屏树，不改动分屏、均分或缩放。过密或聚焦浮动窗格时显示当前程序及其余数量。悬停查看程序、焦点和允许显示的活动状态。受管 SSH 保留远端标识，OSC 标题仅用于展示。

## 增加一套主题

为可信的内置扩展准备使用 `currentColor` 的本地 SVG，参照 [classic.ts](classic.ts) 用稳定 ID 和现有 Agent 标识定义 [AgentIconTheme](../../state/agentIcons.ts)。在 [builtins.tsx](../builtins.tsx) 对应扩展的 `agentIcons` 字段列出要提供的主题。宿主注册资源后，随扩展启停更新可用主题，一个扩展可以包含多套主题。

```ts
import type { AgentIconTheme } from "../../state/agentIcons";
import codex from "./classic/openai.svg";

export const example: AgentIconTheme = {
  id: "example",
  label: "Example",
  marks: { codex },
};

// 在对应的 BuiltIn 声明中设置 agentIcons: [example]。
```

主题不需要修改分屏、拖动或标题组件。宿主负责识别、颜色、焦点和降级。保留 ID `nex` 和其他主题的 ID 不能重复注册。此接口只面向随应用编译的可信扩展，Lua 插件不能注入 UI 或任意图片路径。

## 来源和验证

来自 OMG 0.x 提交 `e74d541d4800d96e361f69d3b6178b7daba0296d` 的 `macos/Assets.xcassets/Agent*.imageset`，按各自的 `Agent*Manifest.dataset` 选择模板图形。Codex 对应 OpenAI，Crush、Droid、Hermes、Reasonix 使用 Glyph。OMP 的固定填充转为 `currentColor`，保持原有几何。详见[第三方声明](../../../THIRD_PARTY_NOTICES.md)与[许可](LICENSE)。

```sh
omg-dev test-headless tests/icon-stack.test.tsx tests/agent-icons.test.tsx tests/agent-icons-app.test.tsx
omg-dev test-gui scripts/cloud/agent-icons.test.tsx
```

GUI 用真实 PTY 写入测试用的 OSC 标题和状态，截图位于 `.nsh/agent-icons-*.png`。不需要登录厂商服务。
