import {
  createTailscaleApi,
  isTailscaleApiError,
  PAWS_RUNNER_TAG,
  tailscaleCredentialKind,
  type TailscaleApi,
  type TailscaleApiOptions,
  type TailscaleCredentialKind,
} from "./api";

/* Why: A minted key only has to last until `tailscale up` on one VM, which times out after 120 s. A
 * short life keeps a key that leaked from a failed join from being worth anything.
 */
export const TAILNET_KEY_EXPIRY_SECONDS = 600;

export type TailnetJoinRefusal = "rejected" | "failed";

/* Security: The message is written here and never holds a key, a secret or a Tailscale answer. */
export class TailnetKeyError extends Error {
  constructor(
    message: string,
    readonly join: TailnetJoinRefusal,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "TailnetKeyError";
  }
}

export type TailnetKeys = {
  tag: string;
  mode(): Exclude<TailscaleCredentialKind, "unknown"> | null;
  configured(): boolean;
  authKey(vm: string, signal?: AbortSignal, previewTag?: string | null): Promise<string | null>;
  forgetDevice(vmId: string, signal?: AbortSignal): Promise<number>;
  api(): TailscaleApi | null;
};

export type TailnetKeysOptions = Omit<TailscaleApiOptions, "clientSecret"> & {
  read: () => string | null;
  tag?: string;
  keyExpirySeconds?: number;
  ephemeral?: boolean;
};

export function createTailnetKeys(options: TailnetKeysOptions): TailnetKeys {
  const tag = options.tag ?? PAWS_RUNNER_TAG;
  let cached: { secret: string; api: TailscaleApi } | null = null;

  const saved = () => {
    const value = options.read();
    const kind = tailscaleCredentialKind(value);
    return { value, kind: kind === "unknown" ? "auth-key" : kind } as const;
  };

  function api(): TailscaleApi | null {
    const { value, kind } = saved();
    if (value === null || kind !== "oauth-client") return null;
    if (cached?.secret !== value) {
      cached = {
        secret: value,
        api: createTailscaleApi({
          clientSecret: value,
          ...(options.fetch ? { fetch: options.fetch } : {}),
          ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
          ...(options.now ? { now: options.now } : {}),
        }),
      };
    }
    return cached.api;
  }

  return {
    tag,
    mode: () => saved().kind,
    configured: () => saved().value !== null,
    api,

    async authKey(vm, signal, previewTag) {
      const { value, kind } = saved();
      if (value === null) return null;
      if (kind !== "oauth-client") return value;
      try {
        const minted = await api()!.createAuthKey(
          {
            tags: previewTag && previewTag !== tag ? [tag, previewTag] : [tag],
            expirySeconds: options.keyExpirySeconds ?? TAILNET_KEY_EXPIRY_SECONDS,
            description: `Paws ${vm}`.slice(0, 50),
            preauthorized: true,
            ephemeral: options.ephemeral ?? false,
            reusable: false,
          },
          signal,
        );
        return minted.key;
      } catch (error) {
        if (signal?.aborted) throw error;
        const refused =
          isTailscaleApiError(error) &&
          error.status !== null &&
          error.status >= 400 &&
          error.status < 500;
        throw new TailnetKeyError(
          refused
            ? `Tailscale would not make an auth key for ${vm} with the OAuth client saved on the Tailscale page under Workspace › Plugins: ${error.message} An admin can check it there.`
            : `Paws could not reach Tailscale to make an auth key for ${vm}.`,
          refused ? "rejected" : "failed",
          { cause: error },
        );
      }
    },

    async forgetDevice(vmId, signal) {
      const client = api();
      const id = vmId.toLowerCase();
      if (client === null || !/^[0-9a-z]{26}$/.test(id)) return 0;
      const devices = await client.listDevices(signal);
      // Security: Only a Paws runner whose hostname ends in this VM's ID; never a person's machine.
      const owned = devices.filter(
        (device) =>
          device.tags.includes(tag) &&
          new RegExp(`(^|-)${id}(-\\d+)?$`).test(device.hostname.toLowerCase()),
      );
      for (const device of owned) await client.deleteDevice(device.id, signal);
      return owned.length;
    },
  };
}
