import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { ProofContext } from "../harness";

const OWN = new Set(["127.0.0.1", "localhost", "0.0.0.0"]);
const CODE_HOST_OR_TRACKER =
  /^git |^https?:\/\/([^/]*\.)?(github\.com|githubusercontent\.com|ghcr\.io|linear\.app)(\/|$)/i;

/* Why: Paws catches many failed requests and goes on, so a refusal alone would hide a call. This
 * records every address outside this computer before it refuses it, and the proof reads the list.
 */
export function refuseNetwork(root: string, answer: (url: URL) => Response | null = () => null) {
  const bin = join(root, "refused-bin");
  const log = join(root, "refused-git.log");
  mkdirSync(bin, { recursive: true });
  const git = join(bin, "git");
  writeFileSync(
    git,
    `#!/bin/sh
remote=
for word in "$@"; do
  case "$remote$word" in
    clone|fetch|pull|push|ls-remote) remote=remote: ;;
    remote:'${root}'/*) exec /usr/bin/git "$@" ;;
  esac
done
[ -z "$remote" ] && exec /usr/bin/git "$@"
printf 'git %s\\n' "$*" >> '${log}'
echo 'fatal: this computer has no network' >&2
exit 128
`,
  );
  chmodSync(git, 0o755);
  const path = process.env.PATH;
  process.env.PATH = [bin, path].join(delimiter);

  const requests: string[] = [];
  const answered: string[] = [];
  const native = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (OWN.has(url.hostname)) return await native(input, init);
      const fake = answer(url);
      if (fake !== null) {
        answered.push(url.origin + url.pathname);
        return fake;
      }
      requests.push(url.origin + url.pathname);
      throw new Error(`Refused ${url.origin}`);
    },
    { preconnect: native.preconnect },
  );
  const refused = () => [
    ...requests,
    ...(existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []),
  ];
  return {
    path: process.env.PATH,
    answered,
    refused,
    expectNoCodeHostOrTracker(proof: Pick<ProofContext, "expect">) {
      const calls = refused();
      proof.expect(
        "nothing asked GitHub or Linear for anything",
        !calls.some((call) => CODE_HOST_OR_TRACKER.test(call)),
        { refused: [...new Set(calls)] },
      );
    },
    restore() {
      globalThis.fetch = native;
      process.env.PATH = path;
    },
  };
}
