import type { RepositoryBinding } from "./repository";
import { isRepositoryName } from "./work-scope";

const PARTS = {
  repository: ["repository"],
  /* Invariant: What runners clone from. */
  clone: ["repository"],
  commit: ["repository", "commit"],
  branch: ["repository", "branch"],
  change: ["repository", "number"],
  file: ["repository", "commit", "path"],
  account: ["login"],
  connection: ["id"],
} as const;

type Part = keyof typeof PARTS;
type Values<P extends Part> = Readonly<Record<(typeof PARTS)[P][number], string | number>>;

/* Invariant: The web addresses of a code host. Each names its values in braces, such as
 * "https://host.example/{repository}/commit/{commit}". `connection` is where an admin changes what
 * Paws may reach, and `account` is a person's page.
 */
export type HostAddresses = Readonly<Record<Part, string>>;

/* Why: Links are made in many places that know no plugin, and also while the plugin is off. The whole
 * Paws has one code host, so it reads the saved addresses once when it starts.
 */
let current: HostAddresses | null = null;

export function useHostAddresses(addresses: HostAddresses | null): void {
  current = addresses;
}

/* Security: These become links for people and the address a runner clones from, so each one has to
 * stay on a site that the plugin named.
 */
export function hostAddressesOf(value: unknown, hosts?: readonly string[]): HostAddresses | null {
  if (typeof value !== "object" || value === null) return null;
  const given = value as Record<string, unknown>;
  const checked: Partial<Record<Part, string>> = {};
  for (const [part, names] of Object.entries(PARTS) as [Part, readonly string[]][]) {
    const template = given[part];
    if (typeof template !== "string" || !URL.canParse(template)) return null;
    const { protocol, host, username, password, origin } = new URL(template);
    if (protocol !== "https:" || username || password || !template.startsWith(`${origin}/`))
      return null;
    if (hosts && !hosts.includes(host)) return null;
    const used = [...template.matchAll(/\{(\w+)\}/g)].map(([, name]) => name!);
    if (used.length !== names.length || names.some((name) => !used.includes(name))) return null;
    checked[part] = template;
  }
  return checked as HostAddresses;
}

/* Invariant: Null when Paws never had a code host, or the values name no repository of one. */
export function hostAddress<P extends Part>(part: P, values: Values<P>): string | null {
  const all: Readonly<Record<string, string | number>> = values;
  if (!current || ("repository" in all && !isRepositoryName(String(all.repository)))) return null;
  if (Object.values(all).includes("")) return null;
  return current[part].replace(/\{(\w+)\}/g, (_, name: string) =>
    String(all[name]).split("/").map(encodeURIComponent).join("/"),
  );
}

const READ: Readonly<Record<string, string>> = {
  repository: "[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?",
  number: "[1-9][0-9]*",
};

/* Why: The other way round. Null for an address that isn't one of the code host's. */
export function readHostAddress<P extends "repository" | "clone" | "change">(
  part: P,
  address: string,
): Record<(typeof PARTS)[P][number], string> | null {
  if (!current) return null;
  const pattern = current[part]
    .split(/(\{\w+\})/)
    .map((piece) => {
      const name = /^\{(\w+)\}$/.exec(piece)?.[1];
      return name ? `(?<${name}>${READ[name]})` : piece.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  const found = new RegExp(`^${pattern}/?(?:[/?#].*)?$`, "i").exec(address)?.groups;
  return found ? ({ ...found } as Record<(typeof PARTS)[P][number], string>) : null;
}

export function hostedRepository(owner: string, repo: string): RepositoryBinding | null {
  const remoteUrl = hostAddress("clone", { repository: `${owner}/${repo}` });
  return remoteUrl === null ? null : { owner, repo, remoteUrl };
}
