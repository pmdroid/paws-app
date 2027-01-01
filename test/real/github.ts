import { z } from "zod";
import type { Http } from "./vm-account";

const pulls = z.array(
  z.object({
    number: z.number(),
    merged_at: z.string().nullable(),
    head: z.object({ sha: z.string() }),
  }),
);

/* Why: The test repository is public, so these reads need no key. GitHub allows 60 of them an hour,
 * so a run asks only after Paws says that the work is merged.
 */
export function publicRepository(repository: string, http: Http = (url, init) => fetch(url, init)) {
  async function read(path: string, accept: string): Promise<Response> {
    const response = await http(`https://api.github.com/repos/${repository}/${path}`, {
      method: "GET",
      headers: { accept, "user-agent": "paws-real-run" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok)
      throw new Error(`GitHub answered ${response.status} to ${path.split("?")[0]}.`);
    return response;
  }

  return {
    async pullsOf(branch: string) {
      const head = `${repository.split("/")[0]}:${branch}`;
      const query = new URLSearchParams({ head, state: "all" });
      const answer = await read(`pulls?${query}`, "application/vnd.github+json");
      return pulls.parse(await answer.json());
    },
    async file(path: string): Promise<string> {
      return (await read(`contents/${path}`, "application/vnd.github.raw+json")).text();
    },
  };
}

export type PublicRepository = ReturnType<typeof publicRepository>;
