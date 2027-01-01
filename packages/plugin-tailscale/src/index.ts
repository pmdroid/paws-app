export {
  createTailscaleApi,
  isTailscaleApiError,
  PAWS_RUNNER_TAG,
  TAILSCALE_API_URL,
  tailscaleClientId,
  tailscaleCredentialKind,
  TailscaleApiError,
  type TailscaleApi,
  type TailscaleApiOptions,
  type TailscaleAuthKey,
  type TailscaleCreateKey,
  type TailscaleCredentialKind,
  type TailscaleDevice,
  type TailscaleFetch,
} from "./api";
export {
  createTailnetKeys,
  TAILNET_KEY_EXPIRY_SECONDS,
  TailnetKeyError,
  type TailnetJoinRefusal,
  type TailnetKeys,
  type TailnetKeysOptions,
} from "./keys";
export { checkTailnetSetup, readPolicy, type TailnetSetupCheck } from "./check";
export { tailscaleComputer } from "./computer";
export { createFakeTailscale, type FakeTailscale, type FakeTailscaleKey } from "./fake";
export { createTailscalePackage as default } from "./plugin";
