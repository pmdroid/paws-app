# AWS (experimental)

With **Settings › Experimental › Slack agent and connections** on, a workspace admin can connect one AWS account through a read-only IAM role. Paws holds no AWS keys for the account. It assumes the role for 15 minutes at a time with an external ID that only this connection knows, and checks with STS that the session belongs to the account and role you named before it reads anything. With the switch off, every AWS route answers 404 and stored connections stay as they are.

The role allows CloudWatch metric data and Logs Insights queries on the log groups you name, in the stack's region only. It can't write, list resources or read other services.

Datadog can also authenticate this role through an identity mapping, so Paws reads Datadog monitors without a stored Datadog token ([Datadog through AWS federation](slack.md#through-aws-workload-identity-federation)).

## Before you start

Paws calls STS as its own AWS identity, which the AWS SDK finds on the Paws host: an instance profile, a container role or the usual environment and profile settings. The role you create trusts that identity, so you need its IAM role ARN, `arn:aws:iam::<paws-account>:role/<name>`. On the Paws host, `aws sts get-caller-identity` prints it as `arn:aws:sts::<paws-account>:assumed-role/<name>/<session>`; use the `iam` form with the same account and role name (and the role's path, if it has one).

## Install the stack

1. `POST /api/settings/aws/setup` answers with an external ID (`paws-` and 32 hex digits) and the CloudFormation template. Calling it again returns the same ID until a connection uses it, so a stack you are still creating keeps working.
2. Save the template as a file and create a stack from it in the AWS account and region Paws should read. **CloudFormation › Create stack › With new resources › Upload a template file** does this. Fill in:

   | Parameter             | Value                                                          |
   | --------------------- | -------------------------------------------------------------- |
   | `TrustedPrincipalArn` | The IAM role ARN Paws runs as.                                 |
   | `ExternalId`          | The external ID from step 1.                                   |
   | `LogGroupNames`       | The log groups Paws may query, by exact name, comma-separated. |
   | `RoleName`            | Optional. Defaults to `PawsCloudWatchRead`.                    |

   Acknowledge that the stack creates an IAM role, and create it.

3. Copy the `RoleArn` output. A role created with a path, such as `arn:aws:iam::222233334444:role/paws/readers/PawsCloudWatchRead`, works as it is.

## Connect

`POST /api/settings/aws` takes `roleArn`, `accountId`, `region`, `logGroups` and `namespaces`. Name the same log groups as the stack and any CloudWatch metric namespaces, by exact name, at most 20 of each and at least one in total. The region must be a commercial AWS region.

Paws refuses the request with 400 when the role ARN belongs to another account than `accountId`, and with 422 when it can't assume the role or the session answers as another account or role. Nothing is stored in either case. When the check passes, Paws stores the connection with the external ID sealed, and the next setup call issues a new external ID.

Each AWS account can have one live connection per workspace. Connecting an account that is already connected answers 409 before Paws calls AWS; disconnect the old connection first.

`GET /api/settings/aws` lists the AWS connections with their account, role, region and pinned names, and the external ID waiting for a stack, if any. It never shows a stored external ID or session credentials.

## Disconnect

`DELETE /api/settings/aws/<connection-id>`, or `DELETE /api/settings/connections/<connection-id>`, marks the connection disconnected and drops any session Paws has cached for it, so no later read uses the old credentials. Sessions Paws already handed out expire within 15 minutes.

Disconnecting doesn't change anything in AWS. To stop Paws from reaching the account even with a stored external ID, also remove the trust.

## Remove the trust

Delete the stack in **CloudFormation**. That deletes the role and its trust policy, and AssumeRole fails for Paws from then on. Sessions already issued keep working until they expire, at most 15 minutes later; to end them sooner, open the role in **IAM** before deleting the stack and use **Revoke active sessions**.

To keep the role for something else, edit its trust policy instead and remove the statement whose principal is the Paws role ARN and whose condition names the `paws-…` external ID.
