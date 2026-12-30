// Settings ▸ Remote Hosts: servers are added, configured and revoked, and
// the list persists in settings.
//
//   NEX_HOME=<temp dir> NEX_NO_DAEMON=1 nsh test tests/remote-hosts.test.tsx

import { expect, open, test } from "nsh/test";
import { remoteHostProblem, validRemoteHostUrl, type RemoteHost } from "../src/state/remoteHosts";

const HOST: RemoteHost = { id: "host-1", name: "Studio", url: "https://studio.tailnet.ts.net", icon: "globe" };

async function openHosts(remoteHosts: unknown[] = []) {
  const app = await open("../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 720,
    storage: { "nex.settings.v1": JSON.stringify({ onboarded: true, revision: 7, remoteHosts }) },
  });
  await app.waitFor("id:toolbar-palette", { timeout: 20000 });
  await app.keyboard.press("cmd+,");
  await app.waitFor("id:settings-nav-remote-hosts", { timeout: 10000 });
  await app.press("id:settings-nav-remote-hosts");
  await app.waitFor("id:page-remote-hosts");
  return app;
}

function savedHosts(app: Awaited<ReturnType<typeof openHosts>>): any[] {
  return JSON.parse(app.storage()["nex.settings.v1"] ?? "{}").remoteHosts ?? [];
}

/** Replaces an input's text: the field selects all on focus, so typing replaces. */
async function replaceText(app: Awaited<ReturnType<typeof openHosts>>, id: string, text: string) {
  await app.type(id, text);
}

test("host validation accepts HTTP addresses and rejects duplicates", () => {
  expect(validRemoteHostUrl("https://studio.tailnet.ts.net")).toBe(true);
  expect(validRemoteHostUrl("http://127.0.0.1:7297")).toBe(true);
  expect(validRemoteHostUrl("ftp://studio")).toBe(false);
  expect(validRemoteHostUrl("https://bad host")).toBe(false);
  expect(validRemoteHostUrl("")).toBe(false);
  const existing = [HOST];
  expect(remoteHostProblem({ url: "ftp://studio", name: "Build", icon: "globe" }, existing)).toBe("url");
  expect(remoteHostProblem({ url: "https://build.example", name: "  ", icon: "globe" }, existing)).toBe("name");
  expect(remoteHostProblem({ url: "https://build.example", name: "studio", icon: "globe" }, existing)).toBe("duplicate");
  expect(remoteHostProblem({ url: "https://build.example", name: "studio", icon: "globe" }, existing, HOST.id)).toBe(null);
});

test("a server is added after validation and persisted", async () => {
  const app = await openHosts();
  expect(app.count("id:remote-hosts-empty")).toBe(1);
  await app.press("id:remote-host-add");
  await app.waitFor("id:remote-host-dialog");

  // Empty fields, a missing name and a non-HTTP address are rejected without saving.
  await app.press("id:remote-host-save");
  await app.waitFor("id:remote-host-error");
  await app.waitFor("text:Enter an http:// or https:// address.");
  expect(savedHosts(app)).toEqual([]);

  await app.type("id:remote-host-url", "https://studio.tailnet.ts.net");
  await app.press("id:remote-host-save");
  await app.waitFor("text:Enter a name.");
  expect(savedHosts(app)).toEqual([]);

  await app.type("id:remote-host-name", "Studio");
  await replaceText(app, "id:remote-host-url", "ftp://studio");
  await app.press("id:remote-host-save");
  await app.waitFor("text:Enter an http:// or https:// address.");
  expect(savedHosts(app)).toEqual([]);

  await replaceText(app, "id:remote-host-url", "https://studio.tailnet.ts.net");
  await app.press("id:remote-host-save");
  await app.waitFor("id:remote-host-dialog", { state: "gone" });
  await app.waitFor("id:remote-host-row-0");
  expect(app.count("id:remote-hosts-empty")).toBe(0);
  await app.waitUntil(() => savedHosts(app).length === 1, { timeout: 5000 });
  const [saved] = savedHosts(app);
  expect(saved.name).toBe("Studio");
  expect(saved.url).toBe("https://studio.tailnet.ts.net");
  expect(saved.icon).toBe("globe");

  // A second server cannot reuse the first name, ignoring case.
  await app.press("id:remote-host-add");
  await app.waitFor("id:remote-host-dialog");
  await app.type("id:remote-host-url", "https://build.tailnet.ts.net");
  await app.type("id:remote-host-name", "studio");
  await app.press("id:remote-host-save");
  await app.waitFor("text:A server with this name already exists.");
  expect(savedHosts(app).length).toBe(1);
});

test("a server is configured, cancelled, and revoked", async () => {
  const app = await openHosts([HOST]);
  await app.waitFor("id:remote-host-row-0");
  await app.press("id:remote-host-configure-0");
  await app.waitFor("id:remote-host-dialog");
  expect(app.value("id:remote-host-url")).toBe(HOST.url);
  expect(app.value("id:remote-host-name")).toBe(HOST.name);

  // Cancel keeps the saved values.
  await replaceText(app, "id:remote-host-name", "Ignored");
  await app.press("id:remote-host-cancel");
  await app.waitFor("id:remote-host-dialog", { state: "gone" });
  await app.waitFor("text:Studio", { timeout: 5000 });
  expect(savedHosts(app)[0].name).toBe("Studio");

  // Configure saves the new name, address and icon on the same entry.
  await app.press("id:remote-host-configure-0");
  await app.waitFor("id:remote-host-dialog");
  await replaceText(app, "id:remote-host-name", "Build");
  await replaceText(app, "id:remote-host-url", "https://build.tailnet.ts.net");
  await app.press("id:remote-host-icon");
  await app.press("label:Server");
  await app.press("id:remote-host-save");
  await app.waitFor("id:remote-host-dialog", { state: "gone" });
  await app.waitFor("text:Build");
  await app.waitUntil(() => savedHosts(app)[0]?.name === "Build", { timeout: 5000 });
  expect(savedHosts(app)).toEqual([{ id: HOST.id, name: "Build", url: "https://build.tailnet.ts.net", icon: "server" }]);

  // Revoke asks first; Cancel keeps the host, Revoke removes it and shows a toast.
  await app.press("id:remote-host-revoke-0");
  await app.waitFor("id:remote-host-revoke-dialog");
  await app.press("id:remote-host-revoke-cancel");
  await app.waitFor("id:remote-host-revoke-dialog", { state: "gone" });
  expect(app.count("id:remote-host-row-0")).toBe(1);

  await app.press("id:remote-host-revoke-0");
  await app.waitFor("id:remote-host-revoke-dialog");
  await app.press("id:remote-host-revoke-confirm");
  await app.waitFor("id:remote-host-revoke-dialog", { state: "gone" });
  await app.waitFor("id:remote-hosts-empty");
  await app.waitFor("text:Revoked Build");
  await app.waitUntil(() => savedHosts(app).length === 0, { timeout: 5000 });
});

test("managed SSH hosts can be added via visual icon picker, edited, persisted, and removed", async () => {
  const app = await openHosts();
  try {
    await app.waitFor("id:managed-ssh-empty");
    // The removed redundant OMG SSH section must not appear on Remote Hosts.
    expect(app.count("id:ssh-search")).toBe(0);
    await app.press("id:ssh-add-host-btn");
    await app.waitFor("id:ssh-add-host-dialog");

    // Empty and flag-like inputs are rejected without saving.
    await app.press("id:ssh-add-host-save");
    await app.waitFor("id:ssh-add-host-error");
    await app.type("id:ssh-add-host-input", "-o bad");
    await app.press("id:ssh-add-host-save");
    await app.waitFor("text:Enter one alias or user@host[:port] without spaces or SSH options.");

    // Direct visual icon picker (no dropdown) + custom sidebar label saves to both sshFavorites and managed metadata.
    await app.clear("id:ssh-add-host-input");
    await app.type("id:ssh-add-host-input", "dev@cloud.internal:2222");
    await app.type("id:ssh-add-host-label", "Cloud GPU");
    await app.press("id:ssh-add-host-icon-terminal");
    // Saving this synthetic address must not launch SSH or try installing omgd.
    const install = "id:ssh-add-host-auto-install";
    if (app.accessibility(install)?.checked === "true") await app.press(install);
    expect(app.accessibility(install)?.checked).toBe("false");
    await app.press("id:ssh-add-host-save");
    await app.waitFor("id:ssh-add-host-dialog", { state: "gone" });
    await app.waitFor("id:managed-ssh-row-dev@cloud.internal:2222");
    expect(app.count("id:managed-ssh-empty")).toBe(0);
    expect(app.shows("id:managed-ssh-install-dev@cloud.internal:2222")).toBe(true);
    expect(app.shows("id:managed-ssh-new-tab-dev@cloud.internal:2222")).toBe(true);
    expect(app.texts("id:managed-ssh-row-dev@cloud.internal:2222").join(" ")).toContain(
      "dev@cloud.internal:2222 · omgd not installed",
    );

    await app.waitUntil(() => {
      const settings = JSON.parse(app.storage()["nex.settings.v1"] ?? "{}");
      const meta = JSON.parse(app.storage()["omg.managedSshHosts.v1"] ?? "{}");
      return (
        settings.sshFavorites?.[0] === "dev@cloud.internal:2222" &&
        meta["dev@cloud.internal:2222"]?.label === "Cloud GPU" &&
        meta["dev@cloud.internal:2222"]?.icon === "terminal"
      );
    }, { timeout: 5000 });

    // Edit dialog lets users change label and visual icon; when label equals host, subtitle does not duplicate host.
    await app.press("id:managed-ssh-edit-dev@cloud.internal:2222");
    await app.waitFor("id:ssh-edit-host-dialog");
    await app.clear("id:ssh-edit-host-label");
    await app.type("id:ssh-edit-host-label", "dev@cloud.internal:2222");
    await app.press("id:ssh-edit-host-icon-server");
    await app.press("id:ssh-edit-host-save");
    await app.waitFor("id:ssh-edit-host-dialog", { state: "gone" });
    await app.waitUntil(() => {
      const meta = JSON.parse(app.storage()["omg.managedSshHosts.v1"] ?? "{}");
      return (
        meta["dev@cloud.internal:2222"]?.label === "dev@cloud.internal:2222" &&
        meta["dev@cloud.internal:2222"]?.icon === "server"
      );
    }, { timeout: 5000 });
    expect(app.texts("id:managed-ssh-row-dev@cloud.internal:2222").join(" ")).not.toContain(
      "dev@cloud.internal:2222 · omgd not installed",
    );

    // Adding the same host again is rejected cleanly (case-insensitive hostname).
    await app.press("id:ssh-add-host-btn");
    await app.waitFor("id:ssh-add-host-dialog");
    await app.type("id:ssh-add-host-input", "dev@CLOUD.INTERNAL:2222");
    await app.press("id:ssh-add-host-save");
    await app.waitFor("text:This host is already in Managed Remote Hosts.");
    await app.press("id:ssh-add-host-cancel");
    await app.waitFor("id:ssh-add-host-dialog", { state: "gone" });

    // Removing the managed host clears both sshFavorites and persisted metadata.
    await app.press("id:managed-ssh-remove-dev@cloud.internal:2222");
    await app.waitFor("id:managed-ssh-empty");
    await app.waitUntil(() => {
      const settings = JSON.parse(app.storage()["nex.settings.v1"] ?? "{}");
      const meta = JSON.parse(app.storage()["omg.managedSshHosts.v1"] ?? "{}");
      return (settings.sshFavorites?.length ?? 0) === 0 && !meta["dev@cloud.internal:2222"];
    }, { timeout: 5000 });
  } finally {
    app.dispose();
  }
});
