import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/* Why: `gh` moves an older config to its newest form on first use. That costs a question to the
 * code host, so both files are written in that form.
 */
const CONFIG = (socketPath: string) => `version: "1"
git_protocol: https
prompt: disabled
http_unix_socket: ${JSON.stringify(socketPath)}
`;

// Security: `gh` refuses to run without a token. This one is a word that opens nothing.
const HOSTS = `github.com:
    git_protocol: https
    user: paws
    oauth_token: paws
    users:
        paws:
            oauth_token: paws
`;

export type GitHubReadConfig = { directory: string; close(): void };

export function openGitHubReadConfig(directory: string, socketPath: string): GitHubReadConfig {
  const close = () => rmSync(directory, { recursive: true, force: true });
  close();
  mkdirSync(directory, { mode: 0o700 });
  chmodSync(directory, 0o700);
  const files = { "config.yml": CONFIG(socketPath), "hosts.yml": HOSTS };
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(directory, name), text, { mode: 0o600, flag: "wx" });
    chmodSync(join(directory, name), 0o600);
  }
  return { directory, close };
}
