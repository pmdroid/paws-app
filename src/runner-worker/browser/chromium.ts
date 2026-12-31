import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { trustedCheckInstall } from "../isolated-guest";
import type { SealedLaunchFile } from "../sealed-launch";
import { keptDownload, type ToolTransport } from "../tool";
import { BrowserCheckFailure } from "./failure";

/* Invariant: The build that the installed playwright-core expects. `chromium.test.ts` compares them. */
export const CHROMIUM_VERSION = "156.0.8078.4";
const MOUNT = "/driver/chromium";
const ARCHIVE = "/driver/chromium.zip";

/* Why: Boat's VMs ship Google Chrome, exe.dev's ship the headless shell. The first one found is used. */
const INSTALLED = [
  { name: "Google Chrome", path: "/opt/google/chrome/chrome" },
  { name: "Chrome Headless Shell", path: "/headless-shell/headless-shell" },
];

const DOWNLOADS: Partial<
  Record<NodeJS.Architecture, { folder: string; platform: string; sha256: string }>
> = {
  x64: {
    folder: "chrome-headless-shell-linux64",
    platform: "linux64",
    sha256: "c3e50596aef52c58f8fda3c6b3411c33d34c88b177b3ed1c2243359fd3b8ba20",
  },
  arm64: {
    folder: "chrome-headless-shell-linux-arm64",
    platform: "linux-arm64",
    sha256: "81ab9d4d3c301dc5fdfb6c541b9e6632b16fc819a6a854460f40a76fe2b2c476",
  },
};
const ARCHIVE_BYTES = 200 * 1024 * 1024;

export type CheckBrowser = Readonly<{
  name: string;
  executable: string;
  mounts: readonly string[];
  /* Why: The archive is unpacked inside the sandbox, so no other process can change the files. */
  archive?: { path: string; folder: string };
  files: readonly SealedLaunchFile[];
}>;

export async function checkBrowser(
  options: { store: string; signal: AbortSignal; arch?: NodeJS.Architecture } & ToolTransport,
  installed: readonly { name: string; path: string }[] = INSTALLED,
): Promise<CheckBrowser> {
  const found = installed.find(({ path }) => existsSync(path));
  if (found) {
    let folder: string;
    try {
      folder = trustedCheckInstall(dirname(found.path), true);
    } catch {
      throw new BrowserCheckFailure(
        `${found.name} on this VM can't be used, because its files don't all belong to root.`,
      );
    }
    return {
      name: found.name,
      executable: join(MOUNT, basename(found.path)),
      mounts: ["--ro-bind", folder, MOUNT],
      files: [],
    };
  }
  const arch = options.arch ?? process.arch;
  const build = DOWNLOADS[arch];
  if (!build)
    throw new BrowserCheckFailure("There is no browser to download for this VM's processor.");
  const name = "Chrome Headless Shell";
  try {
    const { path, bytes } = await keptDownload(
      {
        name,
        url: `https://storage.googleapis.com/chrome-for-testing-public/${CHROMIUM_VERSION}/${build.platform}/${build.folder}.zip`,
        sha256: build.sha256,
      },
      { ...options, limit: ARCHIVE_BYTES },
    );
    return {
      name,
      executable: join(MOUNT, build.folder, "chrome-headless-shell"),
      mounts: [],
      archive: { path: ARCHIVE, folder: MOUNT },
      files: [
        {
          source: path,
          dest: ARCHIVE,
          sha256: build.sha256,
          sizeBytes: bytes.length,
          mode: "0400",
        },
      ],
    };
  } catch (error) {
    options.signal.throwIfAborted();
    throw new BrowserCheckFailure(
      `The browser for page checks could not be downloaded: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
