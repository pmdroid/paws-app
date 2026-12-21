import {
  NEEDS_INPUT_API_PATH,
  parseNeedsInputResponse,
  type NeedsInputResponse,
} from "../contract";
import { journalCaught } from "../journal";

/**
 * The reader's Needs your input list: the waits on work they started. It feeds the count on
 * Questions in the sidebar and the section at the top of the Questions page.
 */
export function createNeedsInput(
  changed?: (list: NeedsInputResponse | null) => void,
  fetchImpl: (url: URL, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
) {
  let token = 0;
  let current: NeedsInputResponse | null = null;
  const publish = (at: number, list: NeedsInputResponse | null) => {
    if (at !== token || JSON.stringify(list) === JSON.stringify(current)) return;
    current = list;
    changed?.(list);
  };
  return {
    current: () => current,
    /** Forgets the list a previous reader saw; a late answer for them is dropped. */
    reset() {
      publish(++token, null);
    },
    async refresh(engine: string) {
      const at = ++token;
      try {
        const response = await fetchImpl(new URL(NEEDS_INPUT_API_PATH, engine), {
          cache: "no-store",
          headers: { Accept: "application/json" },
        });
        if (response.status === 401 || response.status === 403 || response.status === 404)
          return publish(at, null);
        if (response.status !== 200) return;
        const parsed = parseNeedsInputResponse(await response.json());
        if (parsed.ok) publish(at, parsed.response);
      } catch (error) {
        journalCaught(error, "needsInput.refresh", null);
      }
    },
  };
}
