import { journal, journalCaught } from "../journal";
import type { ExeDevFetch } from "./client";

export const LATEST_RUNNER_RELEASE_URL = "https://github.com/pmdroid/paws-app/releases/latest";

export async function latestRunnerRelease(
  fetcher: ExeDevFetch = (url, init) => fetch(url, init),
): Promise<string | null> {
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
    journalCaught(caughtError1, "release.latestRunnerRelease.fetcher", null);
    return null;
  }
}
