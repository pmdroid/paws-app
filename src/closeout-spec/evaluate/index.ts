export { evaluate, decisionExit, INVALID_INVOCATION_EXIT } from "./evaluate";
export type { EvaluateRequest } from "./evaluate";

export {
  CLOSEOUT_REFERENCE_NAME,
  CLOSEOUT_REFERENCE_VERSION,
  PAWS_CLOSEOUT_NAME,
  PAWS_CLOSEOUT_VERSION,
  producerTrusted,
  trustedProducers,
} from "./trust";
export type { EvaluateTrust, TrustedProducer } from "./trust";
