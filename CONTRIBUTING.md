# Contributing

## Setup

```bash
git clone https://github.com/Zunairzz/muddy-boots.git
cd muddy-boots
npm install      # only TypeScript, for the type check
npm test
npm run typecheck
node test/demo.mjs
```

## Layout

- `skills/muddy-boots/SKILL.md`: what the agent reads. Keep it short.
- `skills/muddy-boots/scripts/boots.mjs`: the command line.
- `scripts/lib/logs.mjs`: finds and reads each agent's session logs.
- `scripts/lib/shell.mjs`: splits shell commands without running them.
- `scripts/lib/effects.mjs`: the rules, from command to footprint.
- `scripts/lib/ledger.mjs`: replays actions and keeps what is left.
- `scripts/lib/probe.mjs`: read-only checks of the machine.
- `scripts/lib/report.mjs`, `redact.mjs`: output and secret masking.
- `test/fixtures/`: fictional session logs, one per agent.

## Adding a rule

Add a `case` in `commandEffects` with an undo command, and a check in `probe.mjs` if there is a read-only way to look. Then add two lines to the `cases` table in the tests: one command that should match and a similar one that should not (`terraform apply` and `terraform plan`).

## Ground rules

- No runtime dependencies. It must run with plain `node`.
- The tool never changes the machine. Checks only list state, undo commands are only printed.
- When unsure, skip it or say "unknown". A wrong footprint costs more trust than a missed one.
- Never commit real session logs. They hold private prompts and sometimes secrets.
