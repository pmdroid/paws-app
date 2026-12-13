export {
  DatadogFederationError,
  NO_FEDERATION_FALLBACK,
  checkFederation,
  sessionArn,
} from "./config";
export { fakeDatadog, type FakeDatadogAccount } from "./fake";
export {
  SEARCH_MONITORS,
  openDatadogFederation,
  type DatadogFederation,
  type DatadogFederationStatus,
} from "./service";
