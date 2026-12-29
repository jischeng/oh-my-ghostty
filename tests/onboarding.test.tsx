// Onboarding: a first run shows it over the panes; every step is walked by
// its buttons, the Appearance step's tiles change real settings, and
// "Start Using Rex" (or "Skip for now") records `onboarded`.

import { expect, open, test, type App } from "nsh/test";

const KEY = "nex.settings.v1";

/** The Rex server's exports, idle: no server is started. */
const rexStub = {
  "nex-native": {
    "Nex.model": () => () => null,
    "Nex.status": () => () => null,
    "Nex.onEvent": () => () => {},
    "Nex.connect": async () => {},
    "Nex.version": "test",
  },
};

const desktop = { platform: "windows" as const, width: 1200, height: 800, modules: rexStub };

function saved(app: App): Record<string, unknown> {
  const text = app.storage()[KEY];
  return text ? JSON.parse(text) : {};
}

async function walk(app: App) {
  await app.waitFor("text:Get Started with OMG >> nth=1");
  expect(app.count("id:welcome-omg")).toBe(1);
  await app.press("role:button[Continue]");

  await app.waitFor("text:Customize the look and feel of OMG");
  await app.press("role:radio[Light]");
  await app.press("role:radio[Compact]");
  await app.press("role:radio[Alpine Milk]");
  await app.waitUntil(() => saved(app).paneStyle === "compact" && saved(app).lightTheme === "alpine-milk");
  expect(saved(app).colorScheme).toBe("light");
  // Back returns to Welcome, and Continue comes back.
  await app.press("role:button[Back]");
  await app.waitFor("text:Skip for now");
  await app.press("role:button[Continue]");
  await app.waitFor("text:Customize the look and feel of OMG");
  await app.press("role:button[Continue]");

  await app.waitFor("text:Drive OMG from the keyboard");
  // Windows bindings, as Settings ▸ Shortcuts has them.
  expect(app.shows("label:Ctrl+Shift+K")).toBe(true);
  // Omarchy's keys, and a stand-in for Super, show on the keycaps at once.
  expect(app.shows("id:onboarding-super-key")).toBe(false);
  await app.press("label:Omarchy");
  await app.waitFor("id:onboarding-super-key");
  expect(app.shows("label:Super+N")).toBe(true);
  await app.press("label:Alt");
  await app.waitFor("label:Alt+N");
  await app.waitUntil(() => saved(app).keymap === "omarchy" && saved(app).superKey === "alt");
  await app.press("label:Default");
  await app.waitFor("id:onboarding-super-key", { state: "gone" });
  expect(app.shows("label:Ctrl+Shift+K")).toBe(true);
  await app.press("role:button[Continue]");

  await app.waitFor("text:You're all set");
  expect(app.shows("label:Ctrl+Shift+P")).toBe(true);
  await app.press("role:button[Return to Shortcuts]");
  await app.waitFor("text:Drive OMG from the keyboard");
  await app.press("role:button[Continue]");
  await app.waitFor("text:You're all set");
  expect(app.count("id:welcome-success")).toBe(1);
  expect(saved(app).onboarded).not.toBe(true);
  await app.press("role:button[Start Using OMG]");

  await app.waitUntil(() => saved(app).onboarded === true);
  await app.waitFor("id:onboarding", { state: "gone" });
}

test("the onboarding alone: every step, then Start Using OMG", async () => {
  const app = await open("./onboarding.harness.tsx", desktop);
  await walk(app);
});

test("the onboarding alone: Skip for now ends it at once", async () => {
  const app = await open("./onboarding.harness.tsx", desktop);
  await app.waitFor("text:Skip for now");
  await app.press("role:button[Skip for now]");
  await app.waitUntil(() => saved(app).onboarded === true);
  await app.waitFor("id:onboarding", { state: "gone" });
});

test("the onboarding alone: not shown to someone already onboarded", async () => {
  const app = await open("./onboarding.harness.tsx", { ...desktop, storage: { [KEY]: JSON.stringify({ onboarded: true }) } });
  await app.wait(300);
  expect(app.shows("id:onboarding")).toBe(false);
});

test("the app: a first run walks the onboarding to onboarded", async () => {
  const app = await open("../App.tsx", desktop);
  await walk(app);
});

async function type(app: App, text: string) {
  for (const c of text) await app.keyboard.press(c);
}

/** The app with its own session server on a first run, a shell behind the
 * onboarding. */
async function firstRun() {
  const app = await open("../App.tsx", { platform: "windows", width: 1200, height: 800 });
  await app.waitFor("text:Skip for now", { timeout: 20000 });
  await app.waitFor("id:pane-terminal", { timeout: 20000 });
  await app.wait(1500);
  // The covered terminal has no keyboard yet.
  await type(app, "covered");
  return app;
}

/** Keys pressed now, with no press on the terminal and the onboarding still
 * fading, are typed there: its text, copied, has them (whatever the shell
 * and its prompt). */
async function expectKeysInTerminal(app: App, text: string) {
  await type(app, text);
  await app.waitFor("id:onboarding", { state: "gone" });
  // The shell echoes them when it gets to it.
  for (let i = 0; i < 20 && !app.clipboard()?.includes(text); i++) {
    await app.wait(300);
    await app.keyboard.press("ctrl+shift+a");
    await app.wait(100);
    await app.keyboard.press("ctrl+shift+c");
    await app.wait(100);
  }
  expect(app.clipboard()).toContain(text);
  expect(app.clipboard()!.includes("covered")).toBe(false);
}

test("the app: after Skip for now, keys go to the terminal", async () => {
  const app = await firstRun();
  await app.press("role:button[Skip for now]");
  await expectKeysInTerminal(app, "skipped");
}, 60000);

test("the app: after Start Using OMG, keys go to the terminal", async () => {
  const app = await firstRun();
  for (const next of ["Customize the look and feel of OMG", "Drive OMG from the keyboard", "You're all set"]) {
    await app.press("role:button[Continue]");
    await app.waitFor(`text:${next}`);
  }
  await app.press("role:button[Start Using OMG]");
  await expectKeysInTerminal(app, "finished");
}, 60000);
