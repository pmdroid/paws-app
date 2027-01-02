/* Invariant: Measured on Bun 1.4.4. A limit on bytes alone doesn't bound what a JSON body takes. */
const PER_BODY_BYTE = 2;
const PER_CHECKED_BYTE = 4;
const PER_PART = 900;

export type NoRoom = "busy" | "too-large";
export type TakeParts = (parts: number) => NoRoom | null;

export type RequestHold = Readonly<{
  check<T>(body: Uint8Array, act: (take: TakeParts) => T): T | NoRoom;
  release(body?: Uint8Array<ArrayBuffer>): void;
}>;
export type RequestMemory = Readonly<{ hold(maxBytes: number): RequestHold | NoRoom }>;

/* Invariant: One per server, because all requests share its limit. */
export function createRequestMemory({
  limit = 256 * 1024 * 1024,
  collect = () => Bun.gc(true),
}: { limit?: number; collect?: () => void } = {}): RequestMemory {
  let held = 0;
  let left = 0;
  let checking = 0;
  const fits = (bytes: number) => {
    // Why: A full collection stops the server, so it runs only when the next step needs the room.
    if (left > 0 && held + left + checking + bytes > limit) {
      collect();
      left = 0;
    }
    return held + left + checking + bytes <= limit;
  };
  return {
    hold(maxBytes) {
      const own = maxBytes * PER_BODY_BYTE;
      if (own > limit) return "too-large";
      if (!fits(own)) return "busy";
      held += own;
      let released = false;
      return {
        check(body, act) {
          if (released || body.byteLength > maxBytes)
            throw new Error("The body is outside of the memory held for it.");
          const take = (bytes: number): NoRoom | null => {
            // Why: Waiting for other requests doesn't help one that needs more than everything.
            if (own + checking + bytes > limit) return "too-large";
            if (!fits(bytes)) return "busy";
            checking += bytes;
            return null;
          };
          // Invariant: A check is synchronous, so no other one runs before this `finally`.
          try {
            return take(body.byteLength * PER_CHECKED_BYTE) ?? act((n) => take(n * PER_PART));
          } finally {
            left += checking;
            checking = 0;
          }
        },
        release(body) {
          if (released) return;
          released = true;
          held -= own;
          // Why: Small Buffers share one pool, and freeing it would empty the other ones.
          const whole = body && body.byteLength === body.buffer.byteLength;
          if (whole) body.buffer.transfer(0);
          // Why: The copy that `fetch` made, or a body that isn't freed here, stays until a collection.
          left += whole ? maxBytes : own;
        },
      };
    },
  };
}
