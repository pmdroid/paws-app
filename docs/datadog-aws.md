# Datadog through AWS (experimental)

When Paws runs on AWS, a workspace admin can connect Datadog without giving Paws a Datadog key. Paws assumes an IAM role in your account. It signs an STS `GetCallerIdentity` request with that role and sends it to Datadog. Datadog checks the request with AWS and looks up your AWS identity mapping. It then returns a short-lived token for the service account the mapping names. Paws keeps that token in memory only, so no Datadog API key, application key or access token is ever stored.

This needs **Settings › Experimental › Slack agent and connections**. With the switch off, `/api/settings/datadog-federation` answers 404, and Paws neither offers the tool nor requests tokens. Saved settings are kept.

## Who can use it

- Paws runs on AWS and its workload can assume a role in your account.
- Your Datadog organization is on a commercial site: `us1`, `us3`, `us5`, `eu1`, `ap1`, `ap2` or `uk1`. Datadog for Government has no AWS identity mappings.
- The AWS account is in Datadog's AWS integration. Datadog refuses the role otherwise.

If any of these is missing, connect Datadog with a scoped service token instead. Create an expiring service access token for the same service account with only **Monitors Read** and save it in the Datadog token connection (`/api/settings/datadog`), which offers the same `datadog.search_monitors` read. Paws never falls back to a token, or to a person's account, by itself.

## Set it up

Paws does not create or change AWS roles or Datadog mappings. You do these steps yourself.

1. Create a Datadog service account with only the **Monitors Read** permission. Note its UUID or email address.
2. Create the IAM role. Its trust policy lets the Paws workload assume it with the external ID that Paws shows after you save. Reading Datadog needs no role permissions, because AWS always allows `GetCallerIdentity`.
3. Save the setup with `PUT /api/settings/datadog-federation` as a workspace admin. Send `site`, `orgUuid`, `serviceAccount`, `service`, `env`, `roleArn`, `accountId`, `region` and `confirmServiceAccount: true`. `service` and `env` are one Datadog tag value each, with no wildcards. Leave out `externalId` and Paws issues one. To move to another site, disconnect first. Saving any other change clears the read test, and tools already handed to an agent stop reading until it passes again.
4. Copy `connected.roleSessionArn` from the answer. It looks like `arn:aws:sts::<account>:assumed-role/<role>/paws-<connection>`. Create a Datadog AWS identity mapping (`POST /api/v2/cloud_auth/aws/persona_mapping`) with that ARN as `arn_pattern` and the service account as `account_identifier`. Use the exact ARN so the mapping covers only this connection.
5. Run `POST /api/settings/datadog-federation/test`.

`GET /api/settings/datadog-federation` shows the requirements, the steps with your values filled in, the saved setup, the last read test, and what is blocking use.

## What the read test checks

Each time Paws requests a token, it checks that:

- AWS answers as the configured account and role.
- Datadog returns a token for the configured organization.
- `/api/v2/current_user` reports the configured service account. A mapping to a person is refused.

The test then runs one real monitor search. The tool is offered only after a test passes for the current setup and connection. Saving again, or a change to the connection, clears the result.

## What agents can read

The tool is `datadog.search_monitors` on the REST API (`/api/v1/monitor/search`), the same operation as the token connection. It searches `service:<service> env:<env>`. It drops any monitor that isn't tagged with exactly that service and environment. Answers carry only each monitor's ID, name, status, type and priority.

As with every connection, a shared tool grant has to name the destination, the operation, the resource `<service>@<env>` and the model provider. A grant for another resource is refused before Paws contacts Datadog.

Federated tokens are used with Datadog's REST API only. Paws doesn't send them to Datadog's hosted MCP server.

## Tokens, expiry and disconnect

Paws caches each token by workspace, connection revision and setup. It renews the token a minute before expiry, and only for a read that the switch and a grant still allow. If Datadog rejects a token early, that read fails and Paws drops the token. It doesn't retry. The next read, which is authorized again, gets a new token.

`DELETE /api/settings/datadog-federation`, or disconnecting under `/api/settings/connections`, stops all further requests. A stale token is never reused.

## Verify in a sandbox

Before you rely on it, check federation against a sandbox organization on the site you plan to use:

1. Use a sandbox Datadog organization on that site, a sandbox AWS account in its AWS integration, and a monitor tagged `service:paws-sandbox` and `env:sandbox`.
2. Follow the setup above with `service` `paws-sandbox` and `env` `sandbox`. Run the read test and confirm it reports one monitor in scope.
3. Delete the identity mapping in Datadog. Wait for the current token to expire (about 15 minutes), then run the read test again. It should fail with `no_mapping`.
4. Disconnect and confirm in Datadog's audit trail that no further requests came from the service account.
