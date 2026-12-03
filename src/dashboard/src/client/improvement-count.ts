import { IMPROVEMENT_ATTENTION_PATH, parseAttention } from "../improvements";
import { journalCaught } from "../journal";

export function createImprovementCount(
  counted?: (total: number) => void,
  fetchImpl: (url: URL, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
) {
  let countToken = 0;
  const count = (token: number, total: number) => {
    if (token === countToken) counted?.(total);
  };
  return {
    begin: () => ++countToken,
    publish: count,
    /** Clears the count a previous reader saw; a late answer for them is dropped. */
    resetCount() {
      count(++countToken, 0);
    },
    async refreshCount(nextEngine: string) {
      const token = ++countToken;
      try {
        const response = await fetchImpl(new URL(IMPROVEMENT_ATTENTION_PATH, nextEngine), {
          cache: "no-store",
          headers: { Accept: "application/json" },
        });
        if (response.status === 401 || response.status === 403) return count(token, 0);
        if (response.status !== 200) return;
        const parsed = parseAttention(await response.json());
        if (parsed.ok) count(token, parsed.value.counts.total);
      } catch (error) {
        journalCaught(error, "improvements.refreshCount", null);
      }
    },
  };
}
