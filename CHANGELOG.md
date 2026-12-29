# Changelog

## [Unreleased]

## [1.2.0] - 2026-12-29

- Add an opt-in **On-demand refresh for remote & mobile limits** setting in Claude · Cage (off by default) so mobile and remote T3 Code clients can refresh Cage subscription limits synchronously during usage-only probes without periodic polling.
- Fix Cage quota merging across 5-hour reset rollovers, sub-second timestamp jitter and readings older than 30 seconds (up to 30 minutes when reset timestamps match).
- Support Claude · Cage on macOS (experimental) with the same features as on Windows: the launcher, sign-in and limit checks, chats with or without a project, guest image previews and on-demand sharing with `t3host claude-trust`.
- Fix update checks and installs on macOS when T3Host is opened from Finder. They now find GitHub CLI and npm installed with Homebrew.
- Fix the macOS shortcut doing nothing after Homebrew upgrades Node.js, and explain it when Node.js is missing. Run `t3host setup` once to apply this to an existing shortcut.
- Follow the system language in macOS dialogs and Cage messages.

## [1.1.0] - 2026-12-25

- Share a Git repository with Claude · Cage on first use when it is below a folder you trust with `t3host claude-trust`. Off by default. Delegated child sessions can now inherit their parent’s workspace, and blocked chats show the reason and next step in the thread instead of only exit code 1.
- Enable native guest tools in Claude · Cage no-project sessions while preserving tool restrictions and approvals, keeping per-thread files on resume, and supporting temporary image previews without adding Windows shares.
- Fix Claude · Cage image previews for unmapped absolute guest paths outside `/tmp`, including the guest home directory and no-project workspaces.
- Fix output speed (`tok/s`) missing from the session usage capsule and details with T3 Code 0.1.17 and later, which no longer fills the database column that linked tool runs to their turn.

## [1.0.0] - 2026-12-20

First public release of T3Host, an independent community project for T3 Code desktop.

### Claude · Cage (experimental, Windows)

- Register Claude Code running in a local Cage Debian VM as a provider in T3 Code’s model picker. Switch between Claude · Cage, Codex and Gemini via Antigravity in a single thread using T3 Code’s native hand-offs.
- Create a dedicated launcher, verify sign-in and see subscription limits. The bridge checks the bound account, shared project and network route during use. A failed check ends the session without falling back to Windows Claude.
- Preview images read by Claude in the guest. Changes to shared project files are written back to the host. See the [setup guide](README.en.md#cage) and [isolation boundaries](SECURITY.md#7-native-claude-cage-provider).

### Desktop tools (Windows, macOS and Linux)

- Compare skill calls across engines, filter manual and automatic invocations, find unused skills and export reports in CSV or JSON.
- Inspect context, estimated output speed and costs, cache hits, token counts and model hand-offs in the session usage capsule. Add custom prices for unpriced models.
- Launch through the T3Host shortcut without patching T3 Code. View diagnostics, copy a redacted report or open a local web dashboard.
- Check for updates on demand from Settings or the CLI. T3Host verifies the release package against GitHub’s SHA-256 digest before installing offline. Updating a source installation switches its shortcuts to a private copy and leaves the checkout intact.

[Unreleased]: https://github.com/chrichuang218/t3host/compare/v1.2.0...HEAD
[1.2.0]: https://github.com/chrichuang218/t3host/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/chrichuang218/t3host/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/chrichuang218/t3host/releases/tag/v1.0.0
