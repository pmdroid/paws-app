# Connect an MCP client

The **MCP access** plugin answers MCP clients at `/requests/mcp-access` on your configured HTTPS address. An admin installs it under **Workspace › Plugins**; without it, or with it turned off, no client can connect. A client such as Claude Code connects with OAuth: you sign in to Paws in the browser, choose what the client may do and for how long, and Paws gives it a short-lived token. You can disconnect a client any time under Settings › Connections › MCP connections, which also shows the full address to add and says when a client gets no answers.

A connection sees only the work you can see, narrowed to the repositories you picked when you connected it. An admin's connection sees no more than the admin's own view.

## Scopes

| Scope               | Allows                                                                                          |
| ------------------- | ----------------------------------------------------------------------------------------------- |
| `paws:runtime:read` | The read tools below. Every connection has it.                                                  |
| `paws:work:write`   | Adding work, asking to start it, setting its dependencies and attaching files.                  |
| `paws:work:control` | Asking to pause, resume and stop work you started, where this Paws runs the execution controls. |

A connection gets `paws:work:write` or `paws:work:control` only when the client asks for it and you tick its box on the consent page. A connection made before a scope existed keeps the scopes it has: connect it again to allow more.

## Read tools

Every connection can use these read-only tools:

| Tool               | Answers                                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------------------ |
| `list_work`        | Work you can see, with [where it is](#where-work-is), its [status](#the-status-of-work) and proven execution |
| `get_work`         | One work item: intake, where it is and its version, status with its steps, attempt, head and Closeout        |
| `get_work_events`  | A work item's state changes, restarts, questions and CI re-runs                                              |
| `get_work_checks`  | Closeout's checks for each attempt, and GitHub's required CI                                                 |
| `get_capacity`     | Runner slots, online runners and agent account limits, as totals                                             |
| `list_questions`   | Open questions on work you can see, oldest first                                                             |
| `list_attachments` | The files of one work item, with a link on its page                                                          |
| `get_attachment`   | One file's details, and the start of a text file on work you started                                         |

### Where work is

`engine` says where the work is. Use it to act, and `status` to tell someone about the work.

| Field     | Holds                                                                                                     |
| --------- | --------------------------------------------------------------------------------------------------------- |
| `state`   | `open`, `waiting`, `done` or `cancelled`                                                                  |
| `reason`  | Waiting work: `start`, `answer`, `resume` or `retry`. Done work: `merged` or `finished`. Otherwise `null` |
| `step`    | The step of the workflow the work is at: `implement`, `closeout`, `pull_request` or `merge`               |
| `since`   | When it got there                                                                                         |
| `version` | The number that the tools below take as `expected_version`                                                |

Each change that `get_work_events` lists names one place before it and one after it: `start`, `slot` (it waits for its turn), `agent`, `interrupted`, `closeout`, `delivery` (the pull request and the merge), `answer`, `resume`, `retry`, `merged`, `finished` or `cancelled`.

### The status of work

`status` says what the work does now, with the line that you read on the dashboard: an MCP client gets it with your access, so it can name other issues and people that you can see.

| Field          | Holds                                                                                                                         |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `means`        | `not_started`, `waiting`, `working`, `person`, `paused`, `failed`, `done`, `cancelled` or `unknown`                           |
| `line`, `code` | The line, and a name for it that stays the same when the words change                                                         |
| `who`          | Whom the work waits for: `you`, its `starter`, its `team`, an `admin` or someone `outside` Paws, and a name if Paws knows one |
| `step`         | The step of the workflow that the line speaks of                                                                              |
| `until`        | When Paws expects it to go on                                                                                                 |
| `since`        | When this began                                                                                                               |
| `lastSignalAt` | The last sign of life                                                                                                         |
| `outcome`      | How the work ended: `merged`, `completed`, `cancelled` or `failed`                                                            |

`get_work` also lists the `steps` of the workflow, each with its meaning and line. If you may see the work but not its run, the steps stay empty. The longer detail of an error, such as the output of a command, stays on the dashboard. `wait` names only what kind of thing holds the work and which work it waits for. Use `status` to tell someone about the work, and `engine` and `execution` to act.

## Add and start work

When the client also asks for `paws:work:write` and you tick the box for it on the consent page, the connection can add work, ask to start it, set its dependencies and attach files. [Workspace access](workspace-access.md) describes these tools.

### Approve the merge

A person approves the exact commit of work that came in through `add_work` before Paws merges it, also when high-risk approval is off. A new commit needs a new approval. A workspace admin or the member who started the item approves it on the item page. A request to start, a reply in a tracker and a passed check don't count.

The same holds for work that Paws makes from it: the pieces of a split, follow-ups, continuations, scheduled runs and combined rule work. When Paws can't tell where work comes from, it asks for the approval as well. Putting items under one parent by hand adds no approval.

## Pause, resume and stop

`pause_work`, `resume_work` and `stop_work` ask Paws to change work you started. A connection gets them only when the client asks for the `paws:work:control` scope and you tick **Also let it ask to pause, resume and stop work I started** on the consent page. A connection you made read-only never gains them; connect again to allow them. A read-only connection that calls one gets HTTP 403 with `insufficient_scope`.

They reach only work you started, in the connection's repositories. Work someone else started is `not_found`, also for an admin.

Each call takes:

- `work_id`: the work item's key, as `get_work` returns it.
- `expected_version`: the `engine.version` that `get_work` returned.
- `idempotency_key`: a key the client chooses. The same key returns the same receipt and acts once, so the client also reads a receipt's progress by calling again with its key.
- `confirm` (`stop_work` only): must be `true`. Stop ends the work for good and may close its pull request. Without it the answer is `confirm_required` and nothing happens.

Every call leaves a receipt with its status:

- `requested`: the request waits for you to approve it in Paws.
- `queued`: you approved it and Paws applies it next.
- `applied`: the work paused, resumed or stopped.
- `refused`: nothing changed. The reason says why: you refused it, or the work changed before you approved it (`expired`).

The tools answer with an error instead of a receipt when the work is out of reach (`not_found`), when `expected_version` is older than the work's version (`version_conflict`), when the action doesn't fit the work's state, such as resuming running work (`not_available`), or when Paws can't change work right now (`unavailable`). When you approve, Paws checks the version, state and run again, and refuses the request if any of them changed.

The dashboard API lists your requests at `GET /api/mcp-requests` and decides one with `POST /api/mcp-requests/approve` or `POST /api/mcp-requests/refuse` and a body of `{"id": "<receiptId>"}`. Only you can decide requests from your own connections.

### Pre-approve an action

You can pre-approve one action for one repository, so its requests apply without waiting. A pre-approval names an action (`pause`, `resume` or `stop`) and a repository you can see; there are no wildcards, and it covers only your own connections. List them with `GET /api/mcp-pre-approvals`, add one with `POST /api/mcp-pre-approvals` and a body of `{"action": "pause", "repository": "owner/name"}`, and remove one with `POST /api/mcp-pre-approvals/remove` and the same body.

The MCP tools never offer resuming a usage pause early, clearing a stuck agent, taking over a run or retrying a delivery. Use the dashboard for those.
