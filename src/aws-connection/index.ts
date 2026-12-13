export { sdkAwsApi, type AwsApi, type AwsSessionCredentials } from "./api";
export { AwsConnectionError, checkConfig, newExternalId, type AwsConnectionConfig } from "./config";
export { fakeAwsApi, type FakeAwsCall } from "./fake";
export {
  AwsAccessError,
  openAwsSessions,
  type AwsSession,
  type AwsSessionKey,
  type AwsSessions,
} from "./sessions";
export { default as AWS_ROLE_TEMPLATE } from "./role-template.json";
export {
  AwsQueryError,
  awsToolSource,
  openAwsCloudWatchTools,
  sdkCloudWatchApi,
  type AwsToolBinding,
  type CloudWatchApi,
  type LogCountRequest,
  type MetricRequest,
} from "./tools";
