# Dovspace Bots

Create one or more specialist assistants in Paseo. Each has its own instructions,
memory, conversations and automations. Open **Conversations → New assistant**
to start from a role, describe a job, copy an assistant or start from scratch.
You can chat without connecting PM.

On wide Dovspace Web layouts, **Conversations** opens in the host sidebar.
Choose **People** to browse paired contacts and, on local PM, project participants
and team members. Select a project with the folder button when the chat has
no project link. This only changes the directory. Pair devices by exchanging
an invitation code privately. Open the paired contact to continue the chat.

Use **Link a project** before sending the first message to work on a specific
project or task. The link stays with that chat. A linked task chat receives up
to eight approved decisions when it opens. It can refresh them with
`read_task_decisions` during the conversation. Retired decisions, rejected
options and private Storyboard notes are excluded. A permitted assistant can
publish a finished task display as a comment without closing the task.
Save a reply as a PM task or
document, or quote it in a follow-up. Open **Needs you** to find questions,
handoffs, project changes, automation issues and delivery reviews.

## Personal coding

Under **New assistant → Personal coding**, choose a morning briefing, daily results,
weekly report, PR review, PR follow-up, issue triage, issue-to-draft-PR or code change recap.
Enter one public GitHub repository and your GitHub username in **Edit profile**.
For a daily or weekly report you can also select an active local Git workspace.
The host checks the origin and reads branch status and commit summaries. The
assistant runs in its own folder. Leave both GitHub fields blank to work with
material pasted into chat.

Start a new chat for a fresh snapshot. Include one matching GitHub URL or
`#number` for a PR or issue. Public GitHub data, selected local summaries and
your request go to the selected model. Chats and settings are stored on the host.
Codex uses read-only mode and OpenCode has tool permissions denied. These chats
do not mount Bots PM, memory, MCP or app connections. Use a separate confirmed
coding handoff to run checks or edit files. No automated commits, pushes or PRs.

Each assistant starts with a paused automation. Report times use Asia/Shanghai.
The code change recap compares the active Git workspace to its last successful
snapshot every five minutes by default. It starts a model only above the configured
threshold (300 added and deleted source lines by default). The initial comparison
uses HEAD. The model receives counts, changed paths, line numbers, identifiers
and recent commit subjects. The host retains line fingerprints for dirty files.

Event assistants can scan recent public GitHub activity every 15 minutes.
For faster triggers, forward matching GitHub JSON payloads from a trusted local
receiver to the private loopback webhook in **Automations**. Treat its URL as
a secret. No webhook is registered with GitHub automatically. Events select
the record to read and cannot authorize a repair.

## Coding handoffs

In a local private chat, choose **Hand off to coding session** on a draft or
one of your messages. A suggestion from the assistant opens the same preview.
Choose a registered workspace, check the executor and select read-only review
or patch and test. Confirm within five minutes. Linked PM tasks open their
task page for the existing handoff flow.

Check the original card or **Needs you** on the initiating device. Refresh
an unknown receipt before taking any further action. Add instructions to the
same session, open it for permissions, or request a stop. Review tool evidence
separately from the assistant's report. Formal acceptance stays in PM.

## Team conversations and delivery

Open **Team conversation** for a team with an active lead and an explicitly
selected PM project. Check the recipients before sending, or use **Discuss only**
to post without starting an assistant. Choose **Save as topic** on a message to
keep its thread in **Work topics**. Start work from a discussion, check the goal
and linked task, then follow the work card under the original message.

On a trusted local host, **Room identity** can attribute messages to your signed-in
PM account and keep your read position and drafts separate. In **Members**, give
an assistant different duties on different teams. **Team lessons & risks** lets
the host operator confirm lessons from checked work and track risks in **Needs you**.
Choose **Schedule checks** to check the project while the page is closed. Review
new issues in **Needs you → Risk reminders**. Device push is optional and reaches
subscribed devices on the host. Marking a reminder seen does not close the work.

Private chats stay separate. **Delivery** tracks the goal, independent acceptance and release
evidence for the original task. A PM change approval is not a production
release approval. No deployment or rollback commands are run.

## Automations

Choose the assistant, schedule, instructions and destination. You can preview
upcoming times and try a run before enabling it. If writing back to PM fails,
open the run's conversation for the generated result. Check an uncertain
write's original receipt before making another change.

## Setup

Open **Settings → Plugins → Dovspace Bots**, or **Conversations → … → PM connection**,
to check the PM endpoint, authentication and scheduler status.
Paseo discovers the same-user local PM development stack automatically.
For remote PM, set `PM_INTEGRATION_BASE_URL` and either
`PM_INTEGRATION_TOKEN` or `PM_INTEGRATION_COOKIE` on the daemon. The page
does not read or change credentials.

Unattended schedules can use the matching daemon home's loopback endpoint. To select a CLI explicitly:

```bash
export PASEO_CLI=/path/to/paseo/dist/index.js   # optional; a JS file runs with node
# or put `paseo` on PATH
```

Verify scheduler availability in Automations. Keep the daemon and installation enabled.

## Development

```bash
npm install
npm run typecheck
TMPDIR=$PWD/.tmp npm test
paseo plugin install "$PWD" --id dovspace-bots-dev
paseo plugin reload dovspace-bots-dev
paseo plugin logs dovspace-bots-dev
```

The plugin requires Paseo 0.17.4 or later. Data lives under
`$PASEO_HOME/plugin-data/dovspace-bots/`; bot folders live under
`shared/Dovspace Bots/<botId>/`.

## Execution boundaries

Remote private chat runs on the selected host without local project access,
credentials or assistant memory. Team assignments and automations run on the
plugin host. Local PM development writes use the same-user socket. Remote PM
uses the assistant's saved write policy.
