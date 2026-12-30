import type { HostAddresses } from "../../../../src/plugins/api";

export const GITHUB_ADDRESSES: HostAddresses = {
  repository: "https://github.com/{repository}",
  clone: "https://github.com/{repository}.git",
  commit: "https://github.com/{repository}/commit/{commit}",
  branch: "https://github.com/{repository}/tree/{branch}",
  change: "https://github.com/{repository}/pull/{number}",
  file: "https://github.com/{repository}/blob/{commit}/{path}",
  account: "https://github.com/{login}",
  connection: "https://github.com/settings/installations/{id}",
};
