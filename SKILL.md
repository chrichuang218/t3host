---
name: t3host-skill-stats
description: Count, rank and audit local T3 Code skill usage across every engine (Codex, Claude Code, Grok, OpenCode, Antigravity, Pi, Muse Code, …) — invocations, manual vs automatic triggers, daily trend, per-engine split and never-used skills — by reading T3 Code's statev2.sqlite read-only through the T3Host CLI. Use when the user asks which skills they use, how often, on which engine, or which installed skills they never use.
---

# T3Host · Skill usage stats

The T3Host CLI reads `~/.t3/userdata/statev2.sqlite` **read-only** and keeps an incremental archive in `~/.t3host/modules/skill-stats/archive.json`, so history survives deleted threads. It does not use the network or call any model.

Run it with Node.js 22.13+. In the commands below, `<skill-dir>` is the folder that contains this file:

```bash
node "<skill-dir>/bin/cli.mjs" skills --range 30d
```

If you installed the [GitHub release](README.en.md#install) globally, `t3host skills …` works the same way.

## Common tasks

| Goal                                    | Command                                                                                              |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Ranking and unused skills, last 30 days | `skills --range 30d`                                                                                 |
| Only one engine                         | `skills --provider claude` (also `codex`, `grok`, `cursor`, `opencode`, `antigravity`, `pi`, `muse`) |
| Only explicit `$skill` / `/skill` calls | `skills --trigger manual`                                                                            |
| Hide built-in (system) skills           | `skills --no-builtin`                                                                                |
| Only personal or plugin skills          | `skills --source personal` (also `plugin`, `system`; comma-separate several)                         |
| Filter by name or thread title          | `skills --query pdf`                                                                                 |
| Machine-readable data                   | `skills --json` (or `--csv`)                                                                         |
| Interactive dashboard in the browser    | `web` (local only, Ctrl+C to stop)                                                                   |

Ranges: `today`, `7d`, `30d`, `all`.

## Reading the JSON

`skills --json` returns a report with these fields:

- `summary`: `totalInvocations`, `manualCount`, `autoCount`, `uniqueSkillsUsed`, `installedCount`, `unusedCount`, `neverUsedCount`, and `providers` (invocations per engine).
- `skills[]`: per skill, with counts, per-engine split, last use and install info.
- `unusedSkills[]`: installed skills with no invocations in the range.
- `dailySeries[]`: per day, with `total`, `manual`, `auto` and `providers`.
- `recentEvents[]`: the latest invocations with thread titles.

When suggesting cleanups, recommend from `unusedSkills` but let the user decide. Never delete skill folders yourself unless the user asks.
