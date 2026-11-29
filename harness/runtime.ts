// runtime.ts — the few process-level primitives every entry point needs.
//
// Kept in one place so the CLIs (doctor, audit, eval, autoresearch, …) agree
// on what "the arguments", "am I the entry point", "run a command" and "exit"
// mean. Everything here is Node built-ins; the harness has no runtime npm
// dependencies.

import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { constants } from "node:os";
import process from "node:process";
import { fileURLToPath } from "node:url";

/** Command-line arguments after the script path. */
export const args: string[] = process.argv.slice(2);

/**
 * True when the module with this `import.meta.url` is the program's entry
 * point, as opposed to being imported (by a test, or by another entry point).
 *
 * Compared by real path: `bin/wr` is routinely reached through a symlink, and
 * Node resolves the entry module's URL to its real location.
 */
export function isMain(moduleUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

/**
 * Exit once stdout and stderr have drained.
 *
 * A bare `process.exit()` discards whatever a pipe has not accepted yet: on
 * macOS a piped stdout is cut at 64KB. Reports are read back by other
 * processes (the autoresearch loop, CI), so a truncated one is a wrong one.
 */
export async function exit(code: number): Promise<never> {
  await Promise.all(
    [process.stdout, process.stderr].map((stream) =>
      new Promise<void>((resolve) => {
        if (stream.destroyed || stream.writableEnded) return resolve();
        stream.write("", () => resolve());
      })
    ),
  );
  process.exit(code);
}

export interface CommandResult {
  /** Exit code; 128 + signal number when the child was killed by a signal. */
  code: number;
  stdout: string;
  stderr: string;
}

export interface CommandOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Written to the child's stdin, which is then closed. */
  input?: string;
  /** Let the child write straight to our stdout instead of capturing it. */
  inheritStdout?: boolean;
}

/**
 * Run a command to completion and capture its output. A non-zero exit is a
 * result, not an exception; only failing to start the command rejects.
 */
export function runCommand(
  command: string,
  commandArgs: string[],
  options: CommandOptions = {},
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: [
        options.input === undefined ? "ignore" : "pipe",
        options.inheritStdout ? "inherit" : "pipe",
        "pipe",
      ],
    });

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));

    if (child.stdin) {
      // A child that exits without reading its stdin closes the pipe under
      // us. That is its business, not a failure of ours.
      child.stdin.on("error", () => {});
      child.stdin.end(options.input);
    }

    child.once("error", reject);
    child.once("close", (code, signal) => {
      resolve({
        code: code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1),
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
  });
}
