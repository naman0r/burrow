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
  const addPr = db.prepare("INSERT INTO prs (repo, number, created_at) VALUES (?, ?, ?)");
  const addComment = db.prepare("INSERT INTO comments (id, repo, pr, author, body) VALUES (?, ?, ?, 'coderabbitai', 'made-up finding')");
  const assign = db.prepare("INSERT INTO assignments VALUES (?, ?, 'p1', 0.9)");
  let id = 0;
  // 20 PRs before day 100, 20 after; p1 shows up 10 times before and 2 times after.
  for (let pr = 0; pr < 40; pr++) {
    const d = pr < 20 ? 43 + pr * 2.8 : 100 + (pr - 20) * 3;
    add.run(++id, REPO, pr, day(d));
    addPr.run(REPO, pr, day(d));
    addComment.run(id, REPO, pr);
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
    decide: async (state: any, questions: Record<string, any>) => {
      calls++;
      assert.equal(Object.keys(questions).length, 2);
      assert.deepEqual(state.patterns.p0, { name: "Missing null check", definition: "Dereferences a value that can be null" });
      for (const q of Object.values(questions)) assert.doesNotMatch(q.instructions, /null|Leaky|handle/);
      assert.match(questions.p1.instructions, /state\.patterns\.p1/);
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

const deps = (db: ReturnType<typeof seed>, h: typeof history) => ({
  db,
  ensureClone: async () => "/nowhere.git",
  defaultBranch: () => "main",
  fileHistory: () => h,
  decide: async () => ({ p0: { type: "noul", noul: 0.95 }, p1: { type: "noul", noul: 0 } }) as any,
});

test("counts every PR a review bot commented on, by PR creation date", async () => {
  const db = seed();
  const pr = db.prepare("INSERT INTO prs (repo, number, created_at) VALUES (?, ?, ?)");
  const note = db.prepare("INSERT INTO pr_comments VALUES (?, ?, ?, ?, 'made-up summary', ?, 'review')");
  // 20 reviewed PRs with no findings inside the before window.
  for (let n = 100; n < 120; n++) {
    pr.run(REPO, n, day(n - 50));
    note.run(`R${n}`, REPO, n, "coderabbitai[bot]", day(n - 49));
  }
  pr.run(REPO, 200, day(60));
  note.run("R200", REPO, 200, "dev", day(60));
  pr.run(REPO, 201, day(10));
  note.run("R201", REPO, 201, "coderabbitai", day(10));
  await runMeasure(REPO, opts, deps(db, [history[0]]));
  assert.match(readFileSync(join(outDir(REPO), "measure.md"), "utf8"), /\| 10 \/ 40 \/ 2\.5 \| 2 \/ 20 \/ 1\.0 \| -60% \|/);
});

test("stores commit dates in UTC and takes the earliest instant, not the earliest string", async () => {
  const db = seed();
  await runMeasure(REPO, opts, deps(db, [
    { oid: "c".repeat(40), date: "2025-04-11T23:00:00-05:00", file: "AGENTS.md", added: "Check for null." },
    { oid: "d".repeat(40), date: "2025-04-12T01:00:00+00:00", file: "AGENTS.md", added: "Null again." },
  ]));
  const stored = db.prepare("SELECT commit_oid, committed_at FROM rule_events WHERE pattern_id = 'p1' ORDER BY commit_oid").all() as any[];
  assert.deepEqual(stored.map((r) => r.committed_at), ["2025-04-12T04:00:00.000Z", "2025-04-12T01:00:00.000Z"]);
  assert.match(readFileSync(join(outDir(REPO), "measure.md"), "utf8"), /\| Missing null check \| ddddddd \(2025-04-12\) \|/);
});

test("dates a pattern by its first rule inside the pattern's findings, flagging rules outside them", async () => {
  const early = { oid: "e".repeat(40), date: day(10), file: ".coderabbit.yaml", added: "Check for null." };
  const db = seed();
  let specs: string[] = [];
  await runMeasure(REPO, opts, { ...deps(db, [early, history[0]]), fileHistory: (_g: string, _r: string, p: string[]) => ((specs = p), [early, history[0]]) });
  let md = readFileSync(join(outDir(REPO), "measure.md"), "utf8");
  assert.match(md, /\| Missing null check \| aaaaaaa \(2025-04-11\) \| 57 days each side \|.*\|  \|$/m);
  for (const f of [".coderabbit.yaml", ".github/instructions/*.instructions.md", "REVIEW.md", "*AGENTS.md"]) assert.ok(specs.includes(f), f);
  assert.ok(!specs.some((f) => f.includes("<")));
  assert.equal(new Set(specs).size, specs.length);

  await runMeasure(REPO, opts, deps(seed(), [early]));
  md = readFileSync(join(outDir(REPO), "measure.md"), "utf8");
  assert.match(md, /\| Missing null check \| eeeeeee \(2025-01-11\) \| no findings on both sides \|.*\| small sample, rule before or after all findings \|/);
});
