// launch.ts — spawn headless Chrome and resolve its CDP WebSocket endpoint.
// Mirrors the web-uplift evidence pattern (raw CDP, no puppeteer dependency).
//
// The endpoint is read from the DevToolsActivePort file Chrome writes into the
// user-data-dir, NOT by scraping stderr. Scraping raced the browser (one chunk
// per poll, so the line could be missed) and left stderr undrained, which can
// wedge Chrome once the pipe buffer fills. The file is also the only reliable
// source when Chrome is started with --remote-debugging-port=0.

import { type ChildProcess, spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { resolveChrome } from "./env.ts";

export interface Launched {
  port: number;
  wsUrl: string;
  proc: ChildProcess;
  /** The binary we actually launched — worth recording in the audit report. */
  binary: string;
  /** The throwaway profile this Chrome is using; removed by closeChrome(). */
  userDataDir: string;
}

const STARTUP_TIMEOUT_MS = 30_000;

/**
 * Every Chrome we started that has not been closed yet, and its profile.
 * closeChrome() takes entries out; whatever is still here when the process
 * ends is reaped by the exit hooks below.
 */
const live = new Map<ChildProcess, string>();

/**
 * Chrome is a tree, not a process: a browser plus a dozen helpers (renderers,
 * GPU, network service). Killing only the browser leaves the helpers running
 * for a moment with the profile still open. Observed for real: SIGTERM to the
 * harness, every Chrome process gone moments later, and an empty `wr-chrome-*`
 * directory left in the temp dir — what you would see if a helper recreated
 * it after it had been removed. So Chrome is started as the leader of its own
 * process group and is always killed as a group; then nothing is left that
 * could write, and the directory stays removed.
 *
 * POSIX only. On Windows `detached` means "open a console window", so there
 * the browser is signalled on its own, as before.
 */
const OWN_PROCESS_GROUP = process.platform !== "win32";

/** SIGKILL the browser and every helper. Synchronous; safe to call twice. */
function killTree(proc: ChildProcess) {
  if (proc.pid === undefined) return; // never started
  if (OWN_PROCESS_GROUP) {
    try {
      // Negative pid: the whole group. Helpers can outlive the browser, so
      // this is sent even if the browser itself has already exited.
      process.kill(-proc.pid, "SIGKILL");
      return;
    } catch {
      // No such group: every member is already gone. Fall through in case
      // the platform did not give us a group at all.
    }
  }
  try {
    if (!hasExited(proc)) proc.kill("SIGKILL");
  } catch {
    // already gone
  }
}

/**
 * Last-resort cleanup for a harness that is going away without having called
 * closeChrome(): an uncaught error, a process.exit() on some error path, or a
 * signal. Chrome is our child but not our dependant — left alone it keeps
 * running headless, forever, on a profile nobody will ever remove.
 *
 * Synchronous on purpose: an "exit" handler gets no further turns of the event
 * loop, so there is no graceful SIGTERM-and-wait here, only SIGKILL.
 *
 * What this cannot cover: SIGKILL of the harness itself, or the machine going
 * down. Nothing in-process can.
 */
function reapAll() {
  for (const [proc, profile] of live) {
    live.delete(proc);
    killTree(proc);
    try {
      // The whole tree has been killed, but a write that was already inside
      // the kernel can still land; retry rather than leave a half-removed dir.
      rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // best effort: we are on the way out
    }
  }
}

let exitHooksInstalled = false;

/** Installed on first launch, so merely importing this module changes nothing. */
function installExitHooks() {
  if (exitHooksInstalled) return;
  exitHooksInstalled = true;

  // Normal exit, process.exit(), uncaught exception, unhandled rejection.
  process.once("exit", reapAll);

  // A signal with a listener no longer terminates the process by itself, so
  // clean up and then die of the same signal — `once` has already removed
  // this listener, restoring the default action — and our parent sees the
  // truth about how we ended.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.once(signal, () => {
      reapAll();
      process.kill(process.pid, signal);
      // Still running a moment later means the signal could not take its
      // default action (blocked, or ignored by whoever started us). Chrome is
      // already gone, so carrying on would only relaunch it: leave regardless,
      // with the exit status a shell would have reported for this signal.
      setTimeout(() => process.exit(128 + constants.signals[signal]), 250);
    });
  }
}

/**
 * Where Chrome's profile lives: a brand-new directory under the OS temp dir,
 * one per launch, removed when that Chrome is closed. Callers do not get a
 * say (set TMPDIR to move the lot).
 *
 * This used to be a parameter, and that was a hazard. A profile path that is
 * missing by the time it gets here is interpolated into
 * `--user-data-dir=${dir}` as the literal relative path `undefined`; Chrome
 * resolves that against the working directory and fills it with a profile,
 * and nothing fails. That is the most likely origin of the 89-file
 * `undefined/` directory that sat at the root of this repo: a Chrome profile,
 * committed by accident. (No call in the history passes a missing path, so
 * the invocation itself was never recorded.) A path nobody can pass cannot go
 * missing, cannot point at a real browser profile, and cannot be left behind
 * in a checkout.
 *
 * A fresh profile per launch is also simply the right state for an audit: a
 * reused one resurrects the service workers and caches of the previous run.
 */
async function createProfileDir(): Promise<string> {
  return await mkdtemp(join(tmpdir(), "wr-chrome-"));
}

/**
 * The exact argv Chrome is started with. Pure, so it can be tested.
 *
 * `--use-mock-keychain` and `--password-store=basic` are not optional. An
 * automated Chrome has no business in the user's credential store, and on
 * macOS it does not fail quietly: launched without them, Chrome for Testing
 * asked the person at the keyboard for their login password, repeatedly,
 * while this harness was being run. The mock keychain (macOS) and the basic
 * store (Linux: no gnome-keyring / kwallet) keep Chrome out of both.
 */
export function chromeArgs(userDataDir: string, extraArgs: string[] = []): string[] {
  return [
    "--headless=new",
    "--mute-audio",
    "--use-mock-keychain",
    "--password-store=basic",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "about:blank",
    ...extraArgs,
  ];
}

/**
 * Launch headless Chrome on a fresh throwaway profile.
 *
 * `extraArgs` are appended to our own. They may not relocate the profile.
 */
export async function launchChrome(extraArgs: string[] = []): Promise<Launched> {
  // Checked at runtime because the callers that get this wrong are the ones
  // TypeScript never sees. The old signature took the profile path first; a
  // string here would otherwise be spread into one flag per character.
  if (!Array.isArray(extraArgs) || extraArgs.some((arg) => typeof arg !== "string")) {
    throw new TypeError(
      "launchChrome(extraArgs) takes a list of extra Chrome flags. The profile " +
        "directory is no longer a parameter: every launch gets its own temp profile.",
    );
  }
  const relocating = extraArgs.find((arg) => /^--user-data-dir(=|$)/.test(arg.trim()));
  if (relocating !== undefined) {
    throw new TypeError(
      `launchChrome: ${JSON.stringify(relocating)} is not allowed — the profile ` +
        "directory is always a fresh temp dir.",
    );
  }

  const binary = resolveChrome();
  installExitHooks();
  const userDataDir = await createProfileDir();
  const portFile = join(userDataDir, "DevToolsActivePort");

  let proc: ChildProcess;
  try {
    proc = spawn(binary, chromeArgs(userDataDir, extraArgs), {
      stdio: ["ignore", "pipe", "pipe"],
      // Its own process group, so killTree() can take the helpers with it.
      detached: OWN_PROCESS_GROUP,
    });
  } catch (error) {
    // Rejected before a process existed (a malformed argument, say): there is
    // no Chrome to close, so the profile we just made is ours to remove here.
    rmSync(userDataDir, { recursive: true, force: true });
    throw error;
  }
  live.set(proc, userDataDir);

  // A binary that cannot be started reports through an event, not a throw.
  let spawnError: Error | null = null;
  proc.once("error", (error) => {
    spawnError = error;
  });

  // Drain both pipes continuously; keep a tail for diagnostics. An undrained
  // pipe is a deadlock waiting to happen.
  const diagnostics = drain(proc);

  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const endpoint = await readPortFile(portFile);
    if (endpoint) {
      return { ...endpoint, proc, binary, userDataDir };
    }
    if (spawnError || hasExited(proc)) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  await closeChrome(proc);
  const failure = spawnError as Error | null;
  if (failure) {
    throw new Error(`Failed to spawn '${binary}': ${failure.message}`);
  }
  throw new Error(launchFailureMessage(binary, diagnostics.tail()));
}

/** Read DevToolsActivePort: line 1 is the port, line 2 the browser ws path. */
async function readPortFile(
  portFile: string,
): Promise<{ port: number; wsUrl: string } | null> {
  let contents: string;
  try {
    contents = await readFile(portFile, "utf8");
  } catch {
    return null;
  }
  const [portLine, wsPath] = contents.split("\n");
  const port = Number(portLine?.trim());
  if (!Number.isFinite(port) || port <= 0) return null;
  // Chrome writes the port before the ws path; wait for both.
  if (!wsPath?.startsWith("/")) return null;
  return { port, wsUrl: `ws://127.0.0.1:${port}${wsPath.trim()}` };
}

interface Diagnostics {
  tail(): string;
}

function drain(proc: ChildProcess): Diagnostics {
  const chunks: string[] = [];
  const keep = 40; // lines of context is plenty to explain a failed launch

  const pump = (stream: NodeJS.ReadableStream | null) => {
    if (!stream) return;
    const decoder = new TextDecoder();
    stream.on("data", (chunk: Uint8Array) => {
      chunks.push(decoder.decode(chunk, { stream: true }));
      if (chunks.length > keep * 4) chunks.splice(0, chunks.length - keep * 4);
    });
    stream.on("error", () => {});
  };
  pump(proc.stderr);
  pump(proc.stdout);

  return {
    tail: () => chunks.join("").split("\n").slice(-keep).join("\n").trim(),
  };
}

function hasExited(proc: ChildProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

/** Resolves once the process is gone (immediately if it already is). */
function exited(proc: ChildProcess): Promise<void> {
  if (hasExited(proc)) return Promise.resolve();
  return new Promise((resolve) => {
    proc.once("exit", () => resolve());
    // Never started at all: there will be no "exit" to wait for.
    proc.once("error", () => resolve());
  });
}

function launchFailureMessage(binary: string, stderrTail: string): string {
  const lines = [
    `Chrome did not expose a DevTools port within ${STARTUP_TIMEOUT_MS / 1000}s.`,
    `  binary: ${binary}`,
  ];
  if (stderrTail) lines.push("", "Chrome output:", indent(stderrTail));
  if (/remote debugging|not allowed|policy/i.test(stderrTail)) {
    lines.push(
      "",
      "This looks like the RemoteDebuggingAllowed enterprise policy blocking CDP.",
      "Managed Chrome cannot be driven; use a Chrome for Testing build instead:",
      "  npx @puppeteer/browsers install chrome@stable",
      "  export WR_CHROME=<path printed by the installer>",
    );
  }
  lines.push("", "Run `bin/wr doctor` to see every candidate binary.");
  return lines.join("\n");
}

function indent(text: string): string {
  return text.split("\n").map((l) => `  ${l}`).join("\n");
}

export async function closeChrome(proc: ChildProcess) {
  try {
    await terminate(proc);
  } finally {
    // The browser has been asked nicely and is gone. Its helpers may not be:
    // sweep the group so that nothing is still writing to the profile when it
    // is removed. The profile is disposable, so they are owed no grace.
    killTree(proc);
    const profile = live.get(proc);
    if (profile) {
      live.delete(proc);
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        .catch(() => {});
    }
  }
}

async function terminate(proc: ChildProcess) {
  // No pid means the spawn itself failed; there is nothing to signal.
  if (proc.pid === undefined || hasExited(proc)) return;
  if (!proc.kill("SIGTERM")) return; // already gone
  // Give Chrome a moment to flush profile state, then insist.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gone = await Promise.race([
    exited(proc).then(() => true),
    new Promise<boolean>((r) => {
      timer = setTimeout(() => r(false), 2000);
    }),
  ]);
  clearTimeout(timer);
  if (!gone) {
    killTree(proc);
    await exited(proc);
  }
}
