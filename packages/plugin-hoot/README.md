# Hoot for Paws

Hoot starts work for a member in one Paws workspace. The member signs in
to Paws and approves the link. Paws checks membership again on every write.
Hoot can read the status of work it started there. A person merges the pull
request.

[Install the plugin](https://github.com/pmdroid/paws-app/blob/main/docs/plugins.md#install-a-plugin) `@pmdroid/paws-plugin-hoot`, then
set the following in the Paws web service environment:

- Set `PAWS_PUBLIC_URL` to the HTTPS origin of this Paws deployment.
- Set `PAWS_HOOT_CALLBACK_URL` to the exact HTTPS Hoot callback ending in
  `/auth/paws/callback` with no query string or fragment.
- Set `PAWS_HOOT_WORKSPACE_ID` to the Paws workspace ID.
- Set `PAWS_HOOT_TOKEN_SHA256` to the verifier of a fresh service bearer.

Generate the bearer and verifier in a trusted shell. Set `workspace` and
`callback` to the exact values above before running this with shell tracing off:

```sh
token=$(openssl rand -hex 32)
printf '%s\0%s\0%s\0%s' paws-hoot-token-v3 "$workspace" "$callback" "$token" \
  | openssl dgst -sha256 -r
```

Store only the first output field in Paws, and transfer the bearer directly
to Hoot's encrypted connection through your normal secret handling process.
Then unset it. Restart Paws and test the connection in Hoot.

If your previous setup used a Linear project, keep the settings bound to
its bearer and set `PAWS_HOOT_CREATES=paws_work` before restarting. This
keeps the team access check. Ask people to link their Paws accounts in Hoot.
Check Workspace › Plugins for any sign-ins that need manual revocation.

For service bearer rotation, replace the verifier in Paws, restart every
web instance, then replace the bearer in Hoot and have users relink. To
change the approved scope, disconnect Hoot and remove its old channel grants
and pending approvals. Disable the old Paws configuration and restart all
web instances before setting a new scope and a new bearer. Do not migrate
old approvals to a new destination.

## Upgrade or roll back

Keep the current plugin file and the current service environment before you
upgrade. Install the updated Paws version, then update Hoot under
**Workspace › Plugins**. Paws picks up the package while running. Restart
each web instance if you change its environment. Keep the workspace,
callback, verifier and public address unchanged to preserve pending approvals,
links and webhook subscriptions. Test the connection in Hoot. Retry any
interrupted request with its original request ID and content.

If you need to roll back, remove the new Hoot package, install the previously
saved compatible file, and restore your previous Paws version if needed.
Restart the web service on older versions. Requests return 404 while the
package is absent. Work that already started continues and still needs a
person to merge it. Keep the saved links and webhook subscriptions in place.

## Service requests

All service calls use `Authorization: Bearer <token>` over HTTPS.

| Method and path                                 | Behavior                                                                                                                                                                  |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/integrations/hoot/v1/connection`      | Returns `creates` set to `paws_work`.                                                                                                                                     |
| `POST /api/integrations/hoot/v1/links/start`    | Starts a ten-minute browser authorization with `state` and `code_challenge` (S256).                                                                                       |
| `POST /api/integrations/hoot/v1/links/exchange` | Trades a single-use `code` and `code_verifier` for `user_grant` and `expires_at` (Unix milliseconds).                                                                     |
| `POST /api/integrations/hoot/v1/links/revoke`   | Revokes the grant in `X-Paws-User-Grant`.                                                                                                                                 |
| `POST /api/integrations/hoot/v1/work`           | Requires `X-Paws-User-Grant`. Starts the work through Paws's start command and returns `item_id`, `key`, `status` and `url`, the full address of the work's page in Paws. |
| `GET /api/integrations/hoot/v1/work/{item_id}`  | Returns the same fields for work Hoot started in this workspace. Other work returns 404.                                                                                  |

The request takes `request_id` (64 lowercase hex characters), `title`
(1–200 characters), `description` (1–20,000 characters) and an optional
`repository` as `owner/repo`, which must be a repository the workspace
connected. Leave it out to choose the repository later. The same request ID
from the same member returns the same work. A reused ID with different
content returns 409. Each web process accepts up to 12 writes per minute.

Hoot receives the work's events through [workspace webhooks](https://github.com/pmdroid/paws-app/blob/main/docs/workspace-webhooks.md).
Work with no issue names `item_id` and no issue fields, so match events by
`item_id`.
