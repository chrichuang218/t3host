# Security

T3Host attaches to the official T3 Code desktop app through the Chromium DevTools Protocol (CDP). CDP grants full control over the pages it is connected to, so this document lays out what T3Host exposes, what it defends against, and what it cannot defend against.

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub: **[Report a vulnerability](https://github.com/chrichuang218/t3host/security/advisories/new)**. Do not open a public issue for security problems.

Please include the T3Host version (`t3host --version`), your OS, and the steps to reproduce. `t3host doctor --report` writes a redacted environment report you can attach. You should get a first response within a few days.

Only the latest stable release receives fixes.

## What T3Host touches

| Asset                                            | Access                                                                                                     |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| T3 Code install directory (`app.asar`, binaries) | Never modified                                                                                             |
| `~/.t3/userdata/statev2.sqlite`                  | Opened **read-only** (`node:sqlite`, `readOnly: true`)                                                     |
| `usage-model-rates.json`, `settings.json` there  | Read only (T3 Code's cached price table and your price overrides, for session usage)                       |
| `~/.t3host/`                                     | T3Host's own data: stats archive, exports, logs, custom prices, `install.json`, `runtime.json` (mode 0600) |
| T3 Code renderer windows                         | Attached over CDP while T3Host runs                                                                        |
| T3 Code process                                  | Started by `launch`. On restart, asked to close gracefully; **never force-killed**                         |
| Network                                          | Manual updates and the optional Claude provider routed via the local Cage VM.                              |

## Threat model

### 1. The CDP port

`t3host launch` starts T3 Code with `--remote-debugging-address=127.0.0.1` and a random `--remote-debugging-port`.

- **What it rules out.** The port is never reachable from the network. Web pages cannot use it either, because Chromium rejects WebSocket upgrades that carry a browser `Origin` unless `--remote-allow-origins` is given, and T3Host never passes it.
- **What remains (not mitigated).** CDP has no authentication. While T3 Code runs with a debugging port, **any local process can connect to it**, including processes run by other users on the same machine. Such a process gets the same control over T3 Code that T3Host has.

  T3Host does not make this worse than running T3 Code with a debugging port by hand. Avoid T3Host on machines shared with untrusted local users, or with untrusted software running under your account. Closing T3 Code, or running it without T3Host, closes the port.

### 2. Page scripts vs. T3Host

T3 Code renders untrusted content: model output, Markdown, and HTML previews. T3Host assumes the page's own JavaScript may be hostile and isolates itself from it:

- **Private isolated world.** The RPC binding is registered with `Runtime.addBinding` and `executionContextName: "t3host"`. The renderer scripts are evaluated only in that isolated world. The page's main world has no `__t3hostBridge`, `__t3hostRpc` or `__t3hostApp` globals, and cannot call the backend. The E2E suite asserts this against a real Chromium build.
- **Trusted callers only.** The bridge accepts RPC calls only from the T3Host world of an allow-listed T3 Code app page. Calls from subframes (for example HTML previews) and from other targets are ignored.
- **Closed shadow root.** The UI is mounted in a closed shadow root, so page scripts cannot reach it through `element.shadowRoot`. This is a deterrent rather than a hard boundary, because the DOM itself is shared between worlds.
- **Dangerous actions.**
  - Methods marked dangerous, such as rebuilding the stats archive, require an explicit confirmation flag.
  - The confirmation dialog acts only on trusted (`isTrusted`) user clicks, so a script cannot confirm on your behalf.
  - "Open folder" only reveals paths from the skill scan.
  - External links come from a fixed allow-list.
- **Forged dispose.** Page scripts can dispatch DOM events such as `t3host:dispose`, because the DOM is shared. T3Host only tears down when the bridge has also set a flag inside its private world, which page scripts cannot reach.

### 3. The local control endpoint

The bridge exposes `status` / `focus` / `stop` on a random `127.0.0.1` port. Every request needs a bearer secret stored in `~/.t3host/runtime.json` (mode 0600).

### 4. The web dashboard (`t3host web`)

- Listens on `127.0.0.1` only.
- Rejects requests whose `Host` header is not `127.0.0.1:<port>` or `localhost:<port>`, which blocks DNS rebinding.
- Each run generates a random token. The token is embedded in the page and required in an `x-t3host-token` header on every API call; it is compared in constant time.
- Rejects cross-origin `Origin` headers and non-JSON bodies, so plain HTML forms cannot reach the API.
- Serves the page with a nonce-based Content-Security-Policy, `frame-ancestors 'none'`, `nosniff`, `no-referrer` and `no-store`.

### 5. Updates and supply chain

- **Dependencies.** The GitHub release package has **zero runtime dependencies**. React, Base UI and Tailwind are compiled into `dist/` at build time; see `dist/THIRD_PARTY_LICENSES.txt`.
- **No automatic checks.** T3Host never checks for updates on its own. In the app, a check starts only from Check for updates, and an install only from Update followed by a confirmation that accepts trusted (user-generated) clicks only. The install runs the same `t3host update` in a separate process.
- **What `t3host update` verifies.**
  - Every installation, including a source checkout, uses GitHub CLI with the fixed github.com/chrichuang218/t3host repository. Only the latest stable vX.Y.Z release with a t3host.tgz asset and matching SHA-256 digest is accepted. A failed or unreadable answer is reported as an error, never as up to date.
  - The tarball is installed offline. Global npm installations update in place. Source installs and private copies use a versioned copy in the data folder.
  - Source checkouts are never fetched, pulled, built or modified. Their shortcuts switch to the private copy.
- **Releases.** GitHub Actions builds the tagged commit and publishes the package and SHA256SUMS to GitHub Releases.

### 6. Data and privacy

- No telemetry, no analytics, no crash reporting.
- Diagnostic reports (`t3host doctor --report`, "Copy diagnostic report") replace your home directory and user name with placeholders. They are only written locally or copied to your clipboard.
- Exports are written only when you click Export, to `~/.t3host/exports`.

### 7. Native Claude Cage provider

- The desktop tab checks local configuration and Cage management state on open. Launcher creation requires confirmation. A separate trusted click checks the guest sign-in and requests quota using only SDK control frames. The tab receives a status, normalized quota windows and setup fields. It does not receive OAuth tokens, raw guest replies or account emails. The standalone web dashboard has no Cage RPC methods.
- Opening T3’s native Limits panel through a trusted user interaction or clicking its refresh button can request a Cage quota refresh. The host selects the registered account under the existing admission checks and sends only the fixed `refresh` action and its internal ID to Cage. The isolated renderer receives a status only. The native refresh control also updates T3’s other selected providers. No periodic Cage quota job runs (see the mobile widget exception below when the optional remote/mobile probe refresh is enabled).
- **Optional remote/mobile usage-only probe refresh (off by default).** While disabled, `--version` and probes write no extra state files. Enabling it requires a trusted confirmation in the Claude · Cage tab. Once enabled, the launcher may trigger `refresh` inside T3’s `initialize` window on usage-only probes from T3’s state directory (excluding full health checks that follow `--version` within 45 seconds), bounded to 15 seconds from launch, a shared cross-process lock, a 60-second attempt cooldown and a 20/hour cap. Separate fail-closed files store the version timestamp, attempt counters and auto-disable latch; unreadable or unwritable files block probe refreshes instead of bypassing limits. It re-verifies admission and account revision before merging the new reading, and auto-disables with an audit entry if a probe unexpectedly requests settings. **Residual risk:** T3 does not currently distinguish manual usage clicks from the mobile T3 usage widget; if the mobile widget is installed, foreground widget updates can trigger this path up to once every 5 minutes (subject to the cooldown and hourly cap).

- **Opt in.** `claude-setup` reads the Cage roster and writes a versioned launcher and bundles under the T3Host data directory. T3 registers the provider separately. The launcher, a compiled program on Windows and a script on macOS, starts the bridge with a fixed list of environment variables. The SDK client runs on the host. Model execution, Claude login and CLI probes run in the local VM. No second T3 server or new listening socket is required.
- **Admission.** The launcher checks the dedicated paths, disabled local Claude instances, absence of a fallback model, managed account binding, shared directory and Cage network checks. The host schedules a renewal within four seconds of each successful check. Both ends enforce a deadline of at most fifteen seconds. A failed check closes the pipe. A guest watchdog covers a lost host. The bridge never launches Claude on the host or retries a prompt on a different route. Cage controls network enforcement and the public IP.
- **Data.** The transcript and selection remain in T3. During handoff T3 can send history from other providers to Claude. Claude Code retains its native session data in the VM. The bridge keeps an account fingerprint locally and checks the guest identity before a query. It does not export login files or pass host MCP credentials to guest tools. Use a dedicated empty configuration folder.
- **Guest tools and settings.** Both modes use native Claude Code tools and the bound guest account's user settings, including permissions, plugins and command hooks. In No project, a thread and its verified shared delegates use the same VM working directory without adding shares. The launcher checks the delegation chain, project and worktree against T3's read-only local state at startup and on renewal. Tools and hooks can still reach existing shares with the guest user's access. Review the guest settings and shares before enabling the provider. The launcher excludes project and local settings and keeps strict MCP configuration.
- **Guest images.** Successful `Read` results for images at any unmapped absolute guest path, including files in the guest home directory, can leave local raster previews under `~/.t3host/claude-native/image-cache/`. The bridge uses only image bytes returned by the tool and never opens a guest-supplied path on the host. Approval prompts show the guest target. Previews can outlive the thread and VM until removed manually or evicted under the shared 2 GiB budget.
- **Scope.** This applies only to the configured launcher. Other providers, the T3 application itself, and other software on the machine have independent network behavior. Existing Cage folder grants still apply. Guest tools can change shared files subject to the selected permissions. Desktop-only tools, host paths outside the mapped workspace, and direct manipulation of Claude's guest history from the host are unsupported.

- **Optional automatic project sharing.** Explicitly trusted folders authorize persistent read/write grants for Git repositories below them and verified T3 linked checkouts. A folder reached through a link is refused. macOS compares names as they are on disk, so trust does not extend to a folder whose name differs only in case. Grants apply to the VM and can outlive a session. Removing a trusted folder stops future automatic grants. Revoke existing shares in Cage.

## Out of scope

- Malware already running under your user account. It can read `~/.t3host`, connect to the CDP port, or modify T3 Code directly.
- Vulnerabilities in T3 Code, Chromium or Node.js themselves. Please report those upstream.
