import { test } from "node:test";
import assert from "node:assert/strict";
import { REVIEWERS, reviewerLogins, reviewerOf } from "../src/reviewers.ts";
import type { Reviewer } from "../src/types.ts";

test("reviewerOf maps every login with and without [bot]", () => {
  for (const [id, r] of Object.entries(REVIEWERS)) {
    for (const login of r.logins) {
      assert.equal(reviewerOf(login), id, login);
      assert.equal(reviewerOf(`${login}[bot]`), id, login);
    }
  }
  assert.equal(reviewerOf("Copilot"), "copilot");
  assert.equal(reviewerOf("qodo-free-for-open-source-projects[bot]"), "qodo");
  assert.equal(reviewerOf("someone"), null);
});

test("reviewerLogins lists bare and [bot] forms", () => {
  assert.deepEqual(reviewerLogins(["greptile"]), [
    "greptile-apps",
    "greptile-apps[bot]",
    "greptile-apps-staging",
    "greptile-apps-staging[bot]",
  ]);
  assert.equal(reviewerLogins().length, 2 * Object.values(REVIEWERS).flatMap((r) => r.logins).length);
});

test("renderInstruction scopes the rule", () => {
  assert.equal(REVIEWERS.copilot.renderInstruction("src/**/*.ts", "Close handles."), '---\napplyTo: "src/**/*.ts"\n---\n\nClose handles.');
  for (const id of Object.keys(REVIEWERS) as Reviewer[]) {
    const out = REVIEWERS[id].renderInstruction("lib/*.py", "Close handles.");
    assert.ok(out.includes("lib/*.py") && out.includes("Close handles."), id);
  }
});
