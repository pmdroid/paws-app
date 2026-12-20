# Workspace webhooks

Use **Workspace → Webhooks** to send work events to an external service. A workspace
administrator chooses the event types and, optionally, one Linear project. A subscription left on
**All projects** receives events from every issue in the workspace, including issues that have no
Linear project. The project list comes from Paws's local workspace/project/team mapping; a project
that Paws has not seen may not appear yet.

Create a subscription, copy its signing secret (shown once), and configure your receiver. Then
test it and enable it. The endpoint must be a public HTTPS hostname on port 443, with no credentials,
query, or fragment. Paws rejects redirects and destinations with private or special-purpose DNS
answers. Keep the signing secret on your server, not in the URL. Rotation issues a new secret and
disables the subscription until you test and enable it again. To change the endpoint, project, or event
selection, create a replacement subscription and remove the old one.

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
`project_id`, and `data`. `project_id` is the Linear project of the issue, or `null` when the issue
has no project; only a subscription for all projects receives those. Every `data` object has
`issue_id` (Linear UUID) and `issue_key`.

| Type                  | Other fields in `data`                                       | Meaning                                                                                                                                                                       |
| --------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `question.opened`     | `question_id`, `url` (Linear)                                | An agent or clarification question opened. Paws checks the question is still current before sending.                                                                          |
| `question.answered`   | `question_id`, `url` (Linear)                                | A question announced by `question.opened` was answered. The answer itself is not sent.                                                                                        |
| `pull_request.opened` | `pull_number`, `url` (GitHub)                                | Paws recorded the pull request for the issue. Sent once per pull request, not each time Paws publishes to it again.                                                           |
| `pull_request.ready`  | `pull_number`, `head` (Git SHA), `url` (GitHub)              | The accepted head passed the checks required by the active merge path. This records readiness at a point in time, not a request to merge or a guarantee the PR is still open. |
| `pull_request.merged` | `pull_number`, `merge_sha` when known, `url` (GitHub)        | GitHub confirmed the merge and Paws finished the work.                                                                                                                        |
| `item.failed`         | `reason` (a short code such as `run_failed`), `url` (Linear) | The work stopped as failed. Paws does not send the event if the work was restarted before delivery. The failure text is not sent.                                             |
| `item.cancelled`      | `url` (Linear)                                               | The work was cancelled.                                                                                                                                                       |

A subscription receives only the types it selected. New types may be added to version 1, so ignore
types you do not handle. Question events describe a change in question state on the original
Linear session. Their `url` links to the issue, not to a specific question or to an answer
endpoint. The event is not proof that a question is still open or permission to answer it.

Events do not include issue descriptions, question or answer text, failure text, transcripts, or
credentials. Runtime delivery is asynchronous and can be duplicated or reordered. Paws attempts
delivery up to five times on temporary failures, including timeouts, HTTP 429, and 5xx. Other
non-2xx statuses fail delivery. Disabling, rotating, or removing a subscription also drops unsent
events from its previous revision. Recent delivery outcomes are visible in the workspace settings;
there is no automatic historical replay.
