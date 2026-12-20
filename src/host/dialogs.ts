// User prompts that work both from a terminal and from a hidden shortcut launch.

import readline from "node:readline/promises";
import { type CommandRunner, psQuote, runCommand, runPowerShell } from "../core/exec";
import { tr } from "../core/i18n";

export interface ConfirmOptions {
  title?: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
}

export interface Dialogs {
  /** Resolves true only on an explicit "yes" (closing the dialog counts as "no"). */
  confirm(opts: ConfirmOptions): Promise<boolean>;
  alert(opts: { title?: string; message: string; error?: boolean }): Promise<void>;
}

export interface DialogOptions {
  assumeYes?: boolean;
  interactive?: boolean;
  platform?: NodeJS.Platform;
  run?: CommandRunner;
  log?: (line: string) => void;
}

const DEFAULT_TITLE = "T3Host";

async function hasCommand(run: CommandRunner, name: string): Promise<boolean> {
  const res = await run("sh", ["-c", `command -v ${name}`], { timeoutMs: 3000 });
  return res.code === 0 && Boolean(res.stdout.trim());
}

export function createDialogs({
  assumeYes = false,
  interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  platform = process.platform,
  run = runCommand,
  log = (line) => console.log(line),
}: DialogOptions = {}): Dialogs {
  if (assumeYes) {
    return {
      async confirm(opts) {
        log(`${opts.message}\n→ ${tr("已自动确认 (--yes)", "auto-confirmed (--yes)")}`);
        return true;
      },
      async alert(opts) {
        log(opts.message);
      },
    };
  }

  if (interactive) {
    return {
      async confirm(opts) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        try {
          const answer = await rl.question(
            `\n${opts.message}\n${opts.confirmLabel ?? tr("继续", "Continue")}? (Y/n) `,
          );
          return /^\s*(y|yes|是|好)?\s*$/i.test(answer);
        } finally {
          rl.close();
        }
      },
      async alert(opts) {
        log(`\n${opts.message}`);
      },
    };
  }

  if (platform === "win32") {
    const messageBox = (o: { title?: string; message: string }, buttons: string, icon: string) =>
      runPowerShell(
        [
          "Add-Type -AssemblyName System.Windows.Forms",
          // A hidden TopMost owner keeps the box above T3 Code even though we were launched hidden.
          "$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }",
          `$r = [System.Windows.Forms.MessageBox]::Show($owner, ${psQuote(o.message)}, ${psQuote(o.title ?? DEFAULT_TITLE)}, '${buttons}', '${icon}')`,
          "Write-Output $r",
        ].join("\n"),
        run,
        24 * 60 * 60_000,
      );
    return {
      async confirm(opts) {
        const res = await messageBox(opts, "YesNo", "Question");
        return res.stdout.trim() === "Yes";
      },
      async alert(opts) {
        await messageBox(opts, "OK", opts.error ? "Error" : "Information");
      },
    };
  }

  if (platform === "darwin") {
    const q = (s: string) => JSON.stringify(s);
    return {
      async confirm(opts) {
        const ok = opts.confirmLabel ?? tr("继续", "Continue");
        const cancel = opts.cancelLabel ?? tr("取消", "Cancel");
        const res = await run(
          "osascript",
          [
            "-e",
            `display dialog ${q(opts.message)} with title ${q(opts.title ?? DEFAULT_TITLE)} buttons {${q(cancel)}, ${q(ok)}} default button ${q(ok)} cancel button ${q(cancel)} with icon note`,
          ],
          { timeoutMs: 24 * 60 * 60_000 },
        );
        return res.code === 0;
      },
      async alert(opts) {
        await run(
          "osascript",
          [
            "-e",
            `display alert ${q(opts.title ?? DEFAULT_TITLE)} message ${q(opts.message)}${opts.error ? " as critical" : ""}`,
          ],
          { timeoutMs: 24 * 60 * 60_000 },
        );
      },
    };
  }

  return {
    async confirm(opts) {
      const title = opts.title ?? DEFAULT_TITLE;
      if (await hasCommand(run, "zenity")) {
        const res = await run(
          "zenity",
          [
            "--question",
            `--title=${title}`,
            `--text=${opts.message}`,
            `--ok-label=${opts.confirmLabel ?? tr("继续", "Continue")}`,
            `--cancel-label=${opts.cancelLabel ?? tr("取消", "Cancel")}`,
          ],
          { timeoutMs: 24 * 60 * 60_000 },
        );
        return res.code === 0;
      }
      if (await hasCommand(run, "kdialog")) {
        const res = await run("kdialog", ["--title", title, "--yesno", opts.message], {
          timeoutMs: 24 * 60 * 60_000,
        });
        return res.code === 0;
      }
      // No way to ask: show a notification and do nothing destructive.
      if (await hasCommand(run, "notify-send")) await run("notify-send", [title, opts.message]);
      log(opts.message);
      return false;
    },
    async alert(opts) {
      const title = opts.title ?? DEFAULT_TITLE;
      if (await hasCommand(run, "zenity")) {
        await run("zenity", [
          opts.error ? "--error" : "--info",
          `--title=${title}`,
          `--text=${opts.message}`,
        ]);
      } else if (await hasCommand(run, "kdialog")) {
        await run("kdialog", ["--title", title, opts.error ? "--error" : "--msgbox", opts.message]);
      } else if (await hasCommand(run, "notify-send")) {
        await run("notify-send", [title, opts.message]);
      }
      log(opts.message);
    },
  };
}
