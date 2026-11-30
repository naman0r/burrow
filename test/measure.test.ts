import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.BURROW_HOME = mkdtempSync(join(tmpdir(), "burrow-measure-"));
const { openDb, outDir } = await import("../src/db.ts");
const { runMeasure } = await import("../src/measure.ts");

const REPO = "acme/widgets";
const opts = { jevCap: 1, codexCap: 1, top: 15 };
const day = (n: number) => new Date(Date.UTC(2025, 0, 1) + n * 86_400_000).toISOString();

function seed() {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO patterns VALUES (?, 'p1', 'Missing null check', 'Dereferences a value that can be null')").run(REPO);
  db.prepare("INSERT INTO patterns VALUES (?, 'p2', 'Leaky handle', 'Opens a file and never closes it')").run(REPO);
  const add = db.prepare("INSERT INTO findings (comment_id, repo, pr, reviewer, created_at) VALUES (?, ?, ?, 'coderabbit', ?)");
  const assign = db.prepare("INSERT INTO assignments VALUES (?, ?, 'p1', 0.9)");
  let id = 0;
  // 20 PRs before day 100, 20 after; p1 shows up 10 times before and 2 times after.
  for (let pr = 0; pr < 40; pr++) {
    const d = pr < 20 ? 43 + pr * 2.8 : 100 + (pr - 20) * 3;
    add.run(++id, REPO, pr, day(d));
    if ((pr < 20 && pr % 2 === 0) || pr === 20 || pr === 30) assign.run(id, REPO);
  }
  return db;
}

const history = [
  { oid: "a".repeat(40), date: day(100), file: "AGENTS.md", added: "Always check for null before use." },
  { oid: "b".repeat(40), date: day(120), file: "AGENTS.md", added: "Use two spaces." },
];

test("records matches and sentinels, writes the table, and does not re-ask", async () => {
  const db = seed();
  let calls = 0;
  const deps = {
    db,
    ensureClone: async () => "/nowhere.git",
    defaultBranch: () => "main",
    fileHistory: () => history,
    decide: async (state: any, questions: Record<string, unknown>) => {
      calls++;
      assert.equal(Object.keys(questions).length, 2);
      const hit = state.added_text.includes("null");
      return { p0: { type: "noul", noul: hit ? 0.9 : 0.1 }, p1: { type: "noul", noul: 0.2 } } as any;
    },
  };
  await runMeasure(REPO, opts, deps);
  assert.equal(calls, 2);
  const events = db.prepare("SELECT commit_oid, pattern_id FROM rule_events ORDER BY commit_oid, pattern_id").all();
  assert.deepEqual(events.map((e: any) => `${e.commit_oid[0]}:${e.pattern_id}`), ["a:", "a:p1", "b:"]);

  const md = readFileSync(join(outDir(REPO), "measure.md"), "utf8");
  assert.match(md, /\| Missing null check \| aaaaaaa \(2025-04-11\) \| 57 days each side \| 10 \/ 20 \/ 5\.0 \| 2 \/ 20 \/ 1\.0 \| -80% \|  \|/);
  assert.doesNotMatch(md, /Leaky handle/);
  assert.match(md, /correlation/);

  await runMeasure(REPO, opts, deps);
  assert.equal(calls, 2);
});

test("flags small samples", async () => {
  const db = seed();
  db.exec("DELETE FROM findings WHERE pr >= 25");
  await runMeasure(REPO, opts, {
    db,
    ensureClone: async () => "/nowhere.git",
    defaultBranch: () => "main",
    fileHistory: () => [history[0]],
    decide: async () => ({ p0: { type: "noul", noul: 0.95 }, p1: { type: "noul", noul: 0 } }) as any,
  });
  assert.match(readFileSync(join(outDir(REPO), "measure.md"), "utf8"), /small sample \|/);
});
