import { expect, test } from "nsh/test";
import { createQuickInputController } from "../src/extensions/quick-input/controller";
import { createMockPane, createMockQuickInputHost } from "../src/extensions/quick-input/hostAdapter";
import { QUICK_INPUT_STORAGE_KEY } from "../src/extensions/quick-input/types";

const location = { Ssh: { host: "build", session: "627eb523-0219-4162-8255-41e49bf71a25" } };
const opts = { historyScope: "pane", shareByDirectory: false, autoDeliveryEnabled: true } as const;

async function archive() {
  const host = createMockQuickInputHost({
    initialPanes: [createMockPane({ paneId: 7, location, contextGeneration: "old" })],
  });
  const ctrl = createQuickInputController(host, opts);
  await ctrl.enable();
  ctrl.open();
  ctrl.setDraftText("review changes");
  await ctrl.sendNow();
  ctrl.setDraftText("first");
  const id = ctrl.enqueue()!.id;
  ctrl.setDraftText("second");
  ctrl.enqueue();
  ctrl.setDraftText("尚未提交的草稿");
  await ctrl.flushPersistence();
  const initialStorage = host.getStorageSnapshot();
  ctrl.dispose();
  return { id, initialStorage };
}

test("an SSH restart keeps drafts and history, and waits for confirmation before sending", async () => {
  const { id, initialStorage } = await archive();
  const host = createMockQuickInputHost({
    initialStorage, initialPanes: [createMockPane({ paneId: 7, location, contextGeneration: "fresh", serverGeneration: 2 })],
  });
  const ctrl = createQuickInputController(host, opts);
  await ctrl.enable();
  expect(ctrl.draftText()).toBe("尚未提交的草稿");
  expect(ctrl.historyResults().map(m => m.entry.text)).toContain("review changes");
  expect(ctrl.activeQueue().map(i => i.text)).toEqual(["first", "second"]);
  ctrl.resumeQueue();
  host.advanceTime(3000);
  expect((await ctrl.sendQueuedItemNow(id)).ok).toBe(false);
  host.updatePane(7, { connectionState: "Reconnecting" });
  ctrl.confirmRestoredQueue();
  expect(ctrl.activeQueue()[0].requiresConfirmation).toBe(true);
  host.updatePane(7, { connectionState: "Ready", isPasswordInput: true });
  ctrl.confirmRestoredQueue();
  expect(ctrl.activeQueue()[0].requiresConfirmation).toBe(true);
  host.updatePane(7, { isPasswordInput: false });
  ctrl.confirmRestoredQueue();
  expect(host.deliveries.length).toBe(0);
  expect((await ctrl.sendQueuedItemNow(id)).ok).toBe(true);
  expect(host.deliveries.map(d => d.text)).toEqual(["first"]);
  expect(host.deliveries[0].target.contextGeneration).toBe("fresh");
  expect(ctrl.activeQueue().map(i => i.text)).toEqual(["second"]);
  ctrl.dispose();
});

test("only the unique, focused original host and PTY can claim a queue after renumbering", async () => {
  const { id, initialStorage } = await archive();
  const host = createMockQuickInputHost({
    initialStorage, initialPanes: [
      createMockPane({ paneId: 7, location: "Local" }),
      createMockPane({ paneId: 8, location: { Ssh: { ...location.Ssh, host: "other" } } }),
      createMockPane({ paneId: 9, location: { Ssh: { ...location.Ssh, session: "other" } } }),
      createMockPane({ paneId: 10, location, contextGeneration: "fresh" }),
      createMockPane({ paneId: 11, location }),
    ],
  });
  const ctrl = createQuickInputController(host, opts);
  await ctrl.enable();
  for (const paneId of [7, 8, 9]) {
    host.setFocusedPane(paneId);
    expect(ctrl.draftText()).toBe("");
    expect(ctrl.historyResults().length).toBe(0);
    expect(ctrl.activeQueue().length).toBe(0);
    expect((await ctrl.sendQueuedItemNow(id)).ok).toBe(false);
  }
  host.setFocusedPane(10);
  ctrl.confirmRestoredQueue();
  expect(ctrl.activeQueue()[0].requiresConfirmation).toBe(true);
  host.removePane(11);
  expect((await ctrl.sendQueuedItemNow(id)).ok).toBe(false);
  ctrl.confirmRestoredQueue();
  expect(ctrl.activeQueue()[0].boundTarget.paneId).toBe(10);
  expect(host.deliveries.length).toBe(0);
  expect((await ctrl.sendQueuedItemNow(id)).ok).toBe(true);
  expect(host.deliveries[0].target.paneId).toBe(10);
  ctrl.dispose();
});

test("mismatched persisted routes are discarded without affecting valid siblings", async () => {
  const { initialStorage } = await archive();
  const state = JSON.parse(initialStorage[QUICK_INPUT_STORAGE_KEY]);
  const key = Object.keys(state.queues)[0];
  state.queues[key][0].boundTarget.location.Ssh.host = "other";
  initialStorage[QUICK_INPUT_STORAGE_KEY] = JSON.stringify(state);
  const host = createMockQuickInputHost({ initialStorage, initialPanes: [createMockPane({ paneId: 7, location })] });
  const ctrl = createQuickInputController(host, opts);
  await ctrl.enable();
  expect(ctrl.activeQueue().map(i => i.text)).toEqual(["second"]);
  expect(host.deliveries.length).toBe(0);
  ctrl.dispose();
});
