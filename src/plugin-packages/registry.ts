import { z } from "zod";

export const NPM_REGISTRY_URL = "https://registry.npmjs.org";

type NpmVersion = { integrity: string | null };
type NpmFetchResult =
  | { status: "not-found" }
  | { status: "ok"; versions: Record<string, NpmVersion> };

export type NpmRegistry = {
  fetchPackage(name: string, signal?: AbortSignal): Promise<NpmFetchResult>;
};

export type RegistryFetch = (url: string, init: RequestInit) => Promise<Response>;

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const MAX_DOCUMENT_BYTES = 128 * 1024 * 1024;

const versionDocument = z.object({
  dist: z.object({ integrity: z.string().optional() }).optional().catch(undefined),
});
const packageDocument = z.object({ versions: z.record(z.string(), z.unknown()).catch({}) });

export function createNpmRegistry(
  options: { fetch?: RegistryFetch; baseUrl?: string; timeoutMs?: number } = {},
): NpmRegistry {
  const request = options.fetch ?? ((url, init) => fetch(url, init));
  const base = (options.baseUrl ?? NPM_REGISTRY_URL).replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? 120_000;
  return {
    async fetchPackage(name, signal) {
      if (!PACKAGE_NAME.test(name)) throw new Error(`Invalid npm package name ${name}`);
      const timeout = AbortSignal.timeout(timeoutMs);
      const response = await request(`${base}/${name.replace("/", "%2F")}`, {
        headers: { accept: "application/json" },
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (response.status === 404) {
        await response.body?.cancel();
        return { status: "not-found" };
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`npm registry answered ${response.status} for ${name}`);
      }
      const declared = Number(response.headers.get("content-length") ?? "0");
      if (declared > MAX_DOCUMENT_BYTES) throw new Error(`npm document for ${name} is too large`);
      const text = await response.text();
      if (text.length > MAX_DOCUMENT_BYTES)
        throw new Error(`npm document for ${name} is too large`);
      const versions: Record<string, NpmVersion> = {};
      const document = packageDocument.parse(JSON.parse(text));
      for (const [version, raw] of Object.entries(document.versions)) {
        const parsed = versionDocument.safeParse(raw);
        if (parsed.success) versions[version] = { integrity: parsed.data.dist?.integrity ?? null };
      }
      return { status: "ok", versions };
    },
  };
}

export function createFakeNpmRegistry() {
  const packages = new Map<string, Record<string, unknown>>();
  const fetchFake: RegistryFetch = async (url) => {
    const versions = packages.get(decodeURIComponent(new URL(url).pathname.slice(1)));
    return versions ? Response.json({ versions }) : new Response(null, { status: 404 });
  };
  return {
    registry: createNpmRegistry({ fetch: fetchFake, baseUrl: "https://registry.test" }),
    publish(name: string, version: string, document: unknown) {
      packages.set(name, { ...packages.get(name), [version]: document });
    },
  };
}
