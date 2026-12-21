# Connect an MCP client

Paws serves one MCP endpoint at `/mcp` on its configured HTTPS address. An MCP client such as Claude Code finds it through `/.well-known/oauth-protected-resource/mcp`, and you connect it by signing in to Paws and allowing the connection. A connection acts as you, narrowed to the repositories you picked, and never as an admin. You can end it any time under Account › MCP connections.

## Scopes

| Scope               | Allows                                                                                                                  |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `paws:runtime:read` | The read tools: `list_work`, `get_work`, `get_work_events`, `get_work_checks`, `get_capacity`. Every connection has it. |
| `paws:work:write`   | The write tools: `add_work` and `start_work`.                                                                           |

A connection gets `paws:work:write` only when the client asks for it and you allow it on the consent page. A connection made before the write tools existed keeps the read scope only: connect it again to allow writes. Every connection lists the write tools. A call without the write scope gets HTTP 403 with `error="insufficient_scope"` and `scope="paws:runtime:read paws:work:write"` in `WWW-Authenticate`, so the client can ask you to consent again.

## Write tools

- `add_work` adds a work item and does not start it. Give a `title`, a `brief`, an `idempotencyKey` and, if you like, `acceptanceCriteria`, a `repository` as `owner/repo` and a `mode` (`code` by default). The answer is the item's `key`, its dashboard `address`, its `state` and `replayed`, which is true when the same key returned the item an earlier call added. Added work waits as proposed until a person starts it in the dashboard.
- `start_work` asks for the start of a work item that `add_work` added and that still waits as proposed. Its answer is `start: "requested"`: a person approves the start in the dashboard. Nothing starts from MCP.

Read an item's state with `get_work`.

## Limits

Every request on a connection, read or write, counts against the connection's limit of 120 requests a minute. Over it, Paws answers HTTP 429 with `Retry-After` before any tool runs.

## Errors

A write tool that refuses a call answers with `isError` and one of these fixed codes. No error names an id or repeats text from the call.

| Code            | Meaning                                                                    |
| --------------- | -------------------------------------------------------------------------- |
| `not_found`     | The work item or repository is missing, or this connection can't reach it. |
| `not_allowed`   | Your membership can't add or start work.                                   |
| `not_proposed`  | The work item no longer waits to start.                                    |
| `invalid_input` | The input doesn't fit the tool.                                            |
| `unavailable`   | Paws could not finish the call. Try again.                                 |

Every accepted and refused `add_work` and `start_work` call is recorded in the workspace access audit with the connection, you, the tool, the result and the work item when there is one.
