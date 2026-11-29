import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPaths, parsePorcelainZ, policy } from "./isolation.ts";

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
