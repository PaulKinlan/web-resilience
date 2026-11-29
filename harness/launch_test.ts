// launch_test.ts — where Chrome's profile lives, what Chrome is started with,
// and what is left behind afterwards.
//
// Pinned because of three things that went wrong for real:
//
//  1. The profile path used to be a parameter. A missing one is interpolated
//     into `--user-data-dir=${dir}` as the literal relative path `undefined`,
//     which Chrome fills with a profile in the working directory while nothing
//     fails — the most likely origin of the 89-file `undefined/` browser
//     profile that was committed at the root of this repo.
//  2. Chrome for Testing was launched without `--use-mock-keychain`, and on
//     macOS it asked the person at the keyboard for their password, repeatedly.
//  3. Killing the harness killed the browser but not its helper processes, and
//     an empty profile directory was left behind in the temp dir.
//
// No browser is needed: a shell script stands in for Chrome — including a
// helper process that outlives the browser and keeps recreating the profile —
// which is enough to exercise the real spawn, profile and teardown paths.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromeArgs, closeChrome, launchChrome } from "./launch.ts";

const posixOnly = { skip: process.platform === "win32" ? "needs a POSIX shell" : false };

test("every launch is muted and gets exactly one profile flag", () => {
  const args = chromeArgs("/tmp/wr-chrome-abc", ["--enable-leak-detection"]);
  assert.ok(args.includes("--mute-audio"));
  assert.ok(args.includes("--headless=new"));
  assert.ok(args.includes("--remote-debugging-port=0"));
  assert.ok(args.includes("--user-data-dir=/tmp/wr-chrome-abc"));
  assert.equal(args.at(-1), "--enable-leak-detection");
  assert.equal(args.filter((a) => a.startsWith("--user-data-dir")).length, 1);
});

test("no launch can reach the OS credential store", () => {
  // Without these, Chrome for Testing on macOS prompts the user for their
  // login password to unlock the Keychain — once per launch.
  for (const extra of [[], ["--enable-leak-detection"]]) {
    const args = chromeArgs("/tmp/wr-chrome-abc", extra);
    assert.ok(args.includes("--use-mock-keychain"), "macOS Keychain is reachable");
    assert.ok(args.includes("--password-store=basic"), "Linux keyring is reachable");
  }
});

interface Sandbox {
  /** An empty working directory, so a stray relative profile is unmistakable. */
  cwd: string;
  /** The OS temp dir for the duration: every profile must land in here. */
  temp: string;
  /** The stand-in Chrome binary. */
  fake: string;
  /** Every process the stand-in started (browser and helper), one pid per line. */
  pids: string;
}

/**
 * A stand-in for Chrome: records its argv into the profile dir it was given,
 * starts a helper process, writes the DevToolsActivePort file launchChrome()
 * waits for, then idles until it is signalled.
 *
 * The helper is the point. Real Chrome is a browser plus a dozen helpers that
 * outlive a browser killed on its own, and against the real thing that left an
 * empty profile directory behind after it had been removed. This helper makes
 * the worst case certain: it recreates the directory every 10ms for as long as
 * it lives, so a teardown that only kills the browser cannot pass here. It gives up by
 * itself after a while so that a failing test cannot leave it running.
 */
async function withFakeChrome(run: (sandbox: Sandbox) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wr-launch-test-")));
  const sandbox: Sandbox = {
    cwd: join(root, "cwd"),
    temp: join(root, "tmp"),
    fake: join(root, "fake-chrome"),
    pids: join(root, "pids.txt"),
  };
  await mkdir(sandbox.cwd);
  await mkdir(sandbox.temp);
  await writeFile(
    sandbox.fake,
    [
      "#!/bin/sh",
      'for arg in "$@"; do',
      "  case $arg in --user-data-dir=*) dir=${arg#--user-data-dir=} ;; esac",
      "done",
      'printf \'%s\\n\' "$@" > "$dir/argv.txt"',
      "(",
      "  i=0",
      "  while [ $i -lt 1500 ]; do",
      '    mkdir -p "$dir/Default" 2>/dev/null && : > "$dir/Default/helper-was-here" 2>/dev/null',
      "    sleep 0.01",
      "    i=$((i + 1))",
      "  done",
      ") &",
      'printf \'%s\\n%s\\n\' "$!" "$$" >> "$WR_FAKE_PIDS"',
      "printf '45678\\n/devtools/browser/fake\\n' > \"$dir/DevToolsActivePort\"",
      "exec sleep 60",
      "",
    ].join("\n"),
  );
  await chmod(sandbox.fake, 0o755);

  const previous = {
    chrome: process.env.WR_CHROME,
    temp: process.env.TMPDIR,
    pids: process.env.WR_FAKE_PIDS,
    cwd: process.cwd(),
  };
  process.env.WR_CHROME = sandbox.fake;
  process.env.TMPDIR = sandbox.temp;
  process.env.WR_FAKE_PIDS = sandbox.pids;
  process.chdir(sandbox.cwd);
  try {
    await run(sandbox);
  } finally {
    process.chdir(previous.cwd);
    restore("WR_CHROME", previous.chrome);
    restore("TMPDIR", previous.temp);
    restore("WR_FAKE_PIDS", previous.pids);
    // Whatever the test concluded, nothing the stand-in started may outlive it.
    let survivors = 0;
    for (const pid of await startedPids(sandbox)) {
      try {
        process.kill(pid, "SIGKILL");
        survivors++;
      } catch {
        // already gone, as it should be
      }
    }
    // Only on a failing run: a helper's last `mkdir -p` is its own process and
    // may still land. Let it, or it recreates the sandbox we are about to remove.
    if (survivors > 0) await new Promise((r) => setTimeout(r, 200));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

/** Every pid the stand-in recorded: its own, and its helper's. */
async function startedPids(sandbox: Sandbox): Promise<number[]> {
  try {
    return (await readFile(sandbox.pids, "utf8")).split("\n").filter(Boolean).map(Number);
  } catch {
    return []; // nothing was ever started
  }
}

/**
 * The whole point of teardown, in one assertion: no process of the stand-in's
 * is still running, and — checked after a pause long enough for a surviving
 * helper to have put it back — no profile directory exists.
 */
async function assertNothingLeft(sandbox: Sandbox, expectedProcesses: number) {
  const pids = await startedPids(sandbox);
  assert.equal(
    pids.length,
    expectedProcesses,
    "the stand-in did not start what was expected",
  );
  for (const pid of pids) {
    assert.ok(await waitUntil(() => !isAlive(pid)), `process ${pid} outlived its Chrome`);
  }
  await new Promise((r) => setTimeout(r, 300));
  assert.deepStrictEqual(
    await readdir(sandbox.temp),
    [],
    "a profile directory was left behind",
  );
  assert.deepStrictEqual(
    await readdir(sandbox.cwd),
    [],
    "something was written to the working directory",
  );
}

function restore(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

async function readArgv(profile: string): Promise<string[]> {
  return (await readFile(join(profile, "argv.txt"), "utf8")).trim().split("\n");
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(condition: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return condition();
}

test(
  "each launch gets its own throwaway profile under the OS temp dir",
  posixOnly,
  async () => {
    await withFakeChrome(async (sandbox) => {
      const { cwd, temp } = sandbox;
      const first = await launchChrome();
      const second = await launchChrome(["--enable-leak-detection"]);
      try {
        assert.equal(first.port, 45678);
        assert.equal(first.wsUrl, "ws://127.0.0.1:45678/devtools/browser/fake");

        for (const launched of [first, second]) {
          assert.ok(isAbsolute(launched.userDataDir));
          assert.ok(
            launched.userDataDir.startsWith(join(temp, "wr-chrome-")),
            `profile is not a fresh dir under the temp dir: ${launched.userDataDir}`,
          );
        }
        assert.notEqual(
          first.userDataDir,
          second.userDataDir,
          "two launches shared a profile",
        );
        assert.equal((await readdir(temp)).length, 2);

        // What Chrome was actually started with, as Chrome saw it.
        assert.deepStrictEqual(
          await readArgv(first.userDataDir),
          chromeArgs(first.userDataDir),
        );
        assert.deepStrictEqual(
          await readArgv(second.userDataDir),
          chromeArgs(second.userDataDir, ["--enable-leak-detection"]),
        );
        for (const launched of [first, second]) {
          const argv = await readArgv(launched.userDataDir);
          for (
            const flag of [
              "--mute-audio",
              "--use-mock-keychain",
              "--password-store=basic",
            ]
          ) {
            assert.ok(argv.includes(flag), `Chrome was started without ${flag}`);
          }
        }

        // The accident this file exists for.
        assert.deepStrictEqual(
          await readdir(cwd),
          [],
          "something was written to the working directory",
        );
      } finally {
        await closeChrome(first.proc);
        await closeChrome(second.proc);
      }
      // Two browsers and two helpers, all gone, and neither profile put back.
      await assertNothingLeft(sandbox, 4);
    });
  },
);

test("a caller cannot choose, or lose, the profile directory", posixOnly, async () => {
  await withFakeChrome(async ({ cwd, temp }) => {
    // The old signature: a path first. Including the ways a path goes missing.
    const oldStyle: unknown[] = [
      "/tmp/wr-audit/.chrome",
      "undefined",
      `${undefined}/.chrome`,
      "",
      null,
      42,
      {},
    ];
    for (const value of oldStyle) {
      await assert.rejects(
        () => launchChrome(value as string[]),
        TypeError,
        `launchChrome(${JSON.stringify(value)}) must be refused`,
      );
    }
    // Smuggling it back in as a flag.
    for (
      const flag of [
        "--user-data-dir=undefined",
        "--user-data-dir=/tmp/mine",
        "--user-data-dir",
        " --user-data-dir=x",
      ]
    ) {
      await assert.rejects(
        () => launchChrome([flag]),
        TypeError,
        `${flag} must be refused`,
      );
    }
    await assert.rejects(() => launchChrome(["--ok", 7 as unknown as string]), TypeError);

    // Refused before anything was created or started.
    assert.deepStrictEqual(await readdir(temp), []);
    assert.deepStrictEqual(await readdir(cwd), []);
  });
});

test(
  "a binary that cannot be started is an error, and leaves no profile behind",
  posixOnly,
  async () => {
    await withFakeChrome(async ({ fake, temp, cwd }) => {
      // Present (so it is chosen) but not executable.
      await chmod(fake, 0o644);
      await assert.rejects(() => launchChrome(), /Failed to spawn/);
      assert.deepStrictEqual(await readdir(temp), []);
      assert.deepStrictEqual(await readdir(cwd), []);
    });
  },
);

/**
 * Run a throwaway harness process that launches (fake) Chrome and then ends in
 * the given way WITHOUT calling closeChrome(). Resolves with how it ended.
 */
async function runHarnessThatEndsBy(
  ending: string,
  sandbox: Sandbox,
  signal?: NodeJS.Signals,
): Promise<
  {
    code: number | null;
    signal: NodeJS.Signals | null;
    profile: string;
    chromePid: number;
  }
> {
  const script = join(sandbox.cwd, "..", "harness.mjs");
  await writeFile(
    script,
    [
      `import { launchChrome } from ${
        JSON.stringify(
          pathToFileURL(fileURLToPath(new URL("./launch.ts", import.meta.url))).href,
        )
      };`,
      "const launched = await launchChrome();",
      // Reported by the harness itself: on the abrupt endings the profile is
      // already gone by the time anyone else could read it.
      'process.stdout.write(JSON.stringify({ profile: launched.userDataDir, pid: launched.proc.pid }) + "\\n");',
      ending,
      "",
    ].join("\n"),
  );

  const child = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", script],
    {
      cwd: sandbox.cwd,
      env: {
        ...process.env,
        WR_CHROME: sandbox.fake,
        TMPDIR: sandbox.temp,
        WR_FAKE_PIDS: sandbox.pids,
      },
      stdio: ["ignore", "pipe", "ignore"],
    },
  );

  const launched = await new Promise<{ profile: string; pid: number }>(
    (resolve, reject) => {
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
        if (out.includes("\n")) resolve(JSON.parse(out.split("\n")[0]));
      });
      child.once("error", reject);
      child.once(
        "close",
        () => reject(new Error(`harness ended before launching: ${out}`)),
      );
    },
  );
  const { profile, pid: chromePid } = launched;
  assert.equal(typeof chromePid, "number");
  // Only meaningful while the harness is idling; the abrupt endings may
  // already have reaped it.
  if (signal) assert.ok(isAlive(chromePid), "the stand-in Chrome should be running");

  const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve({ code: child.exitCode, signal: child.signalCode });
      } else {
        child.once("close", (code, sig) => resolve({ code, signal: sig }));
      }
    },
  );
  if (signal) child.kill(signal);
  return { ...(await ended), profile, chromePid };
}

/** Keep the event loop alive so the process only ends when something ends it. */
const IDLE = "setInterval(() => {}, 1000);";

for (
  const { name, ending, signal, expect } of [
    {
      name: "SIGTERM",
      ending: IDLE,
      signal: "SIGTERM" as const,
      expect: { code: null, signal: "SIGTERM" },
    },
    {
      name: "SIGINT",
      ending: IDLE,
      signal: "SIGINT" as const,
      expect: { code: null, signal: "SIGINT" },
    },
    {
      name: "an uncaught error",
      ending: 'throw new Error("harness blew up");',
      signal: undefined,
      expect: { code: 1, signal: null },
    },
    {
      name: "an unhandled rejection",
      ending: `Promise.reject(new Error("harness blew up")); ${IDLE}`,
      signal: undefined,
      expect: { code: 1, signal: null },
    },
    {
      name: "process.exit() on an error path",
      ending: "process.exit(3);",
      signal: undefined,
      expect: { code: 3, signal: null },
    },
  ]
) {
  test(
    `a harness ended by ${name} leaves no Chrome and no profile behind`,
    posixOnly,
    async () => {
      await withFakeChrome(async (sandbox) => {
        const result = await runHarnessThatEndsBy(ending, sandbox, signal);

        // The harness must still end the way it was ended: cleanup may not turn
        // a signal into a clean exit, or a crash into success.
        assert.deepStrictEqual({ code: result.code, signal: result.signal }, expect);

        assert.ok(
          await waitUntil(() => !isAlive(result.chromePid)),
          `Chrome (pid ${result.chromePid}) outlived the harness`,
        );
        // The browser and its helper; and the helper did not put the profile back.
        await assertNothingLeft(sandbox, 2);
        assert.ok(
          !existsSync(result.profile),
          `profile outlived the harness: ${result.profile}`,
        );
      });
    },
  );
}

test("the checkout carries no profile under a stringified-nothing name", () => {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  for (const name of ["undefined", "null", "NaN"]) {
    assert.ok(
      !existsSync(join(repoRoot, name)),
      `${name}/ exists at the repo root — a profile path was lost before launch`,
    );
  }
});
