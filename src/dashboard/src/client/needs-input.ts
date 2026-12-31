import {
  APPROVALS_API_PATH,
  NEEDS_INPUT_API_PATH,
  parseApprovalListResponse,
  parseNeedsInputResponse,
  type NeedsInputResponse,
} from "../contract";
import { journalCaught } from "../journal";

export function createNeedsInput(
  changed?: (list: NeedsInputResponse | null) => void,
  fetchImpl: (url: URL, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
) {
  const saving = new Set<string>();
  let token = 0;
  let current: NeedsInputResponse | null = null;
  const publish = (at: number, list: NeedsInputResponse | null) => {
    if (at !== token || JSON.stringify(list) === JSON.stringify(current)) return;
    current = list;
    changed?.(list);
  };
  return {
    current: () => current,
    async seen(engine: string, itemId: string, csrf: string) {
      const result = current?.results?.find((row) => row.itemId === itemId);
      if (!result || saving.has(itemId)) return;
      saving.add(itemId);
      try {
        const url = new URL(NEEDS_INPUT_API_PATH + "/seen", engine);
        url.searchParams.set("itemId", itemId);
        url.searchParams.set("endedAt", String(result.endedAt));
        const response = await fetchImpl(url, {
          method: "POST",
          headers: { "x-paws-csrf": csrf },
          keepalive: true,
        });
        if (response.ok && current?.results?.includes(result)) await this.refresh(engine);
      } catch (error) {
        journalCaught(error, "needsInput.seen", itemId);
      } finally {
        saving.delete(itemId);
      }
    },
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

export function createApprovalCount(
  changed: (count: number) => void,
  fetchImpl: (url: URL, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
) {
  let token = 0;
  return {
    reset() {
      token += 1;
      changed(0);
    },
    async refresh(engine: string) {
      const at = ++token;
      try {
        const response = await fetchImpl(new URL(APPROVALS_API_PATH, engine), {
          cache: "no-store",
          headers: { Accept: "application/json" },
        });
        if (response.status !== 200) {
          if (at === token && [401, 403, 404].includes(response.status)) changed(0);
          return;
        }
        const parsed = parseApprovalListResponse(await response.json());
        if (at === token && parsed.ok)
          changed(parsed.response.approvals.filter((entry) => entry.mayAnswer).length);
      } catch (error) {
        journalCaught(error, "approvalCount.refresh", null);
      }
    },
  };
}
