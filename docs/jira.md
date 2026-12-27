# Jira

Paws can take work from Jira Cloud issues. An admin first [installs the plugin](plugins.md#install-a-plugin) `@pmdroid/paws-plugin-jira` and then connects Jira. Jira Data Center and Server sites are refused.

## Connect

A workspace admin opens **Workspace › Integrations**, fills in the Jira settings under **Sources**, presses **Save settings**, then **Connect**:

- **Jira site**: the site name, such as `acme` or `acme.atlassian.net`.
- **Account email** and **API token**: the Jira account Paws acts as. Make the token at [id.atlassian.com](https://id.atlassian.com/manage-profile/security/api-tokens). The token is kept with the workspace's saved settings and is never shown again.
- **Start label**: adding this label to an issue asks Paws to start work on it. Labels match exactly, case included.
- **Projects** (optional): project keys separated by commas, such as `PAS, OPS`. Issues in other projects are ignored.
- **Sign-in client ID** and **secret** (optional): let members link their own Jira account. See [Link Jira accounts](#link-jira-accounts).
- **Status names** (optional): the Jira status Paws moves an issue to when work starts, is in review, is done or is cancelled. Paws leaves the status alone where a name is empty. When someone moves an issue to the cancelled status, Paws treats the work as cancelled; any other done status means it is completed.

Connecting registers a signed webhook on the site. Jira may let only an account with Jira admin rights register one. Without them, or when Paws has no public address, Paws still connects and searches for new start labels, edits and closed issues every 2 minutes instead, and Workspace › Integrations says why. Changing the start label or the projects takes a reconnect, so the webhook watches the new label.

The person who connects Jira is linked to the token's account. Anyone else who adds the start label must be an active workspace member who has linked their Jira account. In a workspace with Linear sign-in, a member whose Jira profile shares the same email with Paws needs no link. A label added by an app or an automation starts nothing.

## Link Jira accounts

Workspaces with GitHub sign-in need this, because Paws doesn't know their members' email addresses.

1. In the [Atlassian developer console](https://developer.atlassian.com/console/myapps/), create an OAuth 2.0 (3LO) app. Add the **User identity API** with the `read:me` scope.
2. Set its callback URL to `https://<your Paws address>/api/settings/issue-sources/jira/callback`.
3. Under **Distribution**, turn on sharing. Without it, only the app's owner can sign in.
4. Save the app's client ID and secret in the Jira settings under **Workspace › Integrations**.

Each member then opens **Settings › Your account › Tracker accounts**, selects **Link** for Jira and signs in. Paws reads the account ID once, checks that the account belongs to the connected site and discards the sign-in token.

## Starting work

Paws checks each start label against the rules above, then starts the work. While an issue linked as "is blocked by" is open, the work waits. Paws checks those issues again every 2 minutes, so the work may start shortly after the last one is done.

The issue shows how the work goes:

- a comment with the link to the Paws session, when Paws has a public address;
- a link to the pull request, which changes when the pull request closes or merges;
- the status you named for started, in review, done and cancelled work.

Paws tries an update again when Jira is unavailable, and the work doesn't wait for it. After 10 failed tries Paws skips that update. It leaves the status alone when someone closes the issue in Jira.

## Disconnect

Disconnecting deletes the webhook Paws registered. Revoke the API token at id.atlassian.com yourself; Jira has no way for Paws to revoke it.
