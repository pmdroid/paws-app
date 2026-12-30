import { journalCaught } from "../journal";
import { PLUGIN_PAGES_PATH, type PluginPageProblem } from "../plugin-pages";

/* Why: No problem means that the page itself gave no answer, for example without a connection. */
export type Problem = { problem: PluginPageProblem | null; error: string };
export type Answer<T> = { value: T } | Problem;

export async function pluginPageRequest<T>(
  path: string,
  init: RequestInit & { signal: AbortSignal },
): Promise<Answer<T>> {
  try {
    const response = await fetch(PLUGIN_PAGES_PATH + path, { cache: "no-store", ...init });
    const body = (await response.json()) as T & Partial<Problem>;
    if (response.ok) return { value: body };
    return { problem: body.problem ?? null, error: body.error ?? "Paws gave no answer." };
  } catch (caught) {
    if (!init.signal.aborted) journalCaught(caught, "plugin-page-requests.pluginPageRequest", null);
    return { problem: null, error: "Paws couldn't be reached." };
  }
}
