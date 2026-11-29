import assert from "node:assert/strict";
import { test } from "node:test";
import { type Rubric, scoreAudit } from "./score.ts";
import type { AuditReport, ScenarioReport } from "../harness/types.ts";

function scenario(partial: Partial<ScenarioReport>): ScenarioReport {
  return {
    scenario: "baseline",
    url: "http://example.test/",
    startedAt: new Date().toISOString(),
    durationMs: 1,
    navSucceeded: true,
    finalUrl: null,
    crashDetected: false,
    networkFailures: [],
    consoleErrors: [],
    uncaughtExceptions: [],
    browserLogs: [],
    perf: {},
    fonts: [],
    pageTextSample: null,
    screenshotPath: null,
    extra: {},
    ...partial,
  } as ScenarioReport;
}

function report(scenarios: ScenarioReport[]): AuditReport {
  return {
    url: "http://example.test/",
    engine: { chrome: "test", cdpDomains: 0, runner: "test" },
    generatedAt: new Date().toISOString(),
    scenarios,
  };
}

const rubric: Rubric = {
  fixture: "test",
  version: 1,
  expectedFindings: [{
    id: "offline-blank",
    scenario: "offline",
    class: "offline-fallback",
    severity: "critical",
    signal: "err_internet_disconnected",
    expected: true,
  }],
};

test("an incomplete matrix is counted, not hidden", () => {
  // The real failure this guards: 24 of 46 scenarios never ran, yet every
  // rubric finding lived in the 22 that did, so the audit scored a clean pass.
  const score = scoreAudit(
    report([
      scenario({
        scenario: "offline",
        pageTextSample: "ERR_INTERNET_DISCONNECTED",
      }),
      scenario({ scenario: "block-js", harnessError: "browser gone" }),
      scenario({ scenario: "block-css", harnessError: "browser gone" }),
    ]),
    rubric,
  );
  assert.deepStrictEqual(score.matched, 1);
  assert.deepStrictEqual(score.recall, 1); // the rubric looks perfectly satisfied...
  assert.deepStrictEqual(score.scenariosUnrun, 2); // ...but two thirds of the run is missing
  assert.deepStrictEqual(score.scenariosRun, 1);
});

test("a complete matrix reports zero unrun", () => {
  const score = scoreAudit(
    report([
      scenario({ scenario: "offline", pageTextSample: "ERR_INTERNET_DISCONNECTED" }),
    ]),
    rubric,
  );
  assert.deepStrictEqual(score.scenariosUnrun, 0);
  assert.deepStrictEqual(score.scenariosRun, 1);
});

test("browser logs are matchable, so CSP findings are scoreable", () => {
  // CSP violations arrive only via Log.entryAdded. Before browserLogs was
  // captured and included in the matchable text, this scored zero.
  const cspRubric: Rubric = {
    fixture: "csp",
    version: 1,
    expectedFindings: [{
      id: "csp-inline-script",
      scenario: "baseline",
      class: "csp-policy",
      severity: "major",
      signal: "executing inline script violates",
      expected: true,
    }],
  };
  const score = scoreAudit(
    report([
      scenario({
        browserLogs: [{
          level: "info",
          source: "security",
          text:
            "Executing inline script violates the following Content Security Policy directive",
        }],
      }),
    ]),
    cspRubric,
  );
  assert.deepStrictEqual(score.matched, 1);
});

test("a finding that only restates the baseline is marked hollow", () => {
  // The real case: reference/ref-offline-shell asserted the site's own title
  // appears under `offline`. It does — it also appears with nothing injected,
  // and the offline scenario's report was byte-identical to baseline. The
  // entry scored a point while proving nothing.
  const hollowRubric: Rubric = {
    fixture: "test",
    version: 1,
    expectedFindings: [{
      id: "shell-renders",
      scenario: "offline",
      class: "offline-fallback",
      severity: "critical",
      signal: "resilient club",
      expected: true,
    }],
  };
  const identical = { pageTextSample: "Resilient Club — ready" };
  const score = scoreAudit(
    report([
      scenario({ scenario: "baseline", ...identical }),
      scenario({ scenario: "offline", ...identical }),
    ]),
    hollowRubric,
  );
  assert.deepStrictEqual(score.matched, 1); // still scores...
  assert.deepStrictEqual(score.strength.hollow, 1); // ...on no evidence at all
  assert.deepStrictEqual(score.hollowFindings, ["shell-renders"]);
});

test("surviving a failure that demonstrably happened is not hollow", () => {
  // Same assertion, but the scenario left a mark. The site really did keep
  // rendering through a real failure, which is a weaker claim than `strong`
  // but an honest one — and must not be lumped in with the hollow entries.
  const hollowRubric: Rubric = {
    fixture: "test",
    version: 1,
    expectedFindings: [{
      id: "shell-renders",
      scenario: "offline",
      class: "offline-fallback",
      severity: "critical",
      signal: "resilient club",
      expected: true,
    }],
  };
  const score = scoreAudit(
    report([
      scenario({ scenario: "baseline", pageTextSample: "Resilient Club — ready" }),
      scenario({
        scenario: "offline",
        pageTextSample: "Resilient Club — ready",
        networkFailures: [{
          url: "http://example.test/logo.png",
          resourceType: "Image",
          errorText: "net::ERR_INTERNET_DISCONNECTED",
          canceled: false,
          blockedReason: null,
        }],
      }),
    ]),
    hollowRubric,
  );
  assert.deepStrictEqual(score.strength.hollow, 0);
  assert.deepStrictEqual(score.strength.survives, 1);
});

test("a signal absent at baseline and present under failure is strong", () => {
  const score = scoreAudit(
    report([
      scenario({ scenario: "baseline", pageTextSample: "all good" }),
      scenario({ scenario: "offline", pageTextSample: "ERR_INTERNET_DISCONNECTED" }),
    ]),
    rubric,
  );
  assert.deepStrictEqual(score.strength.strong, 1);
  assert.deepStrictEqual(score.strength.hollow, 0);
});

// The harness must not be able to vouch for the site.
//
// `extra.injectionErrors` is the harness reporting its own CDP failures. It
// used to be folded into the baseline comparison, so a scenario whose command
// errored differed from baseline *because* it had errored, and the finding
// resting on it was promoted from hollow to survives. That is backwards: the
// worse the harness performs, the stronger the evidence looked.
//
// Found for real. `sw-stop` had been failing with "ServiceWorker domain not
// enabled" since it was written, and that error string was the only thing
// separating it from baseline on the sw-dependency fixture.
const sameTextRubric: Rubric = {
  fixture: "test",
  version: 1,
  expectedFindings: [{
    id: "shell-renders",
    scenario: "offline",
    class: "offline-fallback",
    severity: "critical",
    signal: "all good",
    expected: true,
  }],
};

test("a harness injection error is not evidence that the site did something", () => {
  const score = scoreAudit(
    report([
      scenario({ scenario: "baseline", pageTextSample: "all good" }),
      scenario({
        scenario: "offline",
        pageTextSample: "all good",
        extra: { injectionErrors: ["Foo.bar: Error: domain not enabled"] },
      }),
    ]),
    sameTextRubric,
  );
  assert.deepStrictEqual(score.strength.hollow, 1);
  assert.deepStrictEqual(score.strength.survives, 0);
});

// The complement: everything in `extra` that is not harness bookkeeping still
// counts. Permission state is something the browser told us about the page.
test("non-diagnostic extra fields still distinguish a scenario from baseline", () => {
  const score = scoreAudit(
    report([
      scenario({
        scenario: "baseline",
        pageTextSample: "all good",
        extra: { permissions: { camera: "prompt" } },
      }),
      scenario({
        scenario: "offline",
        pageTextSample: "all good",
        extra: { permissions: { camera: "denied" } },
      }),
    ]),
    sameTextRubric,
  );
  assert.deepStrictEqual(score.strength.survives, 1);
  assert.deepStrictEqual(score.strength.hollow, 0);
});
