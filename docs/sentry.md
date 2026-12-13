# Sentry (experimental)

With **Settings › Experimental › Slack agent and connections** on, a workspace admin can connect Sentry so the Slack agent can read issues from projects the admin approved. The connection belongs to the Paws workspace, not to the admin who set it up, so it keeps working after they leave. No one needs a personal Sentry token. With the switch off, every Sentry route answers 404 and stored connections stay as they are.

Paws only reads from Sentry. It doesn't resolve, assign or comment on issues, and it creates no alerts or notifications.

## Create the Sentry app

Create an unpublished Sentry integration in the Sentry organization that owns the projects. **Organization Settings › Developer Settings › Public Integration** creates one. Until Sentry reviews it, only the organization that created it can install it, which is enough for a pilot.

- **Permissions**: **Issue & Event: Read** (`event:read`) and nothing else.
- **Redirect URL**: `https://<paws>/oauth/sentry/callback`.
- **Webhook URL**: `https://<paws>/webhooks/sentry`, with the **installation** webhook on.

On the Paws server, set:

| Variable               | Value                                          |
| ---------------------- | ---------------------------------------------- |
| `SENTRY_CLIENT_ID`     | The integration's client ID.                   |
| `SENTRY_CLIENT_SECRET` | The integration's client secret.               |
| `SENTRY_APP_SLUG`      | The integration's slug, as in its install URL. |

These values stay on the server. The dashboard can't set or show them.

Before you offer the integration to other Sentry organizations, publish it and pass Sentry's integration review. Paws doesn't publish it for you.

## Install

`POST /api/workspaces/sentry/install` takes the region (`https://us.sentry.io` or `https://de.sentry.io`), the organization slug and 1 to 20 numeric project IDs. It answers with Sentry's install URL for the integration. The URL carries a one-use state that expires after ten minutes and works only for the admin and browser session that started it. The request can't name a redirect URL, a wildcard or all projects.

When Sentry sends the admin back, Paws:

1. Refuses a missing, used, expired or foreign state, an organization other than the one named, and an installation already connected to another Paws workspace.
2. Exchanges the grant for a token on the server.
3. Lists one issue from each named project in that organization and region. Every answer must succeed and name the project asked for.

Paws stores the connection only when all of these pass. A failed check leaves nothing behind. Paws seals the token with the workspace's connection secrets and never shows it. Each install, failure and removal is in the workspace audit under `sentry.*`.

A workspace has one Sentry installation at a time. To install again, disconnect it first under `/api/settings/connections`.

## Projects

`PUT /api/workspaces/sentry/<connection>/projects` replaces the approved project IDs. It runs the same check with the connection's token and keeps the old list when the check fails.

Approving a project doesn't expose it on its own. A shared tool grant still has to name the Slack channel, the operation, the project ID and the model provider. Paws answers a read only when the grant allows it and the project is still approved for that connection.

## What the Slack agent can read

- `sentry.list_issues`: up to 25 issues in one approved project, with an optional Sentry search. The project filter is always set. A search that names a project or organization is refused.
- `sentry.get_issue`: one issue by numeric ID. Paws refuses it when Sentry says the issue belongs to another project.

Paws checks the project of every issue Sentry returns and refuses the whole answer if one doesn't match. Answers carry only the issue ID, short ID, title, culprit, level, status, event and user counts, first and last seen, the Sentry link and the project ID and slug. Events, stack traces, tags, request bodies, headers, user data and replays never leave Paws.

## Tokens and removal

Sentry installation tokens last eight hours. Paws renews one before a read when it expires within ten minutes. It signs a short-lived JWT with the client secret, as Sentry recommends, and doesn't send the refresh token. Reads that race the renewal share one renewal. A renewal that fails leaves the old token, and reads are refused once it expires.

When the integration is uninstalled in Sentry, Sentry's signed `installation.deleted` webhook revokes the connection. Paws checks the `Sentry-Hook-Signature` HMAC against the client secret and answers 401 to anything else. Repeating the webhook changes nothing.

## Service account

If the app can't be installed, an admin can use a Sentry service account limited to the approved projects instead. Give it **Issue & Event: Read** only. `POST /api/workspaces/sentry/service-account` takes the region, organization, project IDs and the account's token. Paws runs the same check before storing the token, and it never renews it. Remove it the same way as an installation.

Sentry's hosted MCP server isn't used. Paws reads through the API above.
