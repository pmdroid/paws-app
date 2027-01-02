# Follow work in Linear

Delegate an issue to the Paws app after [setting up your workspace](workspace-access.md). Use [repository selection](repository-selection.md) to choose where it runs, and an [issue flow](issue-flows.md) to choose what happens with it, such as asking a person before the agent starts.

Each issue has its own agent session. A parent issue's sub-issues run in dependency order, with a session for each one. Follow the session for progress, questions, results and the pull request link. The dashboard's issue page shows the work history and current run.

An issue blocked by another one starts once the blocker's pull request merges. Every two minutes Paws checks the blockers of waiting issues again, so work can start even if a Linear update was missed. Label the blocker `needs runner release` when its change ships in the runner: the blocked issue then also waits for a GitHub release of the blocker's repository that contains the merge, and for a runner that may work on the blocked issue's repository to report that version or newer. Until then it shows `waiting for a runner release with` and the blocker's identifier.

Label the blocker `needs deploy` when its change is a fix to Paws itself: the blocked issue then waits until the running Paws contains the blocker's merge commit, and shows `waiting for the` identifier `fix to be deployed`. Paws checks again each time it starts and whenever it rereads the dependencies. For a workspace on the Linear plugin it checks every two minutes. When Paws can't read its own revision or repository, the issue keeps waiting and the message says why the deploy can't be checked. This only holds and releases blocked issues: a failed issue doesn't restart by itself.

When three issues in one repository fail to start with the same error within 30 minutes, Paws pauses new starts in that repository and raises one alert. Queued issues there show `Paused:` and the error. At most every 30 minutes Paws lets one of them start as a probe, and the others wait while it runs; once the probe's agent makes its first tool call, the rest start too. A new commit on the repository's main branch, or a Paws restart, also ends the pause. Issues already running continue.

While the agent works, the session shows what it is doing now, such as the file it is reading or editing or that it is running a command.

## Answer a question

When Paws needs your decision, it asks in the session. Reply there or open the question in the dashboard. Include the guidance the agent needs to continue. Questions about repository access or verification may need an administrator or the person who delegated the issue.

Every item also has a Paws session, which keeps its activity, each question and who answered it. You can answer any question in Paws, and the run continues as if you had replied in Linear. An administrator can turn off **Mirror questions to Linear** in **Workspace › Plugins › Linear**: questions, their reminders and the note that someone answered in Paws then stay in Paws, while progress and the final result still go to the Linear session. Work that has no Linear issue keeps its whole session in Paws. Any workspace member answers its questions, and an administrator decides its approvals.

Opening an early draft for CI keeps the session active through verification. After publishing the accepted pull request, Paws uses the session for questions and its final result. Follow the pull request and dashboard for checks and merge progress.

## When the session finishes

Linear notifies you when Paws finishes a session. An admin chooses the moment in **Workspace › Plugins › Linear**, under **When Paws finishes the Linear session**, and **Workspace › Projects** can choose another one for a project:

- **When the whole flow is over** (default): after the merge and after every step behind it, such as a deploy. "Opened #88" is an ordinary message. "Merged #88 into main" finishes the session when no step is left. Otherwise the session stays open until the last step is over, and then Paws says that the issue is finished.
- **When the pull request opens**: as soon as there is a pull request to look at.
- **When CI is green**: once the checks of the pull request pass.
- **When CI is green and the pull request has been quiet**: once the checks pass and nobody has commented for the number of minutes that you set.

With the last three, messages that come later, such as the one about the merge, still appear in the session. Paws keeps fixing review comments and CI whichever you choose.

When a step after the merge fails, the session stays open with every choice, and **Retry** goes on in the same session. Work that is cancelled or fails for good ends its session at once.

## Send a message from Paws

The Session section of an issue page has a message box. A message there does what the same prompt does in the Linear agent session: it reaches the agent while it works, answers an open question, or waits until the agent is available. Sending one needs the same permission as prompting the session in Linear.

Once the work is finished or stopped, the box offers **Start fresh**. It begins the work again without the earlier conversation, as a new Paws work item with its own repository binding and approval state, linked to the earlier work for its history, costs and provenance. It needs the permission to delegate.

Work from Paws gets a new key and branch. Start fresh works the same for work from Linear, Jira and GitHub Issues, which keeps the issue's key and its branch name. Paws reads the issue again, so the new round starts from its current text, blockers and open sub-issues, plus what you write in the box. In Linear, Paws opens a new agent session on the issue for it. Paws refuses when the issue is gone, closed or no longer set up for Paws (Linear: open, and still delegated to Paws unless a person started it from Paws; Jira: the start label and a chosen project; GitHub Issues: open, with the start label), when the tracker isn't connected, when the issue already has other open work, and when the change was merged.

Approving a bypass or another decision is not part of either: those keep their own buttons and the rule on who may decide.

Each message, Start fresh, Stop, Pause and Resume from Paws is listed in the Session section with the name of the person who did it.

## Files on work with no Linear issue

Work that has no Linear issue keeps its files in Paws, on its work item page. That covers the files a person attached and the ones the agent shared while it worked, such as a picture of the page it changed. The change itself is in the repository. Paws keeps files up to 10 MiB each and doesn't save a larger one. Every workspace member who can see the work can download them while signed in to the dashboard; there is no link that works without signing in. Every file downloads as a file to save, never as a page, and a file whose name doesn't match its contents gets the matching extension added, so a picture named `page.html` saves as `page.html.png`.

The person who attached a file and workspace administrators can delete it. The files the agent produced can be deleted by the person who started the work and by administrators. Each deletion is recorded in the workspace access audit with who deleted which file.

## Stop work

Use Stop in Paws or stop the agent session in Linear. Removing Paws as the issue's agent in Linear stops the work too. The issue keeps its status. Stop in Paws also works on work that has no Linear issue, and any workspace member may use it there. Stopping ends that work; it does not approve or merge its pull request. Check the dashboard before delegating the issue again.

## When work is waiting

Check the issue page for the reason. It may need a dependency to finish, a VM, an answer, or passing verification. For verification questions, see [Review checks and evidence](closeout.md). For access, see [Workspace access](workspace-access.md) and [GitHub App setup](github-app.md).

## The Linear plugin

An admin [connects the Linear plugin](setup-without-an-issue-source.md#connect-linear-later) in **Workspace › Plugins › Linear**. Each member [links their Linear account](workspace-access.md#link-your-linear-account) once before delegating work. Everyone signs in to Paws with GitHub.

How much Paws posts to the session is up to you. Under **Settings › Connections › Linear**, choose **Updates on issues you delegate**:

- **Quiet**: questions, the pull request and the final result.
- **Standard**: also Closeout, CI, review and merge progress.
- **Detailed**: also the agent's own progress notes.

While work starts, Linear shows one line that changes with each step. The next message that stays replaces it. Paws keeps every step.

Until you choose, the workspace default counts. An admin sets it in **Workspace › Plugins › Linear**, together with **Mirror questions to Linear** and [when the session finishes](#when-the-session-finishes). The level of an issue is that of the person who started it, or of its owner when nobody did.

When Linear's webhooks stop arriving, the plugin says so on its page, on Workspace › Health and on the overview, with what to do.

Linear sends to `/webhooks/linear`, and Paws hands each delivery to the plugin. Until the plugin is connected for the workspace, Paws answers `503`, and Linear sends the delivery again.
