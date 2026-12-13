export { sdkAwsApi, type AwsApi, type AwsSessionCredentials } from "./api";
export {
  AwsConnectionError,
  checkConfig,
  checkRole,
  newExternalId,
  roleName,
  type AwsConnectionConfig,
  type AwsRole,
} from "./config";
export { signCallerIdentity, sigV4Authorization, type CallerIdentityProof } from "./proof";
export { fakeAwsApi, type FakeAwsCall } from "./fake";
export {
  AwsAccessError,
  openAwsSessions,
  type AwsSession,
  type AwsSessionKey,
  type AwsSessions,
} from "./sessions";
export { default as AWS_ROLE_TEMPLATE } from "./role-template.json";
