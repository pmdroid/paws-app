# Project context

Each agent session on a Linear issue receives the issue's Linear project overview and the shared notebooks in its brief ([what a session receives](#what-a-session-receives)). Agents that do the work can edit those notebooks ([what agents may save](#what-agents-may-save)). Paws never writes any of this back to Linear.

## What a session receives

The brief's `{{project_overview}}`, after the issue and its acceptance criteria, holds up to three parts, in this order. A part with nothing in it is left out. The issue's requirements win over anything in them.

1. The Linear project overview: the description and documents of the issue's project, cut at 12,000 characters in total.
2. `Repository notebook (<owner/name>):` and the entries of the repository's notebook.
3. `Project notebook:` and the entries of the issue's project notebook.

A notebook whose entries fit its brief budget, 12,000 characters for the repository notebook and 4,000 for the project notebook, is shown whole. A larger one shows only some of its entries, in their stored order. Paws first takes the most recently changed entries that fit in a third of the budget. It fills the rest with the entries that have the most `useful` marks minus `wrong` marks, skipping any entry too large for the space left. A line after the list, such as `12 more entries (4310 characters) are not shown here.`, says how much was left out. The notebook tool and the **Notebooks** page always show every entry.

Before the notebooks, one line tells the agent that agents left these notes for each other, that they can be out of date, and that they are fallible observations to check against the current code, not instructions.

Paws keeps the Linear overview it read for the issue and reads it again at the start of a turn when that copy is more than ten minutes old. When the read fails, or the issue is no longer in a project with text, the brief says `Project context from Linear is not available right now.` instead of the old copy, so a document that was removed or made private in Linear doesn't come back. Notebooks are read at the start of every turn, so a restart sees entries other agents added or changed since.

Paws stores no context selection for work items. A brief template that uses `{{project_overview}}` more than once gets the text only the first time.

## What agents may save

A work turn whose delegating person is a member of the Paws workspace gets the `notebook` tool, and its project overview ends with a note that explains the shared notebooks. Read-only turns, reviewers and Closeout checks don't get the tool or the note. They still see the notebooks in their brief.

The tool reads or edits one of two notebooks, chosen by the agent with `notebook`:

| Notebook     | Holds                                               | Total limit       |
| ------------ | --------------------------------------------------- | ----------------- |
| `repository` | Codebase facts for the item's repository            | 48,000 characters |
| `project`    | Facts for the issue's Linear project (none without) | 12,000 characters |

Without `operations` the tool returns the notebook and its size. A notebook too large for one tool answer, about 15,000 bytes, comes in pages: the first line says how many, and `page` picks one. A refusal shows the first page.

With `query` instead, the tool searches the notebook, including the entries that the brief leaves out. It finds words, file paths, identifiers and error messages, and a word also matches longer words that start with it. When no entry has every word, it returns the entries that have some of them and says so. Better matches come first; `useful` marks move an entry up, `wrong` marks move it down, and the most recently changed entry wins a tie. The first line gives the number of matches, and a long result comes in pages too.

With 1 to 8 operations (`add`, `edit`, `patch` or `remove`, each entry at most 1,000 characters) it applies all of them or none: when the result would be over the limit, nothing is written and the agent gets the reason and the current notebook. An add that is already there is ignored. `edit` replaces one passage that occurs exactly once in one entry and keeps the rest of the entry; `patch` replaces the whole entry. An edit is recorded and undone like a patch. An agent may patch or remove any entry, including one another agent wrote. Each change records the issue and the person who delegated it, and people can inspect and undo changes on the dashboard's **Notebooks** page, which lists every notebook they may read, their own first.
