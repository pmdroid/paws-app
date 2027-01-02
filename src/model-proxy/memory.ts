import { MOST_PARTS } from "./formats";

const PART_BYTES = 900;

/* Why: Measured on Bun 1.4.4. The decoded text and its parsed strings take up to two bytes each for each byte of the
 * request, and each part up to 900 bytes.
 */
const checkBytes = (size: number, parts: number) => 4 * size + parts * PART_BYTES;
// Why: The costliest part is some bytes long, so a small request can't hold the most parts.
const mostCheckBytes = (size: number) => checkBytes(size, Math.min(MOST_PARTS, size / 8));
// Why: `fetch` copies the body before it sends it.
const bodyBytes = (size: number) => 2 * size;
// Why: While a request is checked, its copy is not there yet.
const checkRoom = (size: number) => mostCheckBytes(size) - size;

/* Security: Counts all that requests take in this server's memory: the bodies, the one check that runs at a time, and
 * what earlier ones left behind. JavaScript frees that late, so a limit on the bodies alone would not hold.
 */
export function createRequestMemory(limit: number) {
  const unchecked = new Map<symbol, number>();
  let bodies = 0;
  let garbage = 0;
  const collectFor = (bytes: number) => {
    if (bodies + garbage + bytes <= limit) return;
    Bun.gc(true);
    garbage = 0;
  };

  return {
    /* Invariant: Null when it doesn't fit. Later the check of each request that got in fits too. */
    take(size: number) {
      const check = Math.max(checkRoom(size), ...unchecked.values());
      if (bodies + bodyBytes(size) + check > limit) return null;
      collectFor(bodyBytes(size));
      const id = Symbol();
      unchecked.set(id, checkRoom(size));
      bodies += bodyBytes(size);
      const bytes = new Uint8Array(size);
      return {
        bytes,
        /* Invariant: `read` is synchronous and keeps nothing of the request, so two checks never add up. */
        check(read: () => number) {
          const most = mostCheckBytes(size);
          collectFor(checkRoom(size));
          garbage += most;
          const parts = read();
          garbage -= most - Math.min(most, checkBytes(size, parts));
          unchecked.delete(id);
          // Why: The copy for the provider comes now, and it may not fit beside what the check left.
          collectFor(0);
        },
        release() {
          // Why: Ended calls can keep their bytes from being collected. This frees them at once.
          bytes.buffer.transfer(0);
          unchecked.delete(id);
          bodies -= bodyBytes(size);
          garbage += bodyBytes(size);
        },
      };
    },
  };
}
