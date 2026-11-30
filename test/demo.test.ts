import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { outDir } from "../src/db.ts";
import { DEMO_REPO, runDemo } from "../src/demo.ts";

test("demo writes a report and proposals with no keys", async () => {
  await runDemo();
  const dir = outDir(DEMO_REPO);
  const report = readFileSync(join(dir, "report.md"), "utf8");
  assert.match(report, /## Recurring patterns/);
  assert.match(report, /Stale response overwrites newer state/);
  assert.ok(existsSync(join(dir, "proposals.md")));
  assert.match(readFileSync(join(dir, "proposals.md"), "utf8"), /Made-up example data/);
});
