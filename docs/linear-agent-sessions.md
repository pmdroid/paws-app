# Follow work in Linear

Delegate an issue to the Paws app after [setting up your workspace](workspace-access.md). Use [repository selection](repository-selection.md) to choose where it runs.

Each issue has its own agent session. A parent issue's sub-issues run in dependency order, with a session for each one. Follow the session for progress, questions, results and the pull request link. The dashboard's issue page shows the work history and current run.

An issue blocked by another one starts once the blocker's pull request merges. Label the blocker `needs runner release` when its change ships in the runner: the blocked issue then also waits for a GitHub release of the blocker's repository that contains the merge, and for a runner that may work on the blocked issue's repository to report that version or newer. Until then it shows `waiting for a runner release with` and the blocker's identifier.

Label the blocker `needs deploy` when its change is a fix to Paws itself: the blocked issue then waits until the running Paws contains the blocker's merge commit, and shows `waiting for the` identifier `fix to be deployed`. Paws checks again each time it starts and whenever it rereads the dependencies. For a workspace on the Linear plugin it checks every two minutes. When Paws can't read its own revision or repository, the issue keeps waiting and the message says why the deploy can't be checked. This only holds and releases blocked issues: a failed issue doesn't restart by itself.

When three issues in one repository fail to start with the same error within 30 minutes, Paws pauses new starts in that repository and raises one alert. Queued issues there show `Paused:` and the error. At most every 30 minutes Paws lets one of them start as a probe, and the others wait while it runs; once the probe's agent makes its first tool call, the rest start too. A new commit on the repository's main branch, or a Paws restart, also ends the pause. Issues already running continue.

While the agent works, the session shows what it is doing now, such as the file it is reading or editing or that it is running a command.

## Answer a question

When Paws needs your decision, it asks in the session. Reply there or open the question in the dashboard. Include the guidance the agent needs to continue. Questions about repository access or verification may need an administrator or the person who delegated the issue.

Every item also has a Paws session, which keeps its activity, each question and who answered it. You can answer any question in Paws, and the run continues as if you had replied in Linear. An administrator can turn off **Mirror questions to Linear** under Linear updates in Settings › Account: questions, their reminders and the note that someone answered in Paws then stay in Paws, while progress and the final result still go to the Linear session. Work that has no Linear issue keeps its whole session in Paws. Any workspace member answers its questions, and an administrator decides its approvals.

After opening a pull request, Paws uses the session for questions and its final result. Follow the pull request and dashboard for checks and merge progress.

## Send a message from Paws

The Session section of an issue page has a message box. A message there does what the same prompt does in the Linear agent session: it reaches the agent while it works, answers an open question, or starts a conversation about finished work. Sending one needs the same permission as prompting the session in Linear. On work that has no Linear issue, a message reaches the agent only while it runs.

**Start fresh** on finished or stopped work begins the work again on a new branch without the earlier conversation. On work with no Linear issue the box offers only **Start fresh**; it starts a new Paws work item with a new key, branch, repository binding and approval state, linked to the earlier work for its history, costs and provenance. It needs the permission to delegate. Approving a bypass or another decision is not part of either: those keep their own buttons and the rule on who may decide.

Each message, Start fresh, Stop, Pause and Resume from Paws is listed in the Session section with the name of the person who did it.

## Files on work with no Linear issue

Work that has no Linear issue keeps its files in Paws, on its work item page. Every workspace member who can see the work can download them while signed in to the dashboard; there is no link that works without signing in. Every file downloads as a file to save, never as a page, and a file whose name doesn't match its contents gets the matching extension added, so a picture named `page.html` saves as `page.html.png`.

The person who attached a file and workspace administrators can delete it. The files the agent produced can be deleted by the person who started the work and by administrators. Each deletion is recorded in the workspace access audit with who deleted which file.

## Stop work

Use Stop in Paws or stop the agent session in Linear. Removing Paws as the issue's agent in Linear stops the work too. The issue keeps its status. Stop in Paws also works on work that has no Linear issue, and any workspace member may use it there. Stopping ends that work; it does not approve or merge its pull request. Check the dashboard before delegating the issue again.

## When work is waiting

Check the issue page for the reason. It may need a dependency to finish, a runner with repository access, an answer, or passing verification. For verification questions, see [Review checks and evidence](closeout.md). For access, see [Workspace access](workspace-access.md) and [GitHub App setup](github-app.md).

## Move Linear to the Linear plugin

Linear is optional. Paws runs with no Linear connection (see [Sign in with GitHub, without Linear](workspace-access.md#sign-in-with-github-without-linear)), and Doctor then shows no Linear rows. When Linear is connected, Paws loads the Linear plugin every time it starts; it is not behind **Workspace → Experimental → Plugin system**. The plugin uses the Linear connection the workspace already has, so moving to it needs no new Linear sign-in, no reconnect and no new webhook address: Linear keeps sending to `/webhooks/linear`, and Paws hands each delivery to the path the workspace is on.

Every workspace follows one default path, and a workspace admin can give their workspace its own. An admin changes the workspace's own under **Workspace › Integrations › Linear**, in **Linear events**. Both are read and changed at `GET` and `PUT /api/settings/linear-path`. A path is one of:

- `builtin`: the built-in code takes every delivery. It stays for now as a way back.
- `watch`: the built-in code still takes every delivery, and Paws records what the plugin would have done with each one beside what the built-in code did. When work ends, Paws also compares what each path sends to Linear for it: statuses, the pull request link, and the kind and order of session messages. Different text is counted but still matches, and nothing extra is sent to Linear. The comparison can't see a message the built-in code held back while posting. Work older than seven days when it ends, or with more than 1,000 steps, counts as `incomplete`. Records are kept for 30 days without message text. `GET` shows how many matched over the last seven days, the newest differences, and how often each kind of difference came up (`kinds`).
- `plugin`: the default. The Linear plugin takes new deliveries and starts the work itself. An installation that never changed its default moves to it at the first start after the update, with its Linear state copied. A default or a workspace path that an admin set stays as it is. Paws refuses this path until the Linear plugin is loaded and connected for the workspace. Switching copies the workspace's Linear state into the plugin's storage again first.

`PUT` with `{"mode": …}` sets this workspace's own path, and `{"mode": "default"}` drops it so the workspace follows the default again. `PUT` with `{"default": …}` changes the default for every workspace without a path of its own; setting it to `plugin` copies each such workspace's Linear state first. `GET` returns the path in use (`mode`), the workspace's own path (`override`, or `null`), the `default`, and `rollbackUntil`: two weeks after the last change, during which the built-in code is kept so a workspace can go back with `{"mode": "builtin"}`. Each change is recorded in the audit log.

A delivery Linear sends again goes to the path that took it the first time, and every delivery of a Linear agent session goes to the path that took the session's start, so a session that started before a switch finishes where it started.
