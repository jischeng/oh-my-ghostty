import { expect, open, test } from "nsh/test";
import {
  hostCatalogEntries,
  hostKey,
  managedHostRowSubtitle,
  sshDestinations,
  type HostCatalog,
} from "../src/state/sshHosts";

test("SSH hosts keep login identity, deduplicate subtitles, and normalize catalog entries", () => {
  expect(hostKey("Dev@STAGING")).toBe("Dev@staging");
  expect(sshDestinations(["box", "Dev@BOX", "-J"], ["BOX", "dev@box", "bad host"], ["Box", "other", "*.domain"])).toEqual([
    { host: "box", favorite: true, recent: true },
    { host: "Dev@BOX", favorite: true, recent: false },
    { host: "dev@box", favorite: false, recent: true },
    { host: "other", favorite: false, recent: false },
  ]);
  expect(sshDestinations([], ["abc"], ["zX"], "x").map((x) => x.host)).toEqual(["zX"]);

  // Never duplicate `cloud · omgd not installed` when label is blank or matches host (case-insensitive).
  expect(managedHostRowSubtitle({ host: "cloud", label: "" }, "omgd not installed")).toBe("omgd not installed");
  expect(managedHostRowSubtitle({ host: "cloud", label: "cloud" }, "omgd not installed")).toBe("omgd not installed");
  expect(managedHostRowSubtitle({ host: "cloud", label: "Cloud" }, "omgd ready")).toBe("omgd ready");
  expect(managedHostRowSubtitle({ host: "dev@cloud:2222", label: "Cloud GPU" }, "omgd ready")).toBe(
    "dev@cloud:2222 · omgd ready",
  );

  // Backwards-compatible fallback when a catalog omits `entries`.
  expect(hostCatalogEntries({ aliases: ["a", "b"], status: "ok", revision: null })).toEqual([
    { alias: "a" },
    { alias: "b" },
  ]);
});

test("Command Palette keeps SSH quick-connect while Remote Hosts shows full live-filtered Include-aware picker without redundant OMG SSH list", async () => {
  const mockCatalog: HostCatalog = {
    status: "ok",
    revision: null,
    aliases: [
      "included-gpu",
      "alpha-1",
      "alpha-2",
      "alpha-3",
      "alpha-4",
      "alpha-5",
      "alpha-6",
      "alpha-7",
      "cloud",
      "volc",
    ],
    entries: [
      { alias: "included-gpu", hostName: "10.99.0.42", source: "conf.d/extra.conf" },
      { alias: "alpha-1", hostName: "10.0.0.1", source: null },
      { alias: "alpha-2", hostName: null, source: null },
      { alias: "alpha-3", hostName: null, source: null },
      { alias: "alpha-4", hostName: null, source: null },
      { alias: "alpha-5", hostName: null, source: null },
      { alias: "alpha-6", hostName: null, source: null },
      { alias: "alpha-7", hostName: null, source: null },
      { alias: "cloud", hostName: "10.244.118.213", source: null },
      { alias: "volc", hostName: "10.235.14.175", source: null },
    ],
  };

  const remoteHosts = [{ id: "studio", name: "Studio", url: "https://studio", icon: "globe" }];
  const app = await open("../App.tsx", {
    width: 1200,
    height: 720,
    platform: "macos",
    modules: {
      "nex-native": {
        "Nex.sshHostCatalog": async () => mockCatalog,
      },
    },
    storage: {
      "nex.settings.v1": JSON.stringify({
        onboarded: true,
        revision: 9,
        remoteHosts,
        sshFavorites: ["build"],
        sshRecent: ["Build", "preview"],
      }),
    },
  });
  const saved = () => JSON.parse(app.storage()["nex.settings.v1"]);
  try {
    await app.waitFor("id:pane-terminal", { timeout: 20000 });

    // Command Palette SSH quick-connect still lists managed favorites, recents, and Include-discovered aliases.
    await app.keyboard.press("cmd+shift+p");
    await app.type("id:palette-input", "omg ssh");
    await app.press("id:palette-row-tab.omgSSH");
    await app.waitFor("id:palette-row-ssh-host-build");
    expect(app.count("id:palette-row-ssh-host-Build")).toBe(0);
    await app.waitFor("id:palette-row-ssh-host-included-gpu");
    await app.keyboard.press("escape");
    await app.keyboard.press("escape");

    // Settings ▸ Remote Hosts shows Managed Remote Hosts cleanly, with NO redundant OMG SSH section.
    await app.keyboard.press("cmd+,");
    await app.waitFor("id:settings-nav-remote-hosts");
    await app.press("id:settings-nav-remote-hosts");
    await app.waitFor("id:managed-ssh-row-build");
    expect(app.count("id:ssh-search")).toBe(0);
    expect(app.count("id:ssh-row-preview")).toBe(0);

    // Open Add Managed SSH Host modal: ALL discovered hosts (past the old 6-chip limit, including Include files) appear!
    await app.press("id:ssh-add-host-btn");
    await app.waitFor("id:ssh-add-host-dialog");
    await app.waitFor("id:ssh-add-host-list");
    await app.waitFor("id:ssh-add-host-pick-included-gpu");
    await app.waitFor("id:ssh-add-host-pick-cloud");
    await app.waitFor("id:ssh-add-host-pick-volc");

    // Live-filter by HostName IP finds `cloud`, clicking fills Destination immediately, and visual icon picker works.
    await app.type("id:ssh-add-host-input", "10.244.118");
    await app.waitUntil(() => app.count("id:ssh-add-host-pick-volc") === 0, { timeout: 5000 });
    expect(app.count("id:ssh-add-host-pick-cloud")).toBe(1);
    await app.press("id:ssh-add-host-pick-cloud");
    expect(app.value("id:ssh-add-host-input")).toBe("cloud");
    await app.press("id:ssh-add-host-icon-layers");
    await app.press("id:ssh-add-host-save");
    await app.waitFor("id:ssh-add-host-dialog", { state: "gone" });
    await app.waitFor("id:managed-ssh-row-cloud");
    await app.waitUntil(() => saved().sshFavorites?.[0] === "cloud", { timeout: 5000 });

    // Typing a custom user@host not in ~/.ssh/config still works seamlessly.
    await app.press("id:ssh-add-host-btn");
    await app.waitFor("id:ssh-add-host-dialog");
    await app.type("id:ssh-add-host-input", "dev@stage");
    await app.waitFor("id:ssh-add-host-no-match");
    await app.press("id:ssh-add-host-save");
    await app.waitFor("id:ssh-add-host-dialog", { state: "gone" });
    await app.waitUntil(() => saved().sshFavorites?.[0] === "dev@stage", { timeout: 5000 });

    // HTTP servers stay untouched and no extra terminal tab was opened.
    expect(saved().remoteHosts).toEqual(remoteHosts);
    expect(app.count("id:ssh-check")).toBe(0);
    expect(app.count("id:pane-terminal")).toBe(1);
  } finally {
    app.dispose();
  }
});
