import { journalCaught } from "../journal";
import { accessSync, constants } from "node:fs";
import type { GitReader } from "../closeout-spec";
import { checkSecrets, isOwnedSecretName, secretFilesOnDisk } from "../credentials";
import { loadEnv, pawsPaths, type EnvSource, type VmProviderTokenStatus } from "../config";
import type { Db } from "../db";
import {
  realProbeFacts,
  type CodeHostFacts,
  type CodeHostHealth,
  type GitHubDoctorFacts,
  type ProbeFacts,
} from "./probe";

export type DoctorCheck = {
  name: string;
  label?: string;
  ok: boolean;
  detail: string;
  fix?: string;
  note?: boolean;
  /* Invariant: A warning passes, like a note, but the page shows it beside the problems. */
  warn?: boolean;
  /* Why: The plugin a row belongs to: a plugin ID such as "code-host:github", or a kind for the one
   * installed plugin of that kind. A row whose plugin isn't installed doesn't show.
   */
  owner?: string;
  // Why: The row only means something while the plugin its name starts with is installed.
  owned?: boolean;
  plugin?: DoctorPlugin;
};

export type DoctorPlugin = {
  id: string;
  label: string;
  version: string;
  checkedAt: number | null;
};

export type DoctorContext = {
  deployLagUnavailable?: string | null;
};

export type DoctorProbe = {
  which(bin: string): string | null;
  canWrite(dir: string): boolean;
  bunVersion: string | null;
  env: EnvSource;
  facts: ProbeFacts;
};

const FIX = {
  git: "Install git and put it on PATH.",
  bun: "Install Bun 1.4 or newer and run this process with bun.",
  home: "Create ~/.paws and make sure this user can write it.",
  config: "Fix the setting the detail names, then restart Paws.",
  workspace:
    'Run "paws setup-link", open the link and sign in with GitHub to become the first admin.',
  localWorkspace:
    "Restart Paws with PAWS_SIGN_IN=local, then read its log if the owner is still missing.",
  closeout: "Fix .agents/closeout.yaml on origin/main.",
  pawsConfig: "Add a valid .agents/paws.yaml on origin/main (at least `version: 1`)",
  repo: "Install a code host plugin under Workspace › Plugins, then choose repositories on its page.",
  codeHost: "Install a code host plugin under Workspace › Plugins, then restart Paws.",
  publicUrl: "Set PAWS_PUBLIC_URL to the public https origin.",
} as const;

const NOT_CONNECTED = "not connected; connect it on its page in Workspace › Plugins if you use it";

export function doctorChecks(probe: DoctorProbe, context: DoctorContext = {}): DoctorCheck[] {
  const env = loadEnv(probe.env);
  const paths = pawsPaths(env.home);
  const facts = probe.facts;
  const checks: DoctorCheck[] = [
    check("git", probe.which("git") !== null, probe.which("git") ?? "git is not on PATH", FIX.git),
    check(
      "bun",
      probe.bunVersion !== null,
      probe.bunVersion ?? "bun is not running this process",
      FIX.bun,
    ),
    check(
      "home",
      probe.canWrite(paths.home),
      probe.canWrite(paths.home) ? paths.home : `cannot write ${paths.home}`,
      FIX.home,
    ),
  ];
  if (facts.configError !== null)
    checks.push(check("config", false, facts.configError, FIX.config));
  if (facts.local)
    checks.push(localWorkspaceCheck(facts), {
      ...note("linear", NOT_CONNECTED),
      owned: true,
    });
  else checks.push(workspaceCheck(facts));
  checks.push(...codeHostRows(facts));
  checks.push(
    closeoutCheck(facts),
    ...(facts.local && facts.repos.length === 0
      ? [
          note(
            "repository",
            "no repository yet; add a folder or a repository before you start work",
          ),
        ]
      : repositoryChecks(facts)),
  );
  if (context.deployLagUnavailable && facts.codeHost !== null)
    checks.push({
      ...note("deploy-lag", `deploy lag can't be checked: ${context.deployLagUnavailable}`),
      owner: "code-host",
    });
  if (facts.secrets) checks.push(secretsCheck(facts.secrets), ...secretFileChecks(facts.secrets));
  for (const { id, label, status } of facts.vmKeys ?? []) {
    const fix = `Save a valid ${label} API key on its page under Workspace › Plugins (docs/create-vm.md).`;
    checks.push({ ...providerKeyCheck(id, label, status, fix), label });
  }

  if (facts.network) checks.push(check("network", facts.network.ok, facts.network.detail));
  if (facts.webhooks) {
    checks.push(
      check(
        "public-url",
        facts.publicUrl !== null && facts.publicUrl.startsWith("https://"),
        facts.publicUrl ?? "PAWS_PUBLIC_URL must be the public https origin",
        FIX.publicUrl,
      ),
    );
  }
  // Why: Webhooks only reach the code host plugin, so without it the row says nothing to act on.
  if (
    facts.codeHost !== null &&
    (facts.webhooks || facts.githubWebhookSecret || facts.githubDelivery)
  ) {
    const { name, label, texts } = facts.codeHost;
    const delivery = facts.githubDelivery ?? null;
    const row = `${name}-webhook`;
    checks.push({
      ...(facts.local && delivery === null
        ? note(row, texts.withoutWebhook)
        : check(
            row,
            delivery !== null,
            delivery === null
              ? `no signed ${label} webhook delivery has arrived`
              : `last ${delivery.event} delivery at ${new Date(delivery.receivedAt).toISOString()}`,
            texts.webhook,
          )),
      label: `${label} webhook`,
    });
  }
  return checks;
}

// Why: Keep a core problem visible even when a plugin reports success under the same name.
export function withSourceChecks(
  core: readonly DoctorCheck[],
  source: readonly DoctorCheck[],
): DoctorCheck[] {
  return [
    ...core.filter((row) => {
      const same = source.filter((item) => item.name === row.name);
      return same.length === 0 || (!row.ok && same.every((item) => item.ok));
    }),
    ...source,
  ];
}

export function formatDoctor(checks: readonly DoctorCheck[]): string {
  const lines = ["paws doctor"];
  for (const item of checks) {
    const label = item.warn ? "warning" : item.note ? "note" : item.ok ? "ok" : "missing";
    lines.push(`${label} ${item.name}: ${item.detail}`);
    if (!item.ok && item.fix) lines.push(`  fix: ${item.fix}`);
  }
  return lines.join("\n");
}

export async function realProbe(
  env: EnvSource,
  store: Db,
  git?: GitReader,
  codeHost?: CodeHostHealth,
): Promise<DoctorProbe> {
  const secretsDir = pawsPaths(loadEnv(env).home).secretsDir;
  const secrets = { ...checkSecrets(secretsDir), files: secretFilesOnDisk(secretsDir) };
  let facts: ProbeFacts;
  try {
    facts = { ...(await realProbeFacts(env, store, git, codeHost)), secrets };
  } catch (error) {
    if (secrets.failed.length === 0) throw error;
    throw new Error(formatDoctor([secretsCheck(secrets)]), { cause: error });
  }
  return {
    env,
    facts,
    bunVersion: typeof Bun === "undefined" ? null : Bun.version,
    which(bin) {
      const command = bin.split(/\s+/)[0];
      if (command === undefined || command.length === 0) return null;
      return Bun.which(command);
    },
    canWrite(dir) {
      try {
        accessSync(dir, constants.W_OK);
        return true;
      } catch (caughtError2) {
        journalCaught(
          caughtError2,
          "doctor.canWrite.accessSync",
          null,
          "prerequisite may be absent",
        );
        return false;
      }
    },
  };
}

const NO_CODE_HOST =
  "no code host plugin is running, so work on these repositories waits; install or update one and restart Paws";

// Invariant: Without a code host plugin its rows don't show. A chosen repository still needs one, so Paws says so.
function codeHostRows(facts: ProbeFacts): readonly DoctorCheck[] {
  const host = facts.codeHost;
  if (host === null)
    return facts.repos.length > 0 ? [check("code-host", false, NO_CODE_HOST, FIX.codeHost)] : [];
  if (host.app === null) return host.rows;
  if (facts.local && facts.githubDoctor.appId === null)
    return [{ ...note(host.name, NOT_CONNECTED), label: host.label }];
  const credentials = appCheck(facts.githubDoctor, host, host.app);
  return credentials.ok ? [credentials, ...host.rows] : [credentials];
}

function workspaceCheck(facts: ProbeFacts): DoctorCheck {
  return facts.workspace
    ? check("workspace", true, facts.workspace)
    : check("workspace", false, "no admin has signed in with GitHub yet", FIX.workspace);
}

function localWorkspaceCheck(facts: ProbeFacts): DoctorCheck {
  return facts.workspace
    ? check("workspace", true, facts.workspace)
    : check("workspace", false, "this local Paws has no workspace", FIX.localWorkspace);
}

function repositoryChecks({ repos, pawsConfig, codeHost }: ProbeFacts): DoctorCheck[] {
  const repoOk = repos.length > 0 && repos.every((repo) => /^[^/\s]+\/[^/\s]+$/.test(repo));
  // Why: Without a code host nobody can read the file, and the code host row says so.
  const unread = codeHost === null && repos.length > 0;
  const config = check(
    "paws-config",
    pawsConfig.ok,
    pawsConfig.detail,
    pawsConfig.ok ? undefined : FIX.pawsConfig,
  );
  return [
    ...(unread ? [] : [config]),
    check(
      "repository",
      repoOk,
      repoOk
        ? repos.join(", ")
        : repos.length === 0
          ? "no repository is chosen"
          : "repository must be owner/name",
      codeHost === null
        ? FIX.repo
        : `Connect ${codeHost.label} and choose repositories on its page in Workspace › Plugins.`,
    ),
  ];
}

function closeoutCheck(facts: ProbeFacts): DoctorCheck {
  if (facts.closeout.ok) return check("closeout", true, facts.closeout.detail);
  return check("closeout", false, facts.closeout.detail, facts.closeout.fix ?? FIX.closeout);
}

function appCheck(
  { appId, privateKeyReadable }: GitHubDoctorFacts,
  { name, texts }: CodeHostFacts,
  app: string,
): DoctorCheck {
  const row = { name: `${name}-app`, label: app };
  if (appId === null) return { ...row, ok: false, detail: `${app} id is required`, fix: texts.app };
  return privateKeyReadable
    ? { ...row, ok: true, detail: `app ${appId} configured (key saved in Settings)` }
    : { ...row, ok: false, detail: `${app} private key is not a usable key`, fix: texts.app };
}

function providerKeyCheck(
  name: string,
  label: string,
  status: VmProviderTokenStatus,
  fix: string,
): DoctorCheck {
  switch (status) {
    case "readable":
      return check(name, true, "token present and readable");
    case "absent":
      return note(name, `no ${label} key; Paws cannot create runner VMs on ${label}`);
    case "empty":
      return check(name, false, `the saved ${label} key is empty`, fix);
    case "unreadable":
      return check(name, false, `the saved ${label} key cannot be read`, fix);
  }
}

function note(name: string, detail: string): DoctorCheck {
  return { name, ok: true, detail, note: true };
}

function secretsCheck(secrets: NonNullable<ProbeFacts["secrets"]>): DoctorCheck {
  const key = process.env.PAWS_SECRET_KEY ? "PAWS_SECRET_KEY" : "the .envelope-key file";
  if (secrets.failed.length > 0 && !secrets.failed.some(isOwnedSecretName))
    return {
      name: "secrets",
      ok: false,
      note: true,
      detail: `${secrets.failed.join(", ")} in ${secrets.where} aren't Paws secrets and can't be decrypted with the current key`,
      fix: "Remove them: they aren't used.",
    };
  return check(
    "secrets",
    secrets.failed.length === 0,
    secrets.failed.length === 0
      ? `${secrets.count} read from ${secrets.where} with ${key}`
      : `${key} does not decrypt ${secrets.failed.join(", ")} in ${secrets.where}`,
    "Set PAWS_SECRET_KEY to the base64 of the .envelope-key these secrets were written with.",
  );
}

function secretFileChecks({ files }: NonNullable<ProbeFacts["secrets"]>): DoctorCheck[] {
  if (files === undefined) return [];
  const checks: DoctorCheck[] = [];
  if (files.kept > 0)
    checks.push(
      check(
        "secret-files",
        false,
        `${files.kept} secret ${files.kept === 1 ? "file" : "files"} still on disk besides the table`,
        "Paws journals at startup why it kept each file. Save the right value through Paws, then restart it.",
      ),
    );
  if (files.retired.length > 0)
    checks.push(
      note(
        "secret-files-retired",
        `retired copies in ${files.retired.join(", ")} are still usable secrets on this host; Paws deletes a folder at startup once it is 24 hours old, its files decrypt from the table and the previous start completed`,
      ),
    );
  return checks;
}

function check(name: string, ok: boolean, detail: string, fix?: string): DoctorCheck {
  return fix === undefined ? { name, ok, detail } : { name, ok, detail, fix };
}
