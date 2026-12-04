import type { MiseRelease, MisePlatform } from "./bootstrap";

export const PINNED_MISE_VERSION = "2026.11.10";

export const PINNED_MISE: Readonly<Record<MisePlatform, MiseRelease>> = {
  "linux-x64": {
    version: PINNED_MISE_VERSION,
    sha256: "b603a4f48563fc379a794d9ea2cf9f709ed276c9141068604cb0c59fa3e674a9",
    platform: "linux-x64",
  },
  "linux-arm64": {
    version: PINNED_MISE_VERSION,
    sha256: "86ef275d541c5243cd20b1c0fcd16810e5f3601113d8db09278d0608617a3833",
    platform: "linux-arm64",
  },
};
