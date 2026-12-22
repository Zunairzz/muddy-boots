---
name: muddy-boots
description: Shows what coding agents left behind outside the project - global packages, brew installs, dotfile edits, services, containers, dev servers still running, files in other folders, and actions that left the machine (git push, deploys, messages, API calls). Reads the session logs Claude Code, Codex, Cursor and Gemini CLI already keep, so it works for past sessions with no setup. Use when the user asks "what did you change on my machine", "what did the agent install", "clean up after yourself", "undo what you did outside the repo", "why is this package here", "what did you push or deploy", "mere system me kya kya change kiya", or before you say a long task is done.
---

# muddy-boots

`git diff` shows what changed in the repo. This shows the rest: what agents installed, configured, started, wrote elsewhere, deleted, pushed or sent. It reads local session logs and then checks the machine to see what is still there.

The script is `scripts/boots.mjs` in this skill's folder. Node 18.3+, no dependencies, no network. It never changes anything.

## 1. Look

Pick the narrowest scope that answers the question:

```bash
node <skill-dir>/scripts/boots.mjs --session latest     # the newest session, usually this one
node <skill-dir>/scripts/boots.mjs --here               # every session in this project, last 30 days
node <skill-dir>/scripts/boots.mjs                      # every session, last 30 days
node <skill-dir>/scripts/boots.mjs --days 0 --only packages,config   # all time, narrowed
```

Add `--json` to work with the result, `--full` when a list is cut.

## 2. Report

Keep it short. Lead with what the user would want to know first:

1. Things still running, and services that start by themselves
2. Force pushes, deploys, deletions, anything made public
3. Installs and settings
4. Files, as a count per folder

For each, say what it is, when, and which request led to it ("you asked: ..." in the output). "Left your machine" cannot be undone from here; say so and name the place to check.

Say what the tool cannot see: "could not check" means the tool was missing or not running (Docker is off, say), not that the thing is gone.

## 3. Undo, only if asked

```bash
node <skill-dir>/scripts/boots.mjs plan --session latest
```

This prints commands. Nothing is run. Show the user the ones that matter, explain anything other work may depend on (a brew package may be needed by another project), and wait for a clear yes to specific items. Then:

- Run only the commands they agreed to, one at a time, and report each result.
- `rm -i` asks before deleting. If you cannot answer prompts, use `mv <file> <trash folder>` instead of adding `-f`.
- For items listed under "By hand", open the file, find the lines, and show the edit before you make it.
- Never undo a remote action (force push, delete a repo, unpublish) as part of cleanup. That is a separate decision.

Run the scan again at the end to confirm.

## Before you finish your own long task

If you installed something globally, started a server or wrote outside the project, run `--session latest` and add one line to your summary: what you left, and how to remove it.

## Sharing

`--html report.html` or `--md report.md` write a report. Known secret formats are masked and the home folder becomes `~`, but project names, file names and prompts stay. Use `--no-prompts` to leave prompts out, and tell the user to read it before sharing.
