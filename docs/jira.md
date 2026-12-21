# Jira

Paws can take work from Jira Cloud issues. The Jira source ships with Paws and is offered while **Workspace → Experimental → Plugin system** is on. Jira Data Center and Server sites are refused.

## Connect

A workspace admin opens **Workspace › Integrations**, fills in the Jira settings under **Sources**, presses **Save settings**, then **Connect**:

- **Jira site**: the site name, such as `acme` or `acme.atlassian.net`.
- **Account email** and **API token**: the Jira account Paws acts as. Make the token at [id.atlassian.com](https://id.atlassian.com/manage-profile/security/api-tokens). The token is kept with the workspace's saved settings and is never shown again.
- **Start label**: adding this label to an issue asks Paws to start work on it. Labels match exactly, case included.
- **Projects** (optional): project keys separated by commas, such as `PAS, OPS`. Issues in other projects are ignored.
- **Status names** (optional): the Jira status Paws moves an issue to when work starts, is in review, is done or is cancelled. Paws leaves the status alone where a name is empty. When someone moves an issue to the cancelled status, Paws treats the work as cancelled; any other done status means it is completed.

Connecting registers a signed webhook on the site. Jira may let only an account with Jira admin rights register one. Without them, or when Paws has no public address, Paws still connects and searches for new start labels every 2 minutes instead, and Workspace › Integrations says why. Changing the start label or the projects takes a reconnect, so the webhook watches the new label.

The person who connects Jira is linked to the token's account. Anyone else who adds the start label must be an active workspace member whose Jira profile shares the same email with Paws. A label added by an app or an automation starts nothing.

## Starting work

Paws checks each start label against the rules above and records the request, but this version refuses to start the work: Paws doesn't yet have a start command for issues from a source plugin. When a start goes through, Paws comments on the issue with the link to its session, edits that one comment if it posts the link again, and moves the issue to the started status named in the settings.

## Disconnect

Disconnecting deletes the webhook Paws registered. Revoke the API token at id.atlassian.com yourself; Jira has no way for Paws to revoke it.
