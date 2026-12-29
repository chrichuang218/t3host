<h1 align="center"><img src="assets/t3host.png" width="32" align="middle" alt=""> T3Host</h1>

<p align="center">
  <strong>Bring Claude Code from a Cage VM into T3 Code’s model picker</strong><br>
  Let Claude · Cage plan the change, then switch to Codex to write and test it in the same thread.<br>
  Claude Code runs in a local Debian VM. You chat and approve actions in T3 Code.
</p>

<p align="center">
  <a href="#cage"><strong>Set up Cage</strong></a> · <a href="#install">Install</a> · <a href="#features">Stats</a> · <a href="#privacy">Privacy</a> · <a href="#commands">CLI</a> · <a href="README.md">中文</a>
</p>

<p align="center"><code>Claude · Cage on Windows and macOS (experimental)</code><br><sub>Skill stats and thread usage on Windows, macOS and Linux</sub></p>

> T3Host is a community project unaffiliated with T3 Tools Inc. or Anthropic. See the [trademark notice](NOTICE).

https://github.com/user-attachments/assets/778216ff-bb74-4193-ba6e-93d3f7100a19

<p align="center"><sub>Demo video (78s, sound on recommended; Chinese UI). Re-rendered from real recordings with wait times shortened.</sub></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/cage-relay-dark-en.png">
  <img src="docs/images/cage-relay-en.png" alt="In one T3 Code thread, Claude · Cage drafts a design in a Debian VM. The user switches to Codex on Windows to implement and test it, then optionally to Gemini via Antigravity for review.">
</picture>

<p align="center"><sub>Example workflow. You switch models in T3 Code. T3 Code passes along the history and may trim long threads to fit the context budget.</sub></p>

- **Work on the same files.** Share a project folder with Cage so Claude Code can read and edit it. Switch back to Codex on your computer to review the changes and run local tests.
- **Keep Claude Code in the VM.** T3Host checks the account, shared folder and Cage network route at launch and throughout the session. A failed check ends the bridge session. T3Host never falls back to Claude on your computer or retries on another route.
- **No Cage?** Check [tokens and estimated cost by model](#session-usage-capsule) or compare [skill usage across engines](#skill-stats). Stats stay local, with zero telemetry and no changes to T3 Code’s installation.

## Install

You'll need the official [T3 Code desktop app](https://github.com/pingdotgg/t3code) and **Node.js 22.13+**. See the [additional requirements for Claude · Cage](#cage). You can skip Cage setup if you only want stats and usage.

> **For Claude · Cage on macOS**, follow **Install from source** below. The v1.1.0 release includes Claude · Cage for Windows only.

Sign in to [GitHub CLI](https://cli.github.com/) with `gh auth login`, then run these commands in an empty folder. Alternatively, download the [latest release](https://github.com/chrichuang218/t3host/releases/latest) manually or expand **Install from source** below.

```bash
gh release download -R github.com/chrichuang218/t3host -p t3host.tgz
npm install -g --offline ./t3host.tgz
t3host setup
```

`setup` records the installation path, creates a **T3Host** shortcut and offers to open the app. From then on, launch T3 Code via **T3Host**. Click **T3Host** next to **Usage** in the lower left to see your stats.

<details>
<summary>Install a release without GitHub CLI</summary>

Download `t3host.tgz` and `SHA256SUMS` from the same [release](https://github.com/chrichuang218/t3host/releases). Check the package in the download folder.

- On Windows, run `(Get-FileHash .\t3host.tgz -Algorithm SHA256).Hash` in PowerShell and compare it with the first column of `SHA256SUMS`, ignoring case.
- On macOS, run `shasum -a 256 -c SHA256SUMS`.
- On Linux, run `sha256sum -c SHA256SUMS`.

If the digest matches, install the package.

```bash
npm install -g --offline ./t3host.tgz
t3host setup
```

In-app checks and updates still require GitHub CLI. You can also download a newer release and repeat these steps.

</details>

<details>
<summary>Install from source (git clone)</summary>

```bash
git clone https://github.com/chrichuang218/t3host
cd t3host
npm ci
npm run build
node bin/cli.mjs setup
```

The shortcuts initially run T3Host from this checkout. [Updating](#updating) switches them to the latest stable GitHub release. To switch back, run `node bin/cli.mjs setup` in the checkout again.

</details>

<details>
<summary>Shortcuts, renaming older launchers and the first restart</summary>

- Find **T3Host** on the Windows desktop and Start Menu, in your Applications folder on macOS, or in the Linux app menu. The original T3 Code icon stays unchanged.
- If you already opened T3 Code from its original icon, T3Host offers a one-time restart. It requests a normal exit and asks you to close the app manually if that times out. If T3Host is already running, the shortcut brings your window forward.
- Run `t3host setup --no-launch` to rename existing “T3 Code (T3Host)” shortcuts to “T3Host”. If another program uses that name, setup keeps your existing shortcut and tells you.

</details>

<a name="cage"></a>

## Claude · Cage (Windows and macOS, experimental)

[Claude Cage](https://github.com/Lee-xeo/Claude-Cage) manages a local Debian VM. T3Host creates a dedicated launcher so you can register Claude Code from that VM as a native T3 Code provider. You don't need a second T3 server in the guest.

### Try a hand-off

Imagine adding keyboard navigation to a search box. Pick each model in the same T3 Code thread and give it the next task.

| Pick a model                           | Example prompt                                                                                                                                 |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **Claude · Cage**                      | Read the search component. Plan how the arrow keys select a result, Enter opens it and Esc dismisses the list. Flag edge cases before editing. |
| **Codex**                              | Implement that plan, run the tests locally and list any cases the tests missed.                                                                |
| **Gemini** (via Antigravity, optional) | Review the diff against the plan. Could pressing Enter to confirm text in a Chinese input method accidentally open a result?                   |

T3 Code handles model switching, streaming, approvals, stopping and history hand-offs. Switching to Claude may send messages from other providers to Claude. Existing guest threads stay in their original environment. Click the [usage capsule](#session-usage-capsule) to see how much each model used.

### Before you start

- **Install [T3Host](#install) and the full version of Cage** for [Windows](https://github.com/Lee-xeo/Claude-Cage/blob/main/docs/windows.md) or [macOS 14+](https://github.com/Lee-xeo/Claude-Cage/blob/main/docs/getting-started.md) (guides in Chinese). Use a local Debian VM with Node.js 22+ in the guest and T3's default data directory. Windows also needs .NET Framework 4.x.
- **Check the program folder.** T3Host only looks for Cage in the places below. If it isn't there, the Claude · Cage tab won't appear. You can store the VM data elsewhere.
  - Windows: `%LOCALAPPDATA%\Programs\Cage\resources\cage.exe`. If the installer suggests `D:\Cage`, run `Join-Path $env:LOCALAPPDATA 'Programs\Cage'` in PowerShell and enter the full path it prints.
  - macOS: `/Applications/Cage.app` or `~/Applications/Cage.app`.
- **Prepare your account and project.** Sign in to a managed Claude account inside Cage using the environment's network. Dedicated per-account routes are unsupported. Choose **No project** to work in the VM. To start in a project folder on your computer, share it in Cage first.

Restart T3 Code after installing Cage and open **T3Host → Claude · Cage**. Follow the steps below to disable local Claude, create the launcher and register the provider. The standalone web dashboard has no Cage controls.

> **Review guest settings and shares first.** In both modes, tools can access existing Cage shares subject to permissions. Edits change the original files on your computer. Both modes load the bound account's Claude Code user settings inside the VM, including language, plugins and hooks. Account hooks can run commands and read or write memory. Chats exclude project and local settings from shared folders.

### Setup

1. Start the Debian guest in Cage and verify that your account is signed in and the network checks pass.
2. Disable local Claude and other Claude instances in T3 Settings → Agent providers. Remove Claude project overrides and the fallback model. Keep Codex and Antigravity enabled.
3. In **Claude · Cage**, refresh, select your account and choose **Create launcher**, then **Copy all**. In **T3 Settings → Agent providers**, select this computer and all projects. Add a Claude instance named **Claude · Cage**, ID `claude-cage`. **Before saving**, fill in the executable and configuration paths. Leave launch arguments and environment overrides empty. Keep usage access off.
4. Refresh the tab and click **Check sign-in & limits**. This verifies the bound account and reads subscription limits inside Cage without sending a chat message. Choose **Claude · Cage** in **No project** or a shared project. Both modes support native Claude Code tools and run commands inside the Linux VM. **No project** keeps a separate VM directory for each main thread. Its files remain available when you resume or delegate work in the same workspace. Choose approval-required mode to review actions individually.

<details>
<summary>View the launcher setup screen with demo data</summary>

![Claude · Cage setup at the account selection step before creating the launcher (isolated demo)](docs/images/cage-setup-en.png)

</details>

Once the checks pass, the panel shows **Ready to use**. Expand **Shared projects** to see which folders Claude can access.

![Claude · Cage ready to use, showing subscription limits, safety checks and shared projects (demo data)](docs/images/cage-ready-en.png)

<p align="center"><sub>The limits, check results and shared projects shown here are demo data.</sub></p>

<details>
<summary>Optional on-demand Git repository sharing</summary>

Automatic grants are off by default. Regenerate and register the launcher after updating. Run these commands from a built T3Host checkout.

```powershell
node bin/cli.mjs claude-trust --add "E:\Develop\github"
node bin/cli.mjs claude-trust --test "E:\Develop\github\my-repo"
node bin/cli.mjs claude-trust --remove "E:\Develop\github"
```

On macOS, use a local folder, for example `node bin/cli.mjs claude-trust --add ~/code`. Use the repository's real path for the first automatic share. Once the project is shared in Cage, you can also open it through a symlink.

The first command authorizes Git repositories below the folder for sharing on first use, including delegation. Cage mounts only the repository or a verified linked T3 worktree. The second command previews the decision. The third stops future automatic grants. Remove existing grants separately in Cage. Other guest sessions can access and modify shared files. Sharing a linked checkout does not mount its external Git metadata. Files remain editable in the VM, but Git commands do not work there. Commit from your computer instead.

</details>

<details>
<summary>Limits, sign-in troubleshooting, image previews and removal</summary>

### Usage limits and sign-in checks

After setup, open **Usage → Limits** in T3 Code. T3Host reuses a complete reading less than 30 seconds old or requests a refresh from Cage. **Refresh limits** bypasses this cache. T3Host then uses T3’s native refresh button, which refreshes providers in the selected environments. A brief notice flags partial or failed reads. Earlier values may remain visible. Closing the panel cancels the follow-up UI refresh.

To also refresh Claude · Cage limits on demand from **mobile or remote T3 Code** clients, enable **On-demand refresh for remote & mobile limits** under **Subscription limits** in the **Claude · Cage** tab (off by default, requires confirmation; regenerate and re-register the launcher after updating). When enabled, the launcher refreshes Cage limits synchronously during T3’s `initialize` window on usage-only probes (skipping probes within 45 seconds of a `--version` health check, guarded by a 60-second cooldown, a 20/hour cap and an auto-disable tripwire). A mobile refresh requested within 45 seconds after a periodic health check is silently skipped. Note: if you install the T3 mobile usage widget, foreground widget updates can also trigger this path every 5 minutes.

The tab refreshes local status automatically. Only a manual check queries the guest for sign-in and limits. A sign-in check lasts up to 24 hours across lease renewals while the account, launcher and network configuration match; every chat still re-verifies the guest account when it starts. A failed Cage status read or a brief lease lapse only hides the result until the same gate run returns. Limit readings older than 30 minutes are greyed out with a prompt to check again instead of reverting to Not checked. After a restart, the tab reuses a sanitized successful result only after verifying the current setup and lease. Select **Check again** for fresh limits.

### Sign-in troubleshooting

Refresh and `t3host claude-setup --account 01 --check` only check configuration and routing. If T3 shows both an account warning and missing limits, verify Claude Code sign-in inside Cage, then refresh Agent providers and Usage limits in T3. Leave local Claude disabled. Terminal users can create the launcher with `t3host claude-setup --account 01` using their account number. From source use `node bin/cli.mjs` in place of `t3host`.

### Limitations

T3 can trim long histories when transferring context between providers. MCP servers and attachment paths that only exist on your computer are unavailable in the VM. Edits to shared files change the originals. Authorize each additional worktree in Cage. A failed account, shared-path or network check ends the current bridge session. Once the issue is resolved, refresh the provider and retry manually.

### Guest image previews

T3 opens images in the shared project from the original files. For unmapped guest images, such as `/home/user/shot.png` or `/tmp/shot.png`, T3 shows a preview in tool history and replies when Claude uses `Read` with the absolute path. This also works without a project and requires no extra folder shares. Embedded images use the copy read in that turn. For a link or standalone path, T3Host adds the preview at the end of the reply.

T3Host caches PNG, JPEG, GIF and WebP previews (up to 10 MiB each) in `~/.t3host/claude-native/image-cache/`. The cache survives restarts and evicts the oldest images first above 2 GiB. Evicted previews disappear from history. Save the image in a shared project if you need the original or the tool returns no image data. Upgrading does not backfill earlier reads.

### Upgrading and disabling the provider

After an upgrade, regenerate the launcher if prompted and replace both paths in the same `claude-cage` instance. On macOS, also regenerate it after removing the Node.js that created it. Homebrew upgrades of Node.js need no change. To turn it off, switch to a different provider and disable or remove `claude-cage` in T3. Detaching T3Host’s UI alone leaves the provider installed. See [isolation boundaries](SECURITY.md#7-native-claude-cage-provider).

</details>

## Features

These features work on Windows, macOS and Linux without Cage.

### Skill stats

Compare calls across Codex, Claude Code, OpenCode, Antigravity and other engines. Filter by date, source, engine and trigger to separate explicit `$skill` or `/skill` requests from skills the agent loaded automatically.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/skill-stats-dark-en.png">
  <img src="docs/images/skill-stats-en.png" alt="30 days of skill usage in T3Host, with daily calls across four engines, manual and automatic counts, and a skill ranking">
</picture>

<p align="center"><sub>Demo data. T3Host follows T3 Code’s theme and language (English or Simplified Chinese).</sub></p>

Press `/` to search by skill name or thread title. Open a ranked skill to see recent calls, copy `$skill-name` to use it in a chat, and press `Esc` to return.

- **Explore daily activity.** Each color represents an engine. Hover for a day's counts, or focus the chart with `Tab` and step through dates with the arrow keys. Other supported engines include Grok, Grok Build, Pi and Muse Code.
- **Find unused skills.** See installed skills with no calls matching the current filters, grouped by personal, plugin and built-in sources. The folder button opens the directory. T3Host never deletes a skill for you.
- **Export the data.** Save CSV or JSON to `~/.t3host/exports` or run `t3host skills --range 30d` in a terminal. See the [skill guide](SKILL.md) for more queries.

![Unused skills grouped by source, with buttons to copy an invocation or open the skill folder (demo data)](docs/images/unused-skills-en.png)

### Session usage capsule

Next to the model picker, see context use, estimated output speed for the last measurable turn (`tok/s`), estimated thread cost and the latest cache hit rate (`CH`). On narrow screens, figures drop off from the right. During the first turn, only context may be available.

<p align="center">
  <img src="docs/images/capsule-en.png" width="490" alt="An expanded usage capsule showing the hand-off from Claude Code to Codex, token counts and estimated costs by model above the composer"><br>
  <sub>Demo data and sample rates. The latest turn’s cache hit rate can differ from the rate across the whole thread.</sub>
</p>

Click the capsule for token counts, engine hand-offs and per-model usage. Hover over output speed or focus it with `Tab` to see the calculation. To hide the capsule, turn off **Show the usage capsule** in **Settings**.

<details>
<summary>How cost, output speed and refresh intervals work</summary>

- **Estimated output speed** divides output tokens (including reasoning) by elapsed seconds in a completed main-agent turn after deducting identifiable waits. Overlapping waits for tools, approval or user input count once. Tools running alongside visible output or reasoning are treated as concurrent. The estimate includes first-token latency and can differ from pure decoding TPS. The average divides total measured output by total measured time. Turns without reliable timings or with less than one second of model time are skipped.
- **Cost.** Estimated with the price table T3 Code caches for its own Usage page and any prices you set in T3 Code. Models missing from it (such as `glm-5.4`) show as unpriced, never as $0.00. You can set their price in the popover or in Settings (kept only in `~/.t3host`); costs update as soon as you save.
- **Refresh intervals.** Read-only queries of `statev2.sqlite`: every 3 s while a turn runs, every 15 s while the window is focused, never in the background. Switching threads or sending a message refreshes right away.

</details>

### Settings and diagnostics

[Check for updates](#updating), set model prices or select **Copy diagnostic report** for a redacted report. Diagnostics show one line when everything works and list any failed checks. Expand **Details** for individual results, runtime information and timings from the last launch.

<details>
<summary>View Settings with demo data</summary>

![Settings with GitHub updates, the capsule switch, a sample model price and collapsed diagnostics](docs/images/about-en.png)

</details>

## Privacy

- **Stats stay on your machine.** T3Host sends no telemetry and opens `statev2.sqlite` read-only. It keeps the archive, exports, logs and custom rates in `~/.t3host`. Deleting a T3 Code thread leaves its archived statistics intact.
- **Network access.** Stats and usage queries run locally. Manual checks and updates contact GitHub Releases. If you enable Claude · Cage, Claude Code uses the guest network to reach model services.
- **Page isolation.** T3Host runs in a private CDP isolated world with its UI in a closed shadow root. Actions such as rebuilding the archive require a genuine user click to confirm.
- **Local dashboard.** `t3host web` listens on `127.0.0.1` only. It checks Host, Origin and a random token generated for each run.

> **The local debugging port has no authentication.** T3Host starts T3 Code with a random port bound to `127.0.0.1`. Other processes on the same machine can use it to control the window. Use T3Host on a trusted machine. `t3host stop` detaches the UI. Fully quit T3 Code to close the port. See [Security](SECURITY.md).

## Commands

| Command                                | What it does                                                                                  |
| -------------------------------------- | --------------------------------------------------------------------------------------------- |
| `t3host setup [--app PATH]`            | Create the "T3Host" shortcuts                                                                 |
| `t3host` / `t3host launch`             | Open T3 Code with T3Host (focuses it if already running)                                      |
| `t3host status [--json]`               | Show whether T3Host is attached                                                               |
| `t3host stop`                          | Detach T3Host; T3 Code keeps running                                                          |
| `t3host attach [--port N] [--replace]` | Attach to a T3 Code that already has a debugging port; `--replace` hot-swaps a running T3Host |
| `t3host doctor [--json] [--report]`    | Diagnose problems; `--report` writes a redacted bug report                                    |
| `t3host skills [options]`              | Skill stats in the terminal (`--range 30d`, `--provider claude`, `--json`, `--csv`, …)        |
| `t3host web [--port N] [--no-open]`    | Stats and diagnostics in your browser, without Cage (`127.0.0.1` only)                        |
| `t3host claude-setup [options]`        | Prepare or verify the native Claude · Cage provider                                           |
| `t3host claude-trust [options]`        | Manage folders whose Git repositories may be shared on demand                                 |
| `t3host update [--check]`              | Manually check for or install the latest stable GitHub release                                |

See `t3host --help` for all options.

## Updating

Open **Settings → Check for updates** to compare your installation with the latest stable [GitHub release](https://github.com/chrichuang218/t3host/releases). If a newer version is available, select **Update** and confirm. The same row shows progress and the result. The full log is in `~/.t3host/update.log`.

T3Host contacts GitHub only when you check or install an update. GitHub CLI needs read access to the repository. T3Host accepts stable `vX.Y.Z` tags, verifies the SHA-256 digest of `t3host.tgz` against GitHub’s release metadata and installs the package offline. Settings reports a missing release or an access error.

- **Global npm installs** update the existing global package.
- **Source installs and private copies** install the release in `~/.t3host/app/<version>`. Your shortcuts switch to that copy. Your checkout and local changes stay intact.

T3Host switches to the new version without restarting T3 Code. Settings shows a manual install command only when it cannot install the release directly.

You can also update from a terminal. If you have no global `t3host` command, substitute `node "$HOME/.t3host/bin/launch.mjs"` for it.

```bash
t3host update --check   # check only
t3host update           # install the new version
```

## How it works

T3Host attaches through the Chromium DevTools Protocol (CDP). It leaves T3 Code’s `app.asar`, code signature and automatic updates intact.

1. **Launch.** `launch` starts the official T3 Code executable with only `--remote-debugging-address=127.0.0.1 --remote-debugging-port=<random port>` added.
2. **Attach.** The bridge attaches to T3 Code's app windows only. It registers its channel inside a private isolated world and injects a small entry script.
3. **Lazy load.** Hover, focus or click the T3Host button or the usage capsule to load the full UI. Skill stats scan in a background worker. Opening the capsule skips that scan.
4. **One instance.** Only one T3Host runs at a time; its state is in `~/.t3host/runtime.json`.
5. **Logs.** Launch logs go to `~/.t3host/launch.log`. Per-stage results of recent launches go to `~/.t3host/startup.json`.

## Uninstall

If you enabled Claude · Cage, disable or remove the provider in T3 settings first.

1. Run `t3host stop`, or just close T3 Code.
2. Delete the "T3Host" shortcuts:
   - Windows: Desktop and Start Menu.
   - macOS: `~/Applications`.
   - Linux: `~/.local/share/applications/t3code-t3host.desktop`.
3. Delete `~/.t3host`. This also removes the stats archive and your exports.
4. If you installed globally, run `npm rm -g t3host`.

The official installation stays intact.

## Troubleshooting

Run `t3host doctor`, or click "Copy diagnostic report" under Diagnostics in Settings. The report has your user name and home path removed. Review it, then paste it into a new [issue](https://github.com/chrichuang218/t3host/issues).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

```bash
npm ci
npm run check        # lint + typecheck + unit tests + real-browser E2E
npm run playground   # work on the UI against a fake T3 shell, no T3 Code needed
```

If T3Host helps you, consider giving it a ⭐ star. How do you split work between models? Share your workflow in [Issues](https://github.com/chrichuang218/t3host/issues).

Community link · [LINUX DO](https://linux.do/)

## License

[MIT](LICENSE). Some UI components and the engine icons are adapted from T3 Code (MIT). See [NOTICE](NOTICE) for third-party notices.
