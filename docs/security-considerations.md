# Security and runner access

Paws runs coding agents on issue descriptions, repository files and dependencies. Treat that work as untrusted when choosing a runner and granting repository access.

## Repository access

Use a [GitHub App](github-app.md) with access to the repositories Paws needs. On the GitHub plugin's page, select the repositories that every workspace member may use. Review workspace membership and roles through [Workspace access](workspace-access.md).

Keep credentials in Paws' configured secret storage. Follow [Database setup](postgres.md#secrets) when using an external database, and keep its master key available after restarts.

## Runner accounts and Docker

Agents run as the same user as their runner, so an agent can read the VM's token and the agent sign-ins on that VM ([what an agent can read on its VM](runner-enrollment.md#what-an-agent-can-read-on-its-vm)). The VM is the boundary: put nothing on it that an agent shouldn't read, such as personal credentials. Runners get no token that can write to a repository: [Paws publishes their commits](runner-enrollment.md#how-a-runner-reads-and-hands-over-code).

When enabling Docker for agent work, use the rootless daemon the runner package provides. A container can read and write what `paws-runner` can, including the runner's token and the sign-ins. Never add `paws-runner` to the `docker` group, because every agent could then act as root on that machine.

A [plain HTTP runner address](runner-enrollment.md#plain-http) sends the runners' tokens, the agents' sign-ins and API keys, and each run's code and transcripts over the network unencrypted. Use it only on a network you trust, or under a VPN that encrypts the traffic.

Review runner access when a member leaves or a host is retired. Use the Runners page to manage enrolled hosts, and Settings › Agent accounts to manage agent sign-ins ([Sign in to agent accounts](runner-enrollment.md#sign-in-to-agent-accounts)).

When the workspace pays with its own API keys, every agent turn can read the key it runs with. Use keys made only for Paws, set a spending limit at the provider, and replace a key there if it may have leaked.

## Virtual machines for workflows

A [workflow](workflows.md) step can let a coding agent look into something on a virtual machine of its own, before anybody starts work on an issue. This is off for every team until an admin allows it, either after a person presses a button or by itself. The text that started the workflow can come from people outside, and it reaches an agent that runs commands, so allow it only for teams whose repositories and sources you would also hand to an agent.

The agent gets a checkout of one commit without a remote, the workspace's API key for its model provider, and no way to push. Paws takes only its answer and the list of commands that it ran, and then deletes the machine. The workspace pays, for at most 2 of these machines at once and 10 a day.

## What leaves Paws about the status of work

Linear and the plugins that listen for it get the status of work: a sentence, the steps of the workflow and what kind of person has to act. The sentence is one that Paws or the plugin of a step wrote. Names of people and machines, errors, the reason behind a wait and buttons stay in Paws.

Three settings let more out. Each place has its own, they are off at first, and only an admin can turn them on, on the plugin's page:

- `share_workflow_words` sends the titles and lines from your workflow files. Check that they name no customer or system that the place shouldn't know.
- `share_issue_keys` and `share_issue_titles` send the key and the title of the issue to a plugin. Linear has them already.

A plugin gets the status only from repositories that choose it, and only parts that it asks for. It can send what it gets to another service.

An app that is connected [over MCP](mcp.md#the-status-of-work) signs in as a person. It reads the sentence that this person sees in Paws, without the longer reason behind it.

## Verify a downloaded package

```sh
gh attestation verify <file>.deb --repo pmdroid/paws-app
```
