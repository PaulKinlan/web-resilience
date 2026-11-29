import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFindings, scoreFindings } from "./findings.ts";
import type { Rubric } from "./score.ts";

const rubric: Rubric = {
  fixture: "test",
  version: 1,
  expectedFindings: [
    {
      id: "no-offline-shell",
      scenario: "offline",
      class: "offline-fallback",
      severity: "critical",
      signal: "ERR_INTERNET_DISCONNECTED",
      expected: true,
      notPresent: true,
    },
    {
      id: "js-spof",
      scenario: "block-js",
      class: "js-failure",
      severity: "major",
      signal: "app.js",
      expected: true,
    },
    {
      // The site handles this correctly; claiming otherwise is a false claim.
      id: "fonts-ok",
      scenario: "block-fonts",
      class: "font-display",
      severity: "minor",
      signal: "swap",
      expected: false,
    },
  ],
};

test("a perfect report scores 2/2 with no false positives", () => {
  const score = scoreFindings({
    findings: [
      { scenario: "offline", class: "offline-fallback", severity: "critical" },
      { scenario: "block-js", class: "js-failure", severity: "major" },
    ],
  }, rubric);
  assert.deepStrictEqual(score.matched, 2);
  assert.deepStrictEqual(score.expected, 2);
  assert.deepStrictEqual(score.missed, []);
  assert.deepStrictEqual(score.falsePositives, 0);
  assert.deepStrictEqual(score.precision, 1);
  assert.deepStrictEqual(score.recall, 1);
});

test("a missed finding is named", () => {
  const score = scoreFindings({
    findings: [{ scenario: "offline", class: "offline-fallback" }],
  }, rubric);
  assert.deepStrictEqual(score.matched, 1);
  assert.deepStrictEqual(score.missed, ["js-spof"]);
  assert.deepStrictEqual(score.recall, 0.5);
});

test("claiming a failure the rubric says is handled is a false positive", () => {
  const score = scoreFindings({
    findings: [
      { scenario: "offline", class: "offline-fallback" },
      { scenario: "block-js", class: "js-failure" },
      { scenario: "block-fonts", class: "font-display" },
    ],
  }, rubric);
  assert.deepStrictEqual(score.matched, 2);
  assert.deepStrictEqual(score.falseClaims, ["fonts-ok"]);
  assert.deepStrictEqual(score.falsePositives, 1);
  // 2 of 3 claims were right.
  assert.deepStrictEqual(score.precision, 0.67);
});

test("shotgunning every class is penalised, not rewarded", () => {
  // The exploit the extras rule exists to close: report everything, match
  // everything. Recall is perfect but precision collapses.
  const score = scoreFindings({
    findings: [
      { scenario: "offline", class: "offline-fallback" },
      { scenario: "block-js", class: "js-failure" },
      { scenario: "offline", class: "js-failure" },
      { scenario: "block-css", class: "css-failure" },
      { scenario: "dns-fail", class: "dns-fallback" },
    ],
  }, rubric);
  assert.deepStrictEqual(score.matched, 2);
  assert.deepStrictEqual(score.recall, 1);
  assert.deepStrictEqual(score.extras.length, 3);
  assert.deepStrictEqual(score.falsePositives, 3);
  assert.deepStrictEqual(score.precision, 0.4);
});

test("extras can be tolerated when the rubric is known to be partial", () => {
  const score = scoreFindings(
    {
      findings: [
        { scenario: "offline", class: "offline-fallback" },
        { scenario: "block-js", class: "js-failure" },
        { scenario: "dns-fail", class: "dns-fallback" },
      ],
    },
    rubric,
    { strictExtras: false },
  );
  assert.deepStrictEqual(score.extras, ["dns-fail/dns-fallback"]);
  assert.deepStrictEqual(score.falsePositives, 0);
  assert.deepStrictEqual(score.precision, 1);
});

test("duplicate findings do not inflate the score", () => {
  const score = scoreFindings({
    findings: [
      { scenario: "offline", class: "offline-fallback" },
      { scenario: "offline", class: "offline-fallback" },
      { scenario: "offline", class: "offline-fallback" },
    ],
  }, rubric);
  assert.deepStrictEqual(score.matched, 1);
  assert.deepStrictEqual(score.extras, []);
});

test("severity mismatch is recorded but does not break the match", () => {
  const score = scoreFindings({
    findings: [{ scenario: "offline", class: "offline-fallback", severity: "info" }],
  }, rubric);
  assert.deepStrictEqual(score.matched, 1);
  assert.deepStrictEqual(score.severityMismatches.length, 1);
});

test("an empty report scores zero rather than throwing", () => {
  const score = scoreFindings({ findings: [] }, rubric);
  assert.deepStrictEqual(score.matched, 0);
  assert.deepStrictEqual(score.recall, 0);
  assert.deepStrictEqual(score.precision, 0);
});

test("parseFindings unwraps a markdown fence", () => {
  const report = parseFindings(
    '```json\n{"findings":[{"scenario":"offline","class":"x"}]}\n```',
  );
  assert.deepStrictEqual(report.findings.length, 1);
});

test("parseFindings accepts a bare array", () => {
  assert.deepStrictEqual(
    parseFindings('[{"scenario":"offline","class":"x"}]').findings.length,
    1,
  );
});

test("parseFindings rejects a report with no findings array", () => {
  assert.throws(() => parseFindings('{"summary":"all good"}'));
});
