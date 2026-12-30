import { expect, open, test } from "nsh/test";
import { isSSHDestination } from "../src/nex/actions";

test("SSH destinations are a single host or user@host[:port], never command text", () => {
  for (const host of [
    "cloud",
    "user@build-2.example",
    "127.0.0.1",
    "cloud:2222",
    "user@build-2.example:22",
    "127.0.0.1:65535",
  ]) {
    expect(isSSHDestination(host)).toBe(true);
  }
  for (const host of [
    "",
    "-F",
    "user@-x",
    "a@b@c",
    "a b",
    "a;ls",
    "a\nb",
    "ssh://cloud",
    "cloud:",
    "cloud:0",
    "cloud:022",
    "cloud:65536",
    "cloud:abc",
    "cloud:22:33",
    ":22",
    "user@:22",
    "a".repeat(256),
  ]) {
    expect(isSSHDestination(host)).toBe(false);
  }
});

test("the command palette asks for an alias before opening a remote tab", async () => {
  const app = await open("../App.tsx", {
    width: 1100, height: 700, platform: "macos",
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, revision: 8 }) },
  });
  await app.waitFor("id:pane-terminal", { timeout: 20000 });
  await app.keyboard.press("cmd+shift+p");
  await app.type("id:palette-input", "omg ssh");
  await app.press("id:palette-row-tab.omgSSH");
  await app.type("id:palette-input", "user@cloud");
  await app.waitFor("id:palette-row-omg-ssh-connect");
  await app.type("id:palette-input", " extra");
  await app.waitUntil(() => app.count("id:palette-row-omg-ssh-connect") === 0);
  app.dispose();
});
