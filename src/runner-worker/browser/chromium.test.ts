import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CHROMIUM_VERSION, checkBrowser } from "./chromium";
import { BrowserCheckFailure } from "./failure";

const signal = new AbortController().signal;
const wrongFile = {
  resolve: async () => [{ address: "93.184.216.34", family: 4 }],
  fetch: async () => new Response("not the browser"),
};

test("the pinned build is the one the installed Playwright expects", () => {
  const root = dirname(createRequire(import.meta.url).resolve("playwright-core/package.json"));
  const { browsers } = JSON.parse(readFileSync(join(root, "browsers.json"), "utf8")) as {
    browsers: { name: string; browserVersion?: string }[];
  };
  expect(browsers.find(({ name }) => name === "chromium-headless-shell")?.browserVersion).toBe(
    CHROMIUM_VERSION,
  );
});

test("a download that doesn't match its checksum is refused and not kept", async () => {
  const store = mkdtempSync(join(tmpdir(), "paws-chromium-"));
  const asked: string[] = [];
  try {
    for (const [arch, folder] of [
      ["x64", "linux64/chrome-headless-shell-linux64.zip"],
      ["arm64", "linux-arm64/chrome-headless-shell-linux-arm64.zip"],
    ] as const) {
      const failure = await checkBrowser(
        {
          ...wrongFile,
          fetch: async (url) => {
            asked.push(url.pathname);
            return new Response("not the browser");
          },
          store,
          signal,
          arch,
        },
        [],
      ).catch((error) => error);
      expect(failure).toBeInstanceOf(BrowserCheckFailure);
      expect(failure.message).toContain("does not match its checksum");
      expect(asked.at(-1)).toBe(`/chrome-for-testing-public/${CHROMIUM_VERSION}/${folder}`);
    }
    expect(readdirSync(store)).toEqual([]);
  } finally {
    rmSync(store, { recursive: true, force: true });
  }
});

test("a processor without a build says so before anything is downloaded", async () => {
  await expect(
    checkBrowser({ ...wrongFile, store: "/nonexistent", signal, arch: "riscv64" }, []),
  ).rejects.toThrow("no browser to download for this VM's processor");
});

test("a browser that others on the VM can change is refused, not replaced", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-chromium-"));
  try {
    const folder = join(root, "chrome");
    mkdirSync(folder);
    writeFileSync(join(folder, "chrome"), "");
    chmodSync(folder, 0o777);
    const failure = await checkBrowser({ store: join(root, "store"), signal }, [
      { name: "Google Chrome", path: join(folder, "chrome") },
    ]).catch((error) => error);
    expect(failure).toBeInstanceOf(BrowserCheckFailure);
    expect(failure.message).toContain("don't all belong to root");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
