import * as fs from "node:fs";
import { delimiter, join } from "node:path";
import { journalCaught } from "../journal";

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

export function writeRuntimeBashEnv(tmp: string, binPaths: readonly string[]): string | undefined {
  if (!binPaths.length) return undefined;
  const pinned = binPaths.join(delimiter);
  const content = `# Written by the Paws runner for this turn: the pinned runtime bin folders go first.
case ":$PATH:" in ${quote(`:${pinned}:`)}*) ;; *) PATH=${quote(pinned)}"\${PATH:+:$PATH}"; export PATH ;; esac
`;
  try {
    const path = join(fs.mkdtempSync(join(tmp, ".paws-bash-env-")), "env");
    fs.writeFileSync(path, content, { flag: "wx", mode: 0o600 });
    return path;
  } catch (error) {
    journalCaught(error, "bash-env.write", null, "shells keep the PATH /etc/profile sets");
    return undefined;
  }
}
