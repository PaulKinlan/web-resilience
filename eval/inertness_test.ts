import assert from "node:assert/strict";
import { test } from "node:test";
import { causeOf, classifyInertness } from "./inertness.ts";

function scenario(id: string, over: Record<string, unknown> = {}): any {
  return {
    scenario: id,
    navSucceeded: true,
    crashDetected: false,
    finalUrl: "http://x/",
    networkFailures: [],
    consoleErrors: [],
    uncaughtExceptions: [],
    browserLogs: [],
    pageTextSample: "hello",
    ...over,
  };
}

test("a scenario identical to baseline on every fixture is inert everywhere", () => {
  const report = classifyInertness([
    {
      fixture: "a",
      scenarios: [scenario("baseline"), scenario("offline")],
    },
    {
      fixture: "b",
      scenarios: [scenario("baseline"), scenario("offline")],
    },
  ]);
  assert.deepStrictEqual(report.inertEverywhere, ["offline"]);
  assert.deepStrictEqual(report.inertSomewhere, []);
});

test("a scenario that differs on one fixture is only inert somewhere", () => {
  const report = classifyInertness([
    { fixture: "a", scenarios: [scenario("baseline"), scenario("offline")] },
    {
      fixture: "b",
      scenarios: [
        scenario("baseline"),
        scenario("offline", { navSucceeded: false }),
      ],
    },
  ]);
  assert.deepStrictEqual(report.inertEverywhere, []);
  assert.deepStrictEqual(report.inertSomewhere, ["offline"]);
});

test("unrun scenarios do not count as evidence either way", () => {
  const report = classifyInertness([
    {
      fixture: "a",
      scenarios: [
        scenario("baseline"),
        scenario("offline", { harnessError: "boom" }),
      ],
    },
  ]);
  // Nothing ran, so nothing is claimed. Counting an unrun scenario as inert
  // would blame the scenario for the harness giving up on it.
  assert.deepStrictEqual(report.inertEverywhere, []);
  assert.deepStrictEqual(report.inertSomewhere, []);
});

test("timing noise alone does not make a scenario look alive", () => {
  // perf/durationMs are excluded from the fingerprint on purpose: they differ
  // on every run, so if they counted, nothing would ever be reported inert.
  const report = classifyInertness([
    {
      fixture: "a",
      scenarios: [
        scenario("baseline", { durationMs: 100, perf: { lcp: 1 } }),
        scenario("cpu-6x", { durationMs: 9999, perf: { lcp: 42 } }),
      ],
    },
  ]);
  assert.deepStrictEqual(report.inertEverywhere, ["cpu-6x"]);
});

test("a fixture with no baseline is skipped rather than guessed at", () => {
  const report = classifyInertness([
    { fixture: "a", scenarios: [scenario("offline")] },
    { fixture: "b", scenarios: [scenario("baseline"), scenario("offline")] },
  ]);
  // Only fixture b contributed a verdict, and there offline was identical.
  assert.deepStrictEqual(report.inertEverywhere, ["offline"]);
});

// --- cause classification ---------------------------------------------------
//
// The point of these is that the five causes have five different owners. A
// misclassification does not just mislabel a row, it sends the work to the
// wrong place: a `fixture-gap` filed as a harness bug wastes a debugging
// session, and a harness bug filed as a fixture gap never gets fixed at all.

test("a refuted injection is a harness bug, not a fixture gap", () => {
  assert.deepStrictEqual(
    causeOf([scenario("x", { injection: { status: "refuted" } })]),
    "not-injected",
  );
});

test("an unsupported scenario outranks everything else", () => {
  // `unsupported` is a statement about CDP itself, so it holds regardless of
  // what any individual fixture did or did not exercise.
  assert.deepStrictEqual(
    causeOf([
      scenario("x", {
        injection: { status: "unsupported", requires: "an HTTPS server" },
      }),
    ]),
    "unsupported",
  );
});

test("a declared capability gap is a fixture problem", () => {
  assert.deepStrictEqual(
    causeOf([
      scenario("x", { injection: { status: "unverified", requires: "a WebSocket" } }),
    ]),
    "fixture-gap",
  );
});

// The most interesting verdict: we proved the failure was in force and the
// output still did not move. Either the site genuinely does not care, or we
// are not recording the thing that changed.
test("a confirmed injection with no visible effect is a capture problem", () => {
  assert.deepStrictEqual(
    causeOf([scenario("x", { injection: { status: "confirmed" } })]),
    "not-captured",
  );
});

test("no probe and no declared gap is untriaged, not excused", () => {
  assert.deepStrictEqual(
    causeOf([scenario("x", { injection: { status: "unverified" } })]),
    "unknown",
  );
  assert.deepStrictEqual(causeOf([scenario("x")]), "unknown");
});

// Across fixtures, one refutation is enough. A scenario that injected
// correctly on five fixtures and silently failed on the sixth still has a bug
// worth chasing, and averaging it away would hide exactly the intermittent
// case that is hardest to find by hand.
test("a single refutation across fixtures outweighs several confirmations", () => {
  assert.deepStrictEqual(
    causeOf([
      scenario("x", { injection: { status: "confirmed" } }),
      scenario("x", { injection: { status: "confirmed" } }),
      scenario("x", { injection: { status: "refuted" } }),
    ]),
    "not-injected",
  );
});

// A probe that errored says nothing either way, so it must not be allowed to
// mask a genuine capability gap declared alongside it.
test("an errored probe does not mask a declared gap", () => {
  assert.deepStrictEqual(
    causeOf([scenario("x", { injection: { status: "error", requires: "a WebSocket" } })]),
    "fixture-gap",
  );
});

test("causes are only computed for scenarios inert everywhere", () => {
  const report = classifyInertness([
    { fixture: "a", scenarios: [scenario("baseline"), scenario("offline")] },
    { fixture: "b", scenarios: [scenario("baseline"), scenario("offline")] },
  ]);
  assert.deepStrictEqual([...report.causes.keys()], ["offline"]);
});
