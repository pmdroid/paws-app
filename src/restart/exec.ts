import { compiled } from "../assets";
import { journal, journalCaught } from "../journal";

type Execve = (file: string, args: readonly string[], env: Record<string, string>) => never;
type Current = {
  execPath: string;
  argv: readonly string[];
  execArgv: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
  binary: boolean;
};

const execve = (process as { execve?: Execve }).execve;

export const canStartAgain = () => typeof execve === "function";

/* Why: Bun lists the options from BUN_OPTIONS among its own and reads that variable again after a restart, so without this each restart would add them once more. */
function ownOptions({ execArgv, env }: Pick<Current, "execArgv" | "env">): readonly string[] {
  const added = env.BUN_OPTIONS?.trim().split(/\s+/) ?? [];
  return added.length > 0 && added.every((option, index) => execArgv[index] === option)
    ? execArgv.slice(added.length)
    : execArgv;
}

export function commandToStartAgain(current: Current): string[] {
  const { execPath, argv } = current;
  return current.binary
    ? [execPath, ...argv.slice(2)]
    : [execPath, ...ownOptions(current), ...argv.slice(1)];
}

/* Invariant: The program comes first, also as its own first argument. */
export const commandOfPaws = () => {
  const { execPath, argv, execArgv, env } = process;
  return commandToStartAgain({ execPath, argv, execArgv, env, binary: compiled() });
};

/* Why: The new Paws takes the place of this process and keeps its number. So the terminal, systemd or container that started Paws still watches and stops the right process, and the new one loads all plugin code from the start. */
export function startAgain(
  replace: Execve | undefined = execve,
  exit: (code: number) => void = (code) => process.exit(code),
): void {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  try {
    if (!replace) throw new Error("This version of Bun can't replace the running program.");
    replace(process.execPath, commandOfPaws(), env);
  } catch (error) {
    journalCaught(error, "restart.startAgain", null);
    journal("Paws stopped but could not start again. Start it yourself.");
    // Invariant: A status other than 0 makes systemd start Paws again.
    exit(1);
  }
}
