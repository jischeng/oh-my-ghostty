import { expect, open, test } from "nsh/test";
import { hostKey, sshDestinations } from "../src/state/sshHosts";

test("SSH hosts keep login identity and use one row with favorite then recent priority", () => {
  expect(hostKey("Dev@STAGING")).toBe("Dev@staging");
  expect(sshDestinations(["box", "Dev@BOX", "-J"], ["BOX", "dev@box", "bad host"], ["Box", "other", "*.domain"])).toEqual([
    { host: "box", favorite: true, recent: true },
    { host: "Dev@BOX", favorite: true, recent: false },
    { host: "dev@box", favorite: false, recent: true },
    { host: "other", favorite: false, recent: false },
  ]);
  expect(sshDestinations([], ["abc"], ["zX"], "x").map((x) => x.host)).toEqual(["zX"]);
});

test("Settings and palette share SSH favorites and recents without touching HTTP or opening a tab on cancel", async () => {
  const remoteHosts = [{ id: "studio", name: "Studio", url: "https://studio", icon: "globe" }];
  const app = await open("../App.tsx", {
    width: 1200, height: 720, platform: "macos",
    storage: { "nex.settings.v1": JSON.stringify({
      onboarded: true, revision: 9, remoteHosts, sshFavorites: ["build"], sshRecent: ["Build","preview"],
    }) },
  });
  const saved = () => JSON.parse(app.storage()["nex.settings.v1"]);
  try {
    await app.waitFor("id:pane-terminal", { timeout: 20000 });
    await app.keyboard.press("cmd+shift+p");
    await app.type("id:palette-input", "omg ssh");
    await app.press("id:palette-row-tab.omgSSH");
    await app.waitFor("id:palette-row-ssh-host-build");
    expect(app.count("id:palette-row-ssh-host-Build")).toBe(0);
    await app.keyboard.press("escape");
    await app.keyboard.press("escape");
    await app.keyboard.press("cmd+,");
    await app.waitFor("id:settings-nav-remote-hosts");
    await app.press("id:settings-nav-remote-hosts");
    await app.waitFor("id:ssh-row-preview");
    await app.press("id:ssh-pin-preview");
    await app.waitUntil(() => saved().sshFavorites?.[0] === "preview");
    await app.press("id:ssh-clear");
    await app.waitUntil(() => saved().sshRecent?.length === 0);
    await app.press("id:ssh-pin-preview");
    await app.waitUntil(() => saved().sshFavorites.length === 1);
    await app.type("id:ssh-search", "-o bad");
    await app.waitFor("id:ssh-invalid");
    expect(app.count("label:Connect")).toBe(0);
    await app.clear("id:ssh-search");
    await app.type("id:ssh-search", "dev@stage");
    await app.press("id:ssh-pin-dev@stage");
    await app.waitUntil(() => saved().sshFavorites?.[0] === "dev@stage");
    expect(saved().remoteHosts).toEqual(remoteHosts);
    expect(app.count("id:ssh-check")).toBe(0);
    expect(app.count("id:pane-terminal")).toBe(1);
  } finally {
    app.dispose();
  }
});
