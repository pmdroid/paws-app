# Workspace webhooks

In **Workspace → Webhooks**, use **Connect a receiver** to send selected work events from all projects in
the workspace, including issues without a Linear project. See [One-time receiver setup](#one-time-receiver-setup).
Paws keeps follow-ups of Linear issues out of workspace webhooks because receivers cannot verify team access.
Existing subscriptions keep their scope, event selections, and delivery history under
**Subscriptions**.

The authenticated admin API still supports custom subscriptions scoped to all projects or one
Linear project. A project that Paws has not mapped may not be available for custom setup. Receiver
callbacks must be public HTTPS hostnames on port 443, with no credentials, query, or fragment.
Paws rejects redirects and private or special-purpose DNS answers. A Tailscale hostname under
`ts.net` may also resolve to its tailnet address, so a receiver on your tailnet works when the Paws
host is on the same tailnet. Keep signing secrets on the
receiver, not in the URL. Rotation issues a new secret and disables the subscription until the
receiver is verified again.

## Receiver protocol

Paws sends an HTTPS POST with `Content-Type: application/json`:

| Header                      | Value                                                                                                                                                  |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Paws-Webhook-Subscription` | Subscription ID                                                                                                                                        |
| `Paws-Webhook-Id`           | Stable event ID, also present in the body                                                                                                              |
| `Paws-Webhook-Timestamp`    | Unix time in seconds of the current attempt                                                                                                            |
| `Paws-Webhook-Signature`    | `v1=` followed by the lowercase hexadecimal HMAC-SHA256 of `timestamp + "." + eventId + "." + rawBody`, using the signing secret as literal UTF-8 text |
| `Paws-Webhook-Challenge`    | Present only for a test                                                                                                                                |

Verify the signature against the exact raw bytes (do not parse and reserialize first), compare it
in constant time, and reject timestamps outside your replay window (for example, five minutes in
either direction). Check the event ID against the signed body and deduplicate by event ID for the
configured subscription after successful processing. Return a 2xx only when you have accepted the
event. The signed test body contains exactly `version: 1`, `id`, and `type: "webhook.test"`. Respond
with 2xx and echo the received challenge in the response's `Paws-Webhook-Challenge` header. Response
bodies are ignored. A test contains no project or issue details.

## Runtime events (version 1)

Every event contains `version`, `id`, `type`, `occurred_at` (UTC ISO timestamp), `workspace_id`,
`project_id`, and `data`. `project_id` is the work's project: the Linear project for work from a
Linear issue, or the project set on the work item for work with no issue. It is `null` when the work
has no project; only a subscription for all projects receives those. Every `data` object has
`item_id` and `item_key` (the Paws work item and its key) and `item_url` (the item's page in the
Paws dashboard). Events queued before Paws added the item fields are sent without them.

Work from a Linear issue also has `issue_id` (Linear UUID) and `issue_key`, with the same names and
values as before. Work that has no issue, such as work started in Paws, has neither field, and its
`url` is the item's page in Paws wherever the table below says Linear. Use `item_id` to match events
for the same work. Work with no issue belongs to the workspace of the person who started it; when
that person is a member of more than one workspace, Paws sends no events for it.

| Type                  | Other fields in `data`                                               | Meaning                                                                                                                                                                                                                                                           |
| --------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `question.opened`     | `question_id`, `answer_url` (Paws), `url` (Linear or Paws)           | The work waits on a person: an agent or clarification question, Closeout asking for help, spent review rounds, or a risk approval before the merge, whose `answer_url` opens the approval on the item page. Paws checks the wait is still current before sending. |
| `question.answered`   | `question_id`, `url` (Linear or Paws)                                | A wait announced by `question.opened` was answered. The answer itself is not sent.                                                                                                                                                                                |
| `pull_request.opened` | `pull_number`, `url` (GitHub)                                        | Paws recorded the pull request for the work. Sent once per pull request, not each time Paws publishes to it again.                                                                                                                                                |
| `pull_request.ready`  | `pull_number`, `head` (Git SHA), `url` (GitHub)                      | The accepted head passed the checks required by the active merge path. This records readiness at a point in time, not a request to merge or a guarantee the PR is still open.                                                                                     |
| `pull_request.merged` | `pull_number`, `merge_sha` when known, `url` (GitHub)                | GitHub confirmed the merge and Paws finished the work.                                                                                                                                                                                                            |
| `item.failed`         | `reason` (a short code such as `run_failed`), `url` (Linear or Paws) | The work stopped as failed. Paws does not send the event if the work was restarted before delivery. The failure text is not sent.                                                                                                                                 |
| `item.cancelled`      | `url` (Linear or Paws)                                               | The work was cancelled.                                                                                                                                                                                                                                           |

A subscription receives only the types it selected. New types may be added to version 1, so ignore
types you do not handle. Question events describe a change in question state in the work's
current session. A question event is not proof that the question is still open, and not
permission to answer it.

Events do not include issue descriptions, question or answer text, failure text, transcripts, or
credentials. Runtime delivery is asynchronous and can be duplicated or reordered. Paws attempts
delivery up to five times on temporary failures, including timeouts, HTTP 429, and 5xx. Other
non-2xx statuses fail delivery. Disabling, rotating, or removing a subscription also drops unsent
events from its previous revision. Recent delivery outcomes are visible in the workspace settings;
there is no automatic historical replay.

## One-time receiver setup

In **Webhooks → Connect a receiver**, a workspace admin can create a setup code for selected events from all projects, including issues without a project. A receiver can filter by project after receipt. The setup API also continues to accept an explicit Linear project UUID for project-scoped receivers; send `projectId: null` for workspace-wide scope. Optionally pin the receiver's public HTTPS origin. The code expires after ten minutes. It cannot read issues, start work, or manage other subscriptions. Treat it like a password until it expires; don't put it in a URL, chat, or log.

The receiving service generates a random 32-byte signing secret, encodes it as 64 lowercase hex characters, and securely stages it locally before redeeming the code. It submits `{"url":"https://receiver.example/path","secret":"…" }` to `POST /api/webhook-setup/v1/redeem` using `Authorization: Bearer <setup-code>` and `Content-Type: application/json`. The receiver can assert the code's scope with `expectedProjectId`: send a Linear project UUID for that exact project, or explicit `null` for all projects. Omit it if no scope assertion is needed. An assertion cannot change the grant. The callback then receives the ordinary signed `webhook.test` event and must authenticate it, return 2xx, and echo `Paws-Webhook-Challenge`.

Paws keeps the subscription disabled until that test passes. The response includes the authoritative workspace and subscription identifiers, `subscription.projectId` (a UUID or `null` for all projects), events and revision, but never the signing key. A receiver waiting for that response should temporarily decline ordinary events with a retryable 503, not drop or act on them. If the response is lost or a test temporarily fails, replay the same request with the same URL and key before expiry; it cannot create another subscription or bind the code to a different callback. Revoke a pending code to discard its untouched draft. Revoking a code does not disconnect an enabled subscription; manage that separately under **Webhooks**.
