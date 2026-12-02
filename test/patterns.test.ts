import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/db.ts";
import { BudgetExceeded, type Answer, type Question } from "../src/jev.ts";
import { runPatterns, scorePatterns } from "../src/patterns.ts";
import { setCodexBudget } from "../src/codex.ts";

const opts = { jevCap: 1, codexCap: 10, top: 5 };

function seed(db: DatabaseSync, n: number) {
  const ins = db.prepare("INSERT INTO findings (comment_id, repo, pr, reviewer, severity, category, title, description, fix_instruction, path, created_at) VALUES (?, 'o/r', ?, ?, ?, 'cat', ?, ?, ?, ?, ?)");
  for (let i = 1; i <= n; i++)
    ins.run(i, i % 3, "coderabbit", i % 2 ? "Major" : "Minor", `title ${i}`, "desc", "fix it", `src/mod${i % 2}/f.ts`, `2026-01-${String((i % 28) + 1).padStart(2, "0")}T00:00:00Z`);
  ins.run(n + 1, 9, "codex", "Major", "other reviewer", "d", null, "x.ts", "2026-01-01");
}

const proposed = { patterns: [
  { name: "stale async write", definition: "async result applied after newer state", example_ids: [1] },
  { name: "unchecked null", definition: "value used before null check", example_ids: [2] },
] };

const choose = (choice: string, p: number): Record<string, Answer> =>
  ({ pattern: { type: "choice", choice, confidence: p, probabilities: { [choice]: p } } });

test("builds patterns once and assigns findings", async () => {
  const db = openDb(":memory:");
  seed(db, 4);
  const prompts: string[] = [];
  const codexJson = async <T>(prompt: string) => { prompts.push(prompt); return proposed as T; };
  const seen: Record<string, Question>[] = [];
  const decide = async (state: any, q: Record<string, Question>) => {
    seen.push(q);
    const i = Number(state.title.split(" ")[1]);
    return [choose("P01", 0.9), choose("P02", 0.7), choose("none", 0.8), choose("P01", 0.4)][i - 1];
  };
  const only = { ...opts, reviewers: ["coderabbit" as const] };
  await runPatterns("o/r", only, { db, codexJson, decide });

  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /untrusted data/);
  assert.match(prompts[0], /^1 \| coderabbit \| Major \| cat \| title 1 \| fix it$/m);
  assert.doesNotMatch(prompts[0], /other reviewer/);
  assert.deepEqual(db.prepare("SELECT id FROM patterns ORDER BY id").all().map((r: any) => r.id), ["P01", "P02"]);
  const crit = (seen[0].pattern as { criteria: Record<string, string> }).criteria;
  assert.deepEqual(Object.keys(crit), ["P01", "P02", "none"]);
  assert.equal(crit.P01, "stale async write: async result applied after newer state");
  assert.deepEqual(db.prepare("SELECT comment_id, pattern_id FROM assignments ORDER BY comment_id").all().map((r: any) => [r.comment_id, r.pattern_id]),
    [[1, "P01"], [2, "P02"], [3, null], [4, null]]);

  // A second run reuses the patterns and skips assigned findings.
  await runPatterns("o/r", only, { db, codexJson, decide });
  assert.equal(prompts.length, 1);
  assert.equal(seen.length, 4);
});

test("uses every reviewer by default, with the description when there is no fix instruction", async () => {
  const db = openDb(":memory:");
  seed(db, 1);
  const prompts: string[] = [];
  await runPatterns("o/r", opts, { db, codexJson: async <T>(p: string) => (prompts.push(p), proposed as T), decide: async () => choose("P01", 0.9) });
  assert.match(prompts[0], /^2 \| codex \| Major \| cat \| other reviewer \| d$/m);
});

test("chunks large inputs and merges", async () => {
  const db = openDb(":memory:");
  seed(db, 1300);
  const prompts: string[] = [];
  const codexJson = async <T>(prompt: string) => { prompts.push(prompt); return proposed as T; };
  await runPatterns("o/r", opts, { db, codexJson, decide: async () => choose("P01", 0.9) });
  assert.equal(prompts.length, 4);
  assert.match(prompts[3], /Merge them/);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM assignments").get() as any).n, 1301);
});

test("saves progress then rethrows BudgetExceeded", async () => {
  const db = openDb(":memory:");
  seed(db, 30);
  let calls = 0;
  const decide = async () => {
    if (++calls > 10) throw new BudgetExceeded("cap");
    return choose("P01", 0.9);
  };
  await assert.rejects(runPatterns("o/r", opts, { db, codexJson: async <T>() => proposed as T, decide }), BudgetExceeded);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM assignments").get() as any).n, 10);
});

test("scorePatterns computes stats and rank", () => {
  const db = openDb(":memory:");
  seed(db, 4);
  db.exec(`INSERT INTO patterns VALUES ('o/r', 'P01', 'a', 'da'), ('o/r', 'P02', 'b', 'db'), ('o/r', 'P03', 'c', 'dc');
    INSERT INTO assignments VALUES (1, 'o/r', 'P01', 0.9), (2, 'o/r', 'P01', 0.9), (3, 'o/r', 'P02', 0.9), (4, 'o/r', NULL, 0.3);
    INSERT INTO outcomes VALUES (1, 'o/r', 'fixed', 'x', 1, ''), (2, 'o/r', 'deferred', 'x', 1, '');`);
  const [p1, p2, ...rest] = scorePatterns(db, "o/r");
  assert.equal(rest.length, 0);
  assert.deepEqual(
    { id: p1.id, findings: p1.findings, prs: p1.prs, majorShare: p1.majorShare, fixRate: p1.fixRate, rank: p1.rank, first: p1.firstSeen, last: p1.lastSeen, dirs: p1.topDirs },
    { id: "P01", findings: 2, prs: 2, majorShare: 0.5, fixRate: 1, rank: 3, first: "2026-01-02T00:00:00Z", last: "2026-01-03T00:00:00Z", dirs: ["src/mod1", "src/mod0"] },
  );
  assert.equal(p2.id, "P02");
  assert.equal(p2.fixRate, null);
  assert.equal(p2.rank, 2);
});

test("keeps the Codex call cap the CLI set instead of resetting it per step", async (t) => {
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
    setCodexBudget(40);
  });
  // Without codex on PATH a reset cap fails with a spawn error instead of BudgetExceeded.
  process.env.PATH = "";
  setCodexBudget(0);
  const db = openDb(":memory:");
  seed(db, 2);
  await assert.rejects(runPatterns("o/r", { ...opts, codexCap: 10 }, { db, decide: async () => choose("P01", 0.9) }), BudgetExceeded);
});
