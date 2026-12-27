import { journal, journalCaught } from "../journal";

type ReleaseFetch = (url: string, init: RequestInit) => Promise<Response>;

export const LATEST_RUNNER_RELEASE_URL = "https://github.com/pmdroid/paws-app/releases/latest";

const RUNNER_PACKAGES_URL = "https://get.paws.boo/apt/dists/stable/main/binary-amd64/Packages";

export async function latestRunnerRelease(
  fetcher: ReleaseFetch = (url, init) => fetch(url, init),
): Promise<string | null> {
  // Why: A Paws that never connected GitHub shouldn't call it to learn its own runner's version.
  return (await latestPackagedRunner(fetcher)) ?? (await latestGitHubRelease(fetcher));
}

async function latestPackagedRunner(fetcher: ReleaseFetch): Promise<string | null> {
  try {
    const response = await fetcher(RUNNER_PACKAGES_URL, { signal: AbortSignal.timeout(10_000) });
    if (response.ok) {
      const versions = (await response.text())
        .split(/\n\s*\n/)
        .filter((entry) => /^Package: paws-runner$/m.test(entry))
        .flatMap((entry) => /^Version: (\d+\.\d+\.\d+)$/m.exec(entry)?.[1] ?? []);
      const latest = versions.toSorted(Bun.semver.order).at(-1);
      if (latest) return latest;
    }
    journal(`runner_release_lookup_failed url=${RUNNER_PACKAGES_URL} status=${response.status}`);
    return null;
  } catch (caughtError1) {
    journalCaught(caughtError1, "release.latestPackagedRunner.fetcher", null);
    return null;
  }
}

async function latestGitHubRelease(fetcher: ReleaseFetch): Promise<string | null> {
  try {
    const response = await fetcher(LATEST_RUNNER_RELEASE_URL, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    const location = response.headers.get("location") ?? "";
    const match = /\/releases\/tag\/v(\d+\.\d+\.\d+)$/.exec(location);
    if (response.status >= 300 && response.status < 400 && match) return match[1]!;
    journal(
      `runner_release_lookup_failed url=${LATEST_RUNNER_RELEASE_URL} status=${response.status} location=${JSON.stringify(location)}`,
    );
    return null;
  } catch (caughtError1) {
    journalCaught(caughtError1, "release.latestGitHubRelease.fetcher", null);
    return null;
  }
}

const RELEASE_DOWNLOADS = "https://github.com/pmdroid/paws-app/releases/download";

/* Why: Reads the checksum file each runner release publishes beside its Debian package, so a VM
 * that installs the package on first boot can refuse any other file.
 */
export async function runnerPackageSha256(
  version: string,
  architecture: "amd64" | "arm64",
  fetcher: ReleaseFetch = (url, init) => fetch(url, init),
): Promise<string | null> {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return null;
  const file = `paws-runner_${version}_${architecture}.deb`;
  const url = `${RELEASE_DOWNLOADS}/v${version}/${file}.sha256`;
  try {
    const response = await fetcher(url, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) {
      journal(`runner_checksum_lookup_failed url=${url} status=${response.status}`);
      return null;
    }
    const text = (await response.text()).slice(0, 1024);
    const match = /^([a-f0-9]{64})\s+\*?(\S+)\s*$/.exec(text.trim());
    if (match && match[2] === file) return match[1]!;
    journal(`runner_checksum_lookup_failed url=${url} reason=format`);
    return null;
  } catch (caughtError1) {
    journalCaught(caughtError1, "release.runnerPackageSha256.fetcher", null);
    return null;
  }
}
