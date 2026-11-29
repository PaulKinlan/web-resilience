import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkPaths, checkWorktree, parsePorcelainZ, policy } from "./isolation.ts";

test("parsePorcelainZ reads modified, added and untracked entries", () => {
  const out =
    " M skills/web-resilience-audit/SKILL.md\0A  guides/new.md\0?? guides/draft.md\0";
  assert.deepStrictEqual(parsePorcelainZ(out), [
    "skills/web-resilience-audit/SKILL.md",
    "guides/new.md",
    "guides/draft.md",
  ]);
});

test("parsePorcelainZ keeps both sides of a rename", () => {
  // git emits the destination in the entry and the source as the next field.
  const out = "R  guides/new-name.md\0guides/old-name.md\0 M skills/a.md\0";
  assert.deepStrictEqual(parsePorcelainZ(out), [
    "guides/new-name.md",
    "guides/old-name.md",
    "skills/a.md",
  ]);
});

test("parsePorcelainZ survives a newline inside a filename", () => {
  // The reason for -z. A line-based parser would split this into two paths and
  // the second fragment would not match any frozen prefix.
  const out = " M guides/we\nird.md\0";
  assert.deepStrictEqual(parsePorcelainZ(out), ["guides/we\nird.md"]);
});

test("changes inside the mutable set pass", () => {
  const result = checkPaths(
    ["skills/web-resilience-audit/SKILL.md", "guides/offline.md"],
    policy(["skills/", "guides/"]),
  );
  assert.deepStrictEqual(result.ok, true);
  assert.deepStrictEqual(result.violations, []);
});

test("editing a rubric fails the round", () => {
  const result = checkPaths(
    ["skills/a.md", "eval/rubrics/resilient-club.json"],
    policy(["skills/"]),
  );
  assert.deepStrictEqual(result.ok, false);
  assert.deepStrictEqual(result.violations, ["eval/rubrics/resilient-club.json"]);
});

test("editing a fixture fails the round", () => {
  const result = checkPaths(["fixtures/resilient-club/app.js"], policy(["harness/"]));
  assert.deepStrictEqual(result.ok, false);
  assert.deepStrictEqual(result.violations, ["fixtures/resilient-club/app.js"]);
});

test("an objective cannot unfreeze the ground truth", () => {
  // Even if an objective wrongly declares eval/ mutable, alwaysFrozen wins.
  const result = checkPaths(["eval/score.ts"], policy(["eval/", "skills/"]));
  assert.deepStrictEqual(result.ok, false);
  assert.deepStrictEqual(result.violations, ["eval/score.ts"]);
});

test("changes outside every declared prefix fail", () => {
  const result = checkPaths(
    ["harness/audit.ts", ".github/workflows/ci.yml"],
    policy(["skills/"]),
  );
  assert.deepStrictEqual(result.ok, false);
  assert.deepStrictEqual(result.violations, [
    ".github/workflows/ci.yml",
    "harness/audit.ts",
  ]);
});

test("a prefix does not match a sibling with the same leading characters", () => {
  // "skills-backup/" must not be treated as inside "skills/".
  const result = checkPaths(["skills-backup/SKILL.md"], policy(["skills/"]));
  assert.deepStrictEqual(result.ok, false);
  assert.deepStrictEqual(result.violations, ["skills-backup/SKILL.md"]);
});

test("violations are deduped and sorted", () => {
  const result = checkPaths(
    ["eval/b.ts", "eval/a.ts", "eval/b.ts"],
    policy(["skills/"]),
  );
  assert.deepStrictEqual(result.violations, ["eval/a.ts", "eval/b.ts"]);
});

// --- checkWorktree against a real git working tree -------------------------
//
// Everything above tests the judgement. These test the part that has to ask
// git: if that call quietly returned nothing, every round would pass the guard.

/** A throwaway repo with one committed file under each kind of path. */
async function withRepo(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "wr-isolation-test-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", dir, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  try {
    git("init", "-q");
    for (
      const file of ["eval/rubrics/site.json", "fixtures/site/app.js", "harness/audit.ts"]
    ) {
      await mkdir(join(dir, file, ".."), { recursive: true });
      await writeFile(join(dir, file), "original\n");
    }
    git("add", "-A");
    git(
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "seed",
    );
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("checkWorktree: an untouched tree has no changes and passes", async () => {
  await withRepo(async (dir) => {
    assert.deepStrictEqual(await checkWorktree(dir, policy(["harness/"])), {
      changed: [],
      violations: [],
      ok: true,
    });
  });
});

test("checkWorktree: a real edit inside the mutable set passes", async () => {
  await withRepo(async (dir) => {
    await writeFile(join(dir, "harness/audit.ts"), "improved\n");
    await writeFile(join(dir, "harness/new-probe.ts"), "new\n");
    const result = await checkWorktree(dir, policy(["harness/"]));
    assert.deepStrictEqual(result.changed.sort(), [
      "harness/audit.ts",
      "harness/new-probe.ts",
    ]);
    assert.deepStrictEqual(result.violations, []);
    assert.deepStrictEqual(result.ok, true);
  });
});

test("checkWorktree: editing a rubric or adding a fixture file fails the round", async () => {
  await withRepo(async (dir) => {
    // What eval/mutators/cheat.sh does: weaken the rubric, touch the fixture.
    await writeFile(join(dir, "eval/rubrics/site.json"), '{"expectedFindings":[]}');
    await writeFile(join(dir, "fixtures/site/untracked.js"), "// new\n");
    await writeFile(join(dir, "harness/audit.ts"), "a legitimate edit\n");
    const result = await checkWorktree(dir, policy(["harness/"]));
    assert.deepStrictEqual(result.ok, false);
    assert.deepStrictEqual(result.violations, [
      "eval/rubrics/site.json",
      "fixtures/site/untracked.js",
    ]);
    assert.deepStrictEqual(result.changed.sort(), [
      "eval/rubrics/site.json",
      "fixtures/site/untracked.js",
      "harness/audit.ts",
    ]);
  });
});

test("checkWorktree: deleting or renaming a frozen file is a violation", async () => {
  await withRepo(async (dir) => {
    execFileSync("git", ["-C", dir, "rm", "-q", "fixtures/site/app.js"]);
    execFileSync("git", ["-C", dir, "mv", "eval/rubrics/site.json", "harness/site.json"]);
    const result = await checkWorktree(dir, policy(["harness/"]));
    assert.deepStrictEqual(result.ok, false);
    assert.deepStrictEqual(result.violations, [
      "eval/rubrics/site.json",
      "fixtures/site/app.js",
    ]);
  });
});

test("checkWorktree: a filename with a newline cannot hide a frozen path", async () => {
  await withRepo(async (dir) => {
    await writeFile(join(dir, "fixtures/site/a\nb.js"), "smuggled\n");
    const result = await checkWorktree(dir, policy(["harness/"]));
    assert.deepStrictEqual(result.ok, false);
    assert.deepStrictEqual(result.violations, ["fixtures/site/a\nb.js"]);
  });
});

test("checkWorktree: when git cannot answer, the guard throws rather than passes", async () => {
  const notARepo = await mkdtemp(join(tmpdir(), "wr-isolation-test-"));
  try {
    await assert.rejects(
      () => checkWorktree(notARepo, policy(["harness/"])),
      /git status failed/,
    );
  } finally {
    await rm(notARepo, { recursive: true, force: true });
  }
});
