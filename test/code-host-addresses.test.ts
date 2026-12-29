import { afterEach, expect, test } from "bun:test";
import { Glob } from "bun";
import { createGitHubCodeHost } from "../packages/plugin-github/src/host";
import { startHostAddresses } from "../src/server";
import {
  hostAddress,
  hostAddressesOf,
  hostedRepository,
  readHostAddress,
  useHostAddresses,
  type HostAddresses,
} from "../src/core";
import { createFakeCodeHost } from "../src/plugins";
import { tempStore } from "./pglite";

const github = createGitHubCodeHost();
const repository = "acme/app";
const COMMIT = "a".repeat(40);

afterEach(() => useHostAddresses(github.addresses));

async function openedStore() {
  const store = await tempStore();
  return { db: store.db, [Symbol.asyncDispose]: () => store.close() };
}

function links() {
  return {
    repository: hostAddress("repository", { repository }),
    commit: hostAddress("commit", { repository, commit: COMMIT }),
    branch: hostAddress("branch", { repository, branch: "paws/PAW-1" }),
    change: hostAddress("change", { repository, number: 12 }),
    file: hostAddress("file", { repository, commit: COMMIT, path: "docs/guide.md" }),
    account: hostAddress("account", { login: "octo-dev" }),
    connection: hostAddress("connection", { id: "55" }),
  };
}

test("the links to GitHub look as before", () => {
  expect(links()).toMatchInlineSnapshot(`
    {
      "account": "https://github.com/octo-dev",
      "branch": "https://github.com/acme/app/tree/paws/PAW-1",
      "change": "https://github.com/acme/app/pull/12",
      "commit": "https://github.com/acme/app/commit/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "connection": "https://github.com/settings/installations/55",
      "file": "https://github.com/acme/app/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/docs/guide.md",
      "repository": "https://github.com/acme/app",
    }
  `);
});

test("a runner clones from the same address as before", () => {
  expect(hostedRepository("acme", "app.web")).toEqual({
    owner: "acme",
    repo: "app.web",
    remoteUrl: "https://github.com/acme/app.web.git",
  });
  expect(hostedRepository("acme", "app web")).toBeNull();
  expect(hostedRepository("acme/x", "app")).toBeNull();
});

test("an address of the host is read back", () => {
  const change = { repository, number: "12" };
  expect(readHostAddress("change", "https://github.com/acme/app/pull/12")).toEqual(change);
  expect(readHostAddress("change", "https://github.com/acme/app/pull/12/files#a")).toEqual(change);
  expect(readHostAddress("clone", "https://github.com/acme/app.git")).toEqual({ repository });
  for (const other of [
    "https://github.com.example.test/acme/app/pull/12",
    "https://githubXcom/acme/app/pull/12",
    "https://github.com/acme/app/pull/12x",
    "https://github.com/acme/app/issues/12",
  ])
    expect(readHostAddress("change", other)).toBeNull();
});

test("the addresses of the last host stay for the links while its plugin is off", async () => {
  const { plugin } = createFakeCodeHost();
  await using opened = await openedStore();
  const { db } = opened;
  await startHostAddresses(db, plugin);
  const running = links();
  expect(running.change).toBe("https://example-host.test/acme/app/-/changes/12");
  useHostAddresses(null);
  await startHostAddresses(db, null);
  expect(links()).toEqual(running);
});

test("a Paws that never had a code host has no links", async () => {
  useHostAddresses(null);
  await using opened = await openedStore();
  await startHostAddresses(opened.db, null);
  expect(Object.values(links()).filter(Boolean)).toEqual([]);
  expect(hostedRepository("acme", "app")).toBeNull();
  expect(readHostAddress("change", "https://github.com/acme/app/pull/12")).toBeNull();
});

test("an address that isn't on the plugin's own site is refused", () => {
  const hosts = ["github.com"];
  const changed = (change: Partial<Record<keyof HostAddresses, unknown>>) =>
    hostAddressesOf({ ...github.addresses, ...change }, hosts);
  expect(changed({})).toEqual(github.addresses);
  for (const clone of [
    "https://elsewhere.test/{repository}",
    "http://github.com/{repository}",
    "https://github.com/repository",
    "https://github.com/{repository}/{secret}",
    "https://user:word@github.com/{repository}",
    "https://{repository}.github.com/",
    undefined,
  ])
    expect(changed({ clone })).toBeNull();
});

/* Why: These mean github.com itself: sign-in, skills, and the repositories of Paws' own releases, documents and policy schema. */
const GITHUB_ITSELF = [
  "auth/",
  "closeout-spec/schema/manifest.json",
  "dashboard/src/client/github-url.ts",
  "dashboard/src/client/runners.ts",
  "onboarding/github-setup.ts",
  "provisioning/bootstrap.ts",
  "provisioning/release.ts",
  "skills/",
  "workspace/",
];

test("no other file in src writes an address of GitHub", async () => {
  const found: string[] = [];
  for await (const file of new Glob("**/*.{ts,tsx,json}").scan("src")) {
    if (/\.test\.tsx?$|^dashboard\/test\//.test(file)) continue;
    if (GITHUB_ITSELF.some((start) => file.startsWith(start))) continue;
    if ((await Bun.file(`src/${file}`).text()).includes("https://github.com")) found.push(file);
  }
  expect(found).toEqual([]);
});

test("nothing in src or docs names or links to the Integrations page", async () => {
  const found: string[] = [];
  for await (const file of new Glob("{src,docs,packages/*/src}/**/*.{ts,tsx,md,css}").scan(".")) {
    if (/\.test\.tsx?$/.test(file)) continue;
    const text = await Bun.file(file).text();
    if (/workspace\/integrations|"integrations"|\bIntegrations\b/.test(text)) found.push(file);
  }
  expect(found).toEqual([]);
});
