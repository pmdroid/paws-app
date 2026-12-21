import { createRateLimiter, type RateLimitRule } from "../workspace";

/** Files one member may upload per hour, across the New work form and the work item page. */
const WORK_FILE_UPLOAD_RATE = {
  name: "work-files.upload.member",
  limit: 120,
  windowMs: 60 * 60_000,
} as const satisfies RateLimitRule;
/** Upload requests read at once in the process. */
const WORK_FILE_UPLOAD_SLOTS = 4;

export const TOO_MANY_UPLOADS = "Too many uploads. Try again later.";
const TOO_MANY_AT_ONCE = "Too many uploads at once. Try again in a few seconds.";

/** Who uploads: one member of one workspace. */
export type UploadMember = { workspaceId: string; userId: string };

export type UploadAdmission =
  | { ok: true; release(): void }
  | { ok: false; error: string; retryAfterSeconds: number };

const memberKey = (member: UploadMember): string => `${member.workspaceId}:${member.userId}`;

/** Whether the declared body length is one the body reader refuses on its own. */
function lengthRefused(request: Request, maxBytes: number): boolean {
  const length = request.headers.get("content-length");
  return length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes);
}

/**
 * The upload limits every upload path shares: files per member per hour, and upload requests read
 * at once. They are kept in memory and reset when the process restarts.
 */
export function createUploadLimits({
  now = Date.now,
  slots = WORK_FILE_UPLOAD_SLOTS,
}: { now?: () => number; slots?: number } = {}) {
  const rate = createRateLimiter(WORK_FILE_UPLOAD_RATE, now);
  let reading = 0;
  return {
    rate,
    /**
     * Takes a reading slot for one upload request before its body is read. A body length the
     * reader refuses takes no slot and counts nothing, so the reader answers as it does today. A
     * refused request has its body cancelled unread.
     */
    admit(request: Request, member: UploadMember, maxBytes: number): UploadAdmission {
      if (lengthRefused(request, maxBytes)) return { ok: true, release: () => undefined };
      const refuse = (error: string, retryAfterSeconds: number): UploadAdmission => {
        if (!request.body?.locked) void request.body?.cancel().catch(() => undefined);
        return { ok: false, error, retryAfterSeconds };
      };
      const decision = rate.check(memberKey(member));
      if (!decision.allowed) return refuse(TOO_MANY_UPLOADS, decision.retryAfterSeconds);
      if (reading >= slots) return refuse(TOO_MANY_AT_ONCE, 5);
      reading++;
      let released = false;
      return {
        ok: true,
        release() {
          if (released) return;
          released = true;
          reading--;
        },
      };
    },
    /** Counts the files of one request. Null when they fit the hour, else seconds to wait. */
    take(member: UploadMember, files: number): number | null {
      for (let index = 0; index < files; index++) {
        const decision = rate.take(memberKey(member));
        if (!decision.allowed) return decision.retryAfterSeconds;
      }
      return null;
    },
  };
}

export type UploadLimits = ReturnType<typeof createUploadLimits>;

/** The one set of limits the process shares. */
export const uploadLimits: UploadLimits = createUploadLimits();
