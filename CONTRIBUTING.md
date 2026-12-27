# Contributing to T3Host

Thanks for helping. Bug reports, fixes and UI polish are all welcome. For larger changes, please open an issue first so we can agree on the approach.

## Ground rules

Every change must keep these properties. Pull requests that break one will not be merged:

1. **Never patch T3 Code.** Leave `app.asar`, binaries and application data files intact. Mount UI over loopback CDP. The optional Claude provider uses T3's native binary-path setting and a separate launcher.
2. **No third-party extension host.** T3Host does not depend on unofficial loaders or extension runtimes.
3. **Read-only data.** `statev2.sqlite` is opened read-only. T3Host writes only under `~/.t3host`.
4. **Zero telemetry.** External package access is limited to user-initiated updates. Keep Claude execution and authentication in Cage, with no fallback to Claude on the host or forwarding of host MCP credentials.
5. **Zero runtime dependencies.** `package.json` has no `dependencies`. Browser libraries are bundled into `dist/` at build time, and the CLI uses Node built-ins only.
6. **Cross-platform.** Windows, macOS and Linux must keep working. Never force-kill T3 Code.
7. **Isolation.** Renderer code runs only in the private `t3host` world. Nothing is exposed to the page's main world.

## Setup

You need Node.js 22.13+ (Node 24 works too) and, for the E2E tests, a local Chrome or Chromium.

```bash
npm ci
npm run build        # dist/: cli.mjs, renderer-boot.js, renderer-app.js, THIRD_PARTY_LICENSES.txt
npm run check        # biome + tsc + build + all tests (same as CI)
```

Useful scripts:

| Script                            | What it does                                                                                                             |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `npm run lint` / `npm run format` | Biome check / apply fixes                                                                                                |
| `npm run typecheck`               | `tsc --noEmit`                                                                                                           |
| `npm test`                        | Build, then unit + E2E tests (Vitest)                                                                                    |
| `npm run test:unit`               | Unit tests only                                                                                                          |
| `npm run test:e2e`                | Real-Chromium E2E against a fake T3 shell                                                                                |
| `npm run playground`              | Serve the fake T3 shell with the real backend, for UI work without T3 Code (`-- --dark --port 4780 --db PATH --lang zh`) |

E2E tests look for Chrome or Chromium in the usual places. Set `T3HOST_E2E_CHROME=/path/to/chrome` to choose a browser, or `T3HOST_E2E=0` to skip them.

`tests/e2e/mac-cage.e2e.test.ts` covers the macOS provider up to the VM boundary, on macOS and Linux.

For the opt-in native bridge tests, build first and set `T3HOST_CAGE_E2E=1` and `T3HOST_NATIVE_E2E=1` on Windows or macOS with T3 Desktop and a running Cage VM. The fixtures follow T3 0.1.18. In a terminal inside a Cage VM, `T3HOST_NATIVE_E2E=1` runs the macOS provider against a standalone T3 server named by `T3HOST_E2E_T3=/path/to/t3`. Run `npm run test:e2e -- --no-file-parallelism`. The tests use a disposable T3 home, simulated model peers, and a guest namespace with only loopback. They do not use your model accounts or change your proxy.

## Project layout

```
bin/cli.mjs                 Dependency-free entry shim (Node version check)
src/cli/                    Argument parsing and commands
src/core/                   Paths, logging, locking, redaction, process helpers
src/cdp/                    Loopback CDP client, target discovery, per-window session
src/host/                   Launcher, bridge, RPC router, setup/install, doctor, update
src/modules/<id>/           Built-in modules: backend/ (Node) and shared/ (isomorphic)
src/renderer/boot/          ~6 KB boot script: footer button, lazy loading, dispose
src/renderer/app/           React UI (Base UI + Tailwind v4) mounted in a closed shadow root
src/web/                    `t3host web`: local dashboard server reusing the React UI
scripts/                    build.mjs (esbuild + Tailwind), playground
tests/unit, tests/e2e       Vitest suites; tests/fixtures/fake-t3 is the fake T3 shell
```

### Adding to a module

T3Host ships built-in modules only. They are bundled at build time.

- A backend in `src/modules/<id>/backend/` that returns a `BackendModule`. Register it in `builtinModules()` in `src/host/bridge.ts`. Its methods are called as `<id>:<method>`. Mark destructive methods `dangerous: true`; the UI must then confirm them through `ConfirmDialog`.
- `builtinModules()` is shared with the Web dashboard. Desktop-only modules such as Claude · Cage belong in the desktop bridge's module list.
- A view in `src/renderer/app/views/<id>/`. Register it in `viewOptions()` / `ViewContent` in `src/renderer/app/shell/HostShell.tsx`; the dialog's view switch then lists it.
- Or, for UI that lives inside T3 Code's own layout (like `session-usage`'s composer capsule): a small piece of the boot script in `src/renderer/boot/` that keeps its element in place across React re-renders and renders into its own closed shadow root, plus React UI in the app for anything heavier (the capsule's popover). Keep the boot part dependency-free and the polling bounded.

### UI conventions

- Reuse the components in `src/renderer/app/ui/`, which are adapted from T3 Code. Use theme colors through Tailwind tokens (`bg-popover`, `text-muted-foreground`, …).
- In hand-written CSS, use `var(--th-*)` variables. Tailwind's own `--color-*` variables are defined on `:host` and do not resolve inside the shadow tree.
- Every user-visible string goes through `t("中文", "English")`.
- Code adapted from T3 Code keeps a header comment naming the source file. Add it to `NOTICE` too.

## Commits and pull requests

- Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `refactor:`, `docs:`, `test:`, `chore:`).
- Keep pull requests focused, and add or update tests for behavior changes.
- `npm run check` must pass. CI runs it on Windows, macOS and Linux with Node 22.13 and 24.
- Add a line to the "Unreleased" section of `CHANGELOG.md` for user-visible changes.
- For UI changes, include before/after screenshots (the playground works well for this).

## Releasing (maintainers)

1. Update `version` in `package.json`.
2. Move the "Unreleased" entries in `CHANGELOG.md` under the new version.
3. Commit, then tag `vX.Y.Z`.
4. Pushing the tag triggers **Release**. It runs the checks, verifies the tag against `package.json`, and publishes `t3host.tgz` and `SHA256SUMS` to GitHub Releases. A manual run only builds and verifies the artifacts. The updater offers a release only when its version is higher than the installed version.

## Security

Please do not report vulnerabilities in public issues. See [SECURITY.md](SECURITY.md).
