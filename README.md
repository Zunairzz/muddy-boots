# muddy-boots

**`git diff` shows what your coding agent changed in the repo. This shows everything else.**

[![CI](https://github.com/Zunairzz/muddy-boots/actions/workflows/ci.yml/badge.svg)](https://github.com/Zunairzz/muddy-boots/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Agent Skill](https://img.shields.io/badge/agent%20skill-SKILL.md-8a5a2b.svg)](skills/muddy-boots/SKILL.md)
![Language](https://img.shields.io/badge/language-JavaScript-f7df1e.svg)
![Node](https://img.shields.io/badge/node-%E2%89%A518.3-339933.svg)
![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)

```bash
npx skills add Zunairzz/muddy-boots
```

Then ask your agent: *"what did you leave on my machine?"*

## Why

Agents run real commands. Along the way they install global packages, add lines to `~/.zshrc`, start containers, write files in other folders, push, deploy and send messages. None of that is in your diff, and a month later you can't say where half of it came from.

Your agent already wrote it all down. Claude Code, Codex, Cursor and Gemini CLI keep a log of every session on your disk. muddy-boots reads those logs, works out what each command left behind, and checks your machine to see what is still there. **It works on sessions you ran weeks ago. There is nothing to set up first.**

## What you get

From the made-up sessions in [`test/fixtures`](test/fixtures):

```text
$ boots
muddy-boots · 4 sessions, last 30 days (Claude Code 1, Codex 1, Cursor 1, Gemini CLI 1), 16 actions

STILL RUNNING (1)
  docker container api-test-db
      Nov 5 · Codex · api
      you asked: "set up a local database for the tests"

INSTALLED ON YOUR MACHINE (3)
  npm -g  tsx
      Nov 3 · Claude Code · shop
      you asked: "the hero video won't convert, fix it"
  brew  ffmpeg
      Nov 3 · Claude Code · shop
  ...

LEFT YOUR MACHINE (3)
  git push --force origin main  (shop)
      Nov 4 · Claude Code · shop · force push: it rewrote history on the remote
      you asked: "ship it, and tell the team"
  ...

Already gone: 1. Cleaned up by the agent itself: 1.
8 still here · 3 left your machine  → `boots plan` lists the undo commands
```

```text
$ boots plan
# Undo plan from muddy-boots. Nothing has been run.
# Read each line, then run only the ones you want.

# Installed on your machine
# npm -g  tsx · Nov 3 · Claude Code
npm uninstall -g tsx
...
```

- **Knows why.** Every item carries the date, the agent, the project and the request that led to it.
- **Only what is left.** If the agent uninstalled it later, or you did, it drops out. Commands you denied never count.
- **Covers what left your machine.** Pushes, force pushes, releases, deploys, `curl` writes, `ssh`, and connector (MCP) calls that send or change something.
- **Never touches anything.** The plan is text. It won't offer to delete a file that you changed later, or that may have been there first.
- **Private.** No network, no telemetry, no API key. Known secret formats are masked in every output.

## Works with

| Agent | Installs the skill | Reads its session logs |
|---|---|---|
| Claude Code | ✅ | ✅ |
| Codex | ✅ | ✅ |
| Cursor | ✅ | ✅ (logs have no timestamps or results, so dates are approximate) |
| Gemini CLI | ✅ | ✅ |
| Copilot, Windsurf, OpenCode and others | ✅ | not yet |

Developed against real Claude Code and Codex logs. Cursor and Gemini support is tested on sample logs only, so reports are welcome.

macOS and Linux. On Windows it runs, but only understands POSIX-style commands and paths, so WSL is the better choice.

## Usage

Ask your agent, or run the script yourself:

```bash
alias boots="node ~/.agents/skills/muddy-boots/scripts/boots.mjs"   # adjust to where your agent keeps skills

boots                          # all sessions, last 30 days
boots --session latest         # just the newest one
boots --here --days 0          # everything ever done from this project
boots plan --only packages     # undo commands for installs
boots --html report.html       # one self-contained page
boots sessions                 # which logs it can see
```

| Option | Default | Meaning |
|---|---|---|
| `--days N` | 30 | look back N days, `0` for everything |
| `--session ID` | | an id, the start of one, `latest`, or a path to a log |
| `--here` | off | only sessions started in this project |
| `--agent NAME` | all | `claude`, `codex`, `cursor`, `gemini`; repeatable |
| `--only LIST` | all | `running,packages,config,files,deleted,remote` |
| `--full` | off | show every item |
| `--no-check` | off | report from logs only, don't look at the machine |
| `--no-prompts` | off | leave your prompts out |
| `--html FILE`, `--md FILE`, `--json` | | other outputs |
| `--fail-on-found` | off | exit 1 if anything is still here |

Exit codes: `0` ok, `1` found something with `--fail-on-found`, `2` usage error, `3` no logs found.

## How it works

1. **Read.** Each agent's log becomes one list of actions: shell commands, file writes, connector calls, and whether each ran, failed or was denied.
2. **Understand.** A small shell parser splits commands properly (quotes, `cd`, pipes, heredocs, variables, `bash -c`), so `echo "npm i -g x"` is not an install. Rules then turn commands into footprints.
3. **Replay.** Actions from all sessions run through one ledger in time order. An install adds an entry, an uninstall removes it.
4. **Check.** Read-only lookups (`brew list`, `npm root -g`, `docker ps`, `git config --get`, file stats) mark each one as still here, gone or unknown. A background process counts only if it runs in the same folder and started within seconds of the agent's command.

### What it can't see

- What happens inside a script. `./setup.sh` is one opaque command.
- Paths built from variables it can't resolve. It skips them instead of guessing.
- Whether a package was there before, unless the installer said so.
- Sessions whose logs were deleted. Claude Code, for one, cleans up old logs.

## How this differs from

| | muddy-boots | [wrack](https://github.com/SujalXplores/wrack) | [superclean](https://github.com/albertdobmeyer/superclean) | [claude-replay](https://github.com/es617/claude-replay) |
|---|---|---|---|---|
| Works for past sessions, no setup | ✅ | ❌ needs a snapshot taken before | ✅ | ✅ |
| Says which request caused each change | ✅ | ❌ | ❌ | read the replay yourself |
| Pushes, deploys, messages sent | ✅ | ❌ | ❌ | in the replay, not listed |
| Tells agent changes from yours | ✅ | ❌ sees all changes since the snapshot | ❌ | n/a |
| Catches changes made inside scripts | ❌ | ✅ | n/a | ❌ |
| Restores old values of edited files | ❌ | ✅ | ❌ | ❌ |
| Runs the cleanup for you | ❌ prints it | ✅ asks first | ✅ asks first | ❌ |

Compared from each project's README in December 2026. If you can plan ahead, wrack's snapshots are more complete. muddy-boots is for the sessions you already ran, and for what snapshots of your machine can't show. They work well together.

## Roadmap

- Copilot CLI and OpenCode logs
- Windows paths and `winget`, `scoop`, `choco`
- Look one level into scripts the agent wrote and then ran

## Contributing

Issues and PRs are welcome, see [CONTRIBUTING.md](CONTRIBUTING.md). The most useful report is a command it missed or got wrong.

## License

[MIT](LICENSE) © Zunair Sarwar
