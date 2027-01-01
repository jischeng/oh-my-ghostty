// Unit tests for read-only remote discovery and canonical forge item URLs.

import { expect, test } from "nsh/test";
import { ForgeError } from "../src/extensions/forge/model";
import type { Item, Repository } from "../src/extensions/forge/model";
import { itemUrl, repositories, validHost } from "../src/extensions/forge/remotes";

function problemOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof ForgeError ? error.problem : "not-forge-error";
  }
  return undefined;
}

function repo(provider: Repository["provider"], host: string, path: string): Repository {
  return { remote: "origin", provider, host, path };
}

function fetchLine(remote: string, url: string): string {
  return `${remote}\t${url} (fetch)`;
}

test("validHost accepts lowercase multi-label DNS names only", () => {
  for (const host of [
    "github.com",
    "gitlab.com",
    "git.example.com",
    "a.io",
    "a.b",
    "sub.domain.co",
    "xn--bcher-kva.example",
    "1password.com",
  ]) {
    expect(validHost(host)).toBe(true);
  }
  for (const host of [
    "",
    "github.com.",
    ".github.com",
    "github..com",
    "GitHub.com",
    "git.example.COM",
    "localhost",
    "-bad.com",
    "bad-.com",
    "bad_host.com",
    "127.0.0.1",
    "10.0.0.1",
    "::1",
    "[::1]",
    "github.com:443",
    "github.com/path",
    "github.com?x=1",
    "https://github.com",
    "a",
    "a.b_",
    "example.123",
    `${"a".repeat(64)}.com`,
    `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.${"e".repeat(20)}.com`,
  ]) {
    expect(validHost(host)).toBe(false);
  }
});

test("repositories keeps fetch lines and canonicalizes official and alias hosts", () => {
  const raw = [
    "origin\thttps://github.com/Acme/App.git (fetch)",
    "origin\thttps://github.com/Acme/App.git (push)",
    "gitlab\thttps://gitlab.com/group/sub/Project.git (fetch)",
    "sshgh\tssh://git@ssh.github.com:443/Acme/Other.git (fetch)",
    "aliases\tssh://git@altssh.gitlab.com/team/svc.git (fetch)",
    "scp\tgit@github.com:Acme/Scp.git (fetch)",
    "bare\tgithub.com:Acme/NoUser.git (fetch)",
    "creds\thttps://x-access-token:ghp_secret@github.com/Acme/Creds.git (fetch)",
    "dotted\tssh://git@SSH.GITHUB.COM:443/Acme/Upper.git (fetch)",
    "defaultport\thttps://github.com:443/Acme/DefaultPort.git (fetch)",
    "sshport\tssh://git@gitlab.com:22/group/SshPort.git (fetch)",
  ].join("\r\n") + "\r\n";

  const result = repositories(raw);
  expect(result).toEqual([
    { remote: "origin", provider: "github", host: "github.com", path: "Acme/App" },
    { remote: "gitlab", provider: "gitlab", host: "gitlab.com", path: "group/sub/Project" },
    { remote: "sshgh", provider: "github", host: "github.com", path: "Acme/Other" },
    { remote: "aliases", provider: "gitlab", host: "gitlab.com", path: "team/svc" },
    { remote: "scp", provider: "github", host: "github.com", path: "Acme/Scp" },
    { remote: "bare", provider: "github", host: "github.com", path: "Acme/NoUser" },
    { remote: "creds", provider: "github", host: "github.com", path: "Acme/Creds" },
    { remote: "dotted", provider: "github", host: "github.com", path: "Acme/Upper" },
    { remote: "defaultport", provider: "github", host: "github.com", path: "Acme/DefaultPort" },
    { remote: "sshport", provider: "gitlab", host: "gitlab.com", path: "group/SshPort" },
  ]);
  for (const entry of result) {
    expect(Object.keys(entry).sort()).toEqual(["host", "path", "provider", "remote"]);
  }
  expect(JSON.stringify(result)).not.toContain("ghp_secret");
  expect(JSON.stringify(result)).not.toContain("x-access-token");
});

test("partial clone fetch filters are not part of the remote URL", () => {
  const raw = [
    "origin\thttps://github.com/Acme/App.git (fetch) [blob:none]",
    "origin\thttps://github.com/Acme/App.git (push)",
    "upstream\tgit@gitlab.com:team/cli.git (fetch) [blob:limit=200k]",
    "push\tgit@gitlab.com:team/private.git (push) [blob:none]",
    "malformed\tgit@gitlab.com:team/missing.git (fetch) [blob:none] trailing",
    "spoof\u202e\thttps://github.com/Acme/Other.git (fetch)",
  ].join("\n");
  expect(repositories(raw).map(r => r.path)).toEqual(["Acme/App", "team/cli"]);
});

test("repositories accepts only explicitly mapped self-hosted domains", () => {
  const raw = [
    fetchLine("origin", "https://git.example.com:443/Team/Service.git"),
    fetchLine("gitlab", "git@gitlab.corp.example:platform/core.git"),
    fetchLine("github", "ssh://git@gh.corp.example:22/Org/Tool.git"),
    fetchLine("customport", "ssh://git@gitlab.corp.example:2222/platform/tools.git"),
    fetchLine("unknown", "https://not-mapped.example/Org/Repo.git"),
  ].join("\n");

  expect(repositories(raw)).toEqual([]);

  const hosts = new Map<string, Repository["provider"]>([
    ["git.example.com", "github"],
    ["gitlab.corp.example", "gitlab"],
    ["gh.corp.example", "github"],
  ]);
  expect(repositories(raw, hosts)).toEqual([
    { remote: "origin", provider: "github", host: "git.example.com", path: "Team/Service" },
    { remote: "gitlab", provider: "gitlab", host: "gitlab.corp.example", path: "platform/core" },
    { remote: "github", provider: "github", host: "gh.corp.example", path: "Org/Tool" },
    { remote: "customport", provider: "gitlab", host: "gitlab.corp.example", path: "platform/tools" },
  ]);

  const badHosts = new Map<string, Repository["provider"]>([
    ["localhost", "github"],
    ["127.0.0.1", "gitlab"],
    ["Bad.Example.com", "github"],
    ["port.example.com:8443", "gitlab"],
  ]);
  expect(
    repositories(
      [
        fetchLine("a", "https://localhost/Org/Repo.git"),
        fetchLine("b", "https://127.0.0.1/Org/Repo.git"),
        fetchLine("c", "https://Bad.Example.com/Org/Repo.git"),
        fetchLine("d", "https://port.example.com:8443/Org/Repo.git"),
      ].join("\n"),
      badHosts,
    ),
  ).toEqual([]);
});

test("repositories orders origin, upstream, then others and drops duplicates", () => {
  const raw = [
    fetchLine("zeta", "https://github.com/Acme/Zeta.git"),
    fetchLine("upstream", "https://github.com/Acme/Upstream.git"),
    fetchLine("alpha", "https://github.com/Acme/Alpha.git"),
    fetchLine("origin", "git@github.com:Acme/App.git"),
    fetchLine("fork", "https://github.com/Acme/App.git"),
    fetchLine("fork", "https://github.com/Acme/Other.git"),
    fetchLine("upstream", "https://github.com/Acme/UpstreamAgain.git"),
  ].join("\n");

  expect(repositories(raw).map((entry) => entry.remote)).toEqual(["origin", "upstream", "zeta", "alpha", "fork"]);
  expect(repositories(raw).map((entry) => entry.path)).toEqual([
    "Acme/App",
    "Acme/Upstream",
    "Acme/Zeta",
    "Acme/Alpha",
    "Acme/Other",
  ]);
});

test("repositories ignores push lines, bare repos, invalid and unsafe remotes", () => {
  const raw = [
    fetchLine("origin", "https://github.com/Acme/App.git"),
    "origin https://github.com/Acme/Push (push)",
    "upstream\thttps://github.com/Acme/Upstream.git (push)",
    fetchLine("http", "http://github.com/Acme/Http.git"),
    fetchLine("file", "file:///srv/git/Acme/App.git"),
    fetchLine("ftp", "ftp://github.com/Acme/Ftp.git"),
    fetchLine("ext", "ext::sh -c echo"),
    fetchLine("query", "https://github.com/Acme/App.git?helper=evil"),
    fetchLine("fragment", "https://github.com/Acme/App.git#main"),
    fetchLine("redirect", "https://github.com@evil.example/Acme/App.git"),
    fetchLine("backslash", "https://github.com\\Acme/Back.git"),
    fetchLine("scpback", "git@github.com:Acme\\Back.git"),
    fetchLine("doubleuser", "git@git@github.com:Acme/App.git"),
    fetchLine("emptyseg", "git@github.com:Acme//App.git"),
    fetchLine("traversal", "git@github.com:Acme/../Evil.git"),
    fetchLine("dotsegment", "git@github.com:./App.git"),
    fetchLine("encoded", "https://github.com/Acme/%2e%2e"),
    fetchLine("emptypath", "https://github.com/"),
    fetchLine("gitonly", "https://github.com/Acme.git"),
    fetchLine("baregit", "git@github.com:repo.git"),
    fetchLine("githubgroup", "https://github.com/Acme/Group/App.git"),
    fetchLine("dupeslash", "https://github.com//Acme/App.git"),
    fetchLine("local", "/srv/git/Acme/App.git"),
    fetchLine("localscp", "git@github.com:/Acme/App.git"),
    fetchLine("onepart", "git@github.com:Acme"),
    fetchLine("badport", "https://github.com:8443/Acme/App.git"),
    fetchLine("badsshport", "ssh://git@github.com:2222/Acme/App.git"),
    fetchLine("httpsport22", "https://github.com:22/Acme/App.git"),
    fetchLine("space", "https://github.com/Acme/My App.git"),
    fetchLine("flag", "--upload-pack=evil"),
    fetchLine("multiline", "https://github.com/Acme/Split.git\nevil"),
    "not a remote line",
    "origin https://github.com/Acme/NoStatus (fetch)",
    "onlystatus github.com:Acme/NoStatus.git",
  ].join("\n");

  expect(repositories(raw)).toEqual([
    { remote: "origin", provider: "github", host: "github.com", path: "Acme/App" },
  ]);
});

test("itemUrl builds canonical HTTPS issue and pull request addresses", () => {
  const github = repo("github", "github.com", "Acme/App");
  expect(itemUrl(github, { kind: "issue", number: 12 })).toBe("https://github.com/Acme/App/issues/12");
  expect(itemUrl(github, { kind: "pr", number: 34 })).toBe("https://github.com/Acme/App/pull/34");

  const gitlab = repo("gitlab", "gitlab.com", "group/sub/project");
  expect(itemUrl(gitlab, { kind: "issue", number: 5 })).toBe("https://gitlab.com/group/sub/project/-/issues/5");
  expect(itemUrl(gitlab, { kind: "pr", number: 6 })).toBe(
    "https://gitlab.com/group/sub/project/-/merge_requests/6",
  );

  const selfHosted = repo("gitlab", "code.example.com", "team/app");
  expect(itemUrl(selfHosted, { kind: "pr", number: 7 })).toBe(
    "https://code.example.com/team/app/-/merge_requests/7",
  );

  const sshAlias = repo("github", "ssh.github.com", "Acme/App");
  expect(itemUrl(sshAlias, { kind: "pr", number: 1 })).toBe("https://github.com/Acme/App/pull/1");
  const altAlias = repo("gitlab", "altssh.gitlab.com", "group/app");
  expect(itemUrl(altAlias, { kind: "issue", number: 2 })).toBe("https://gitlab.com/group/app/-/issues/2");

});

test("itemUrl rejects invalid repository paths, hosts, providers, kinds and numbers", () => {
  const valid = repo("github", "github.com", "Acme/App");
  const invalidCases: [unknown, unknown][] = [
    [valid, { kind: "issue", number: 0 }],
    [valid, { kind: "issue", number: -1 }],
    [valid, { kind: "issue", number: 1.5 }],
    [valid, { kind: "issue", number: Number.NaN }],
    [valid, { kind: "issue", number: Number.POSITIVE_INFINITY }],
    [valid, { kind: "issue", number: 2147483648 }],
    [valid, { kind: "issue", number: "12" }],
    [valid, { kind: "commit", number: 1 }],
    [valid, { kind: "", number: 1 }],
    [valid, { kind: "pr", number: null }],
    [valid, null],
    [valid, undefined],
  ];
  for (const [entry, item] of invalidCases) {
    expect(problemOf(() => itemUrl(entry as Repository, item as Pick<Item, "kind" | "number">))).toBe(
      "invalid",
    );
  }
  expect(itemUrl(valid, { kind: "issue", number: 2147483647 })).toBe(
    "https://github.com/Acme/App/issues/2147483647",
  );

  const badRepos: Repository[] = [
    repo("github", "github.com", ""),
    repo("github", "github.com", "/"),
    repo("github", "github.com", "App"),
    repo("github", "github.com", "Acme/App/Extra"),
    repo("github", "github.com", "Acme/.."),
    repo("github", "github.com", "Acme/../App"),
    repo("github", "github.com", "Acme//App"),
    repo("github", "github.com", "Acme/App?x=1"),
    repo("github", "github.com", "Acme/App#main"),
    repo("github", "github.com", "Acme\\App"),
    repo("github", "github.com", "Acme/App\n"),
    repo("github", "GitHub.com", "Acme/App"),
    repo("github", "localhost", "Acme/App"),
    repo("github", "127.0.0.1", "Acme/App"),
    repo("github", "github.com:443", "Acme/App"),
    repo("gitlab", "github.com", "Acme/App"),
    repo("github", "gitlab.com", "Acme/App"),
    { remote: "origin", provider: "bitbucket", host: "github.com", path: "Acme/App" } as unknown as Repository,
  ];
  for (const bad of badRepos) {
    expect(problemOf(() => itemUrl(bad, { kind: "issue", number: 1 }))).toBe("invalid");
  }
});
