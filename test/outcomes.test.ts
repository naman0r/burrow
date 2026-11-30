import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.ts";
import { BudgetExceeded } from "../src/jev.ts";
import { runOutcomes } from "../src/outcomes.ts";

const opts = { jevCap: 1, codexCap: 1, top: 1 };

type F = { id: number; addressed?: string; resolved?: number; outdated?: number; state?: string; replies?: [string, string][] };

function seed(fs: F[]) {
  const db = openDb(":memory:");
  for (const f of fs) {
    db.prepare("INSERT INTO prs (repo, number, author, state, head_oid) VALUES ('o/r', ?, 'alice', ?, 'head')").run(f.id, f.state ?? "MERGED");
    db.prepare("INSERT INTO threads VALUES (?, 'o/r', ?, 'a.ts', 10, 10, ?, ?)").run(`t${f.id}`, f.id, f.resolved ?? 0, f.outdated ?? 0);
    db.prepare("INSERT INTO comments (id, repo, pr, thread_id, author, body, original_commit_oid) VALUES (?, 'o/r', ?, ?, 'coderabbitai', 'x', 'base')").run(f.id, f.id, `t${f.id}`);
    db.prepare("INSERT INTO findings (comment_id, repo, pr, thread_id, reviewer, title, description, addressed_commit, path, line) VALUES (?, 'o/r', ?, ?, 'coderabbit', 'Null check', 'Guard the value', ?, 'a.ts', 10)")
      .run(f.id, f.id, `t${f.id}`, f.addressed ?? null);
    (f.replies ?? []).forEach(([author, body], i) =>
      db.prepare("INSERT INTO comments (id, repo, pr, thread_id, author, body, reply_to) VALUES (?, 'o/r', ?, ?, ?, ?, ?)").run(f.id * 100 + i, f.id, `t${f.id}`, author, body, f.id));
  }
  return db;
}

const outcomes = (db: ReturnType<typeof openDb>) =>
  Object.fromEntries((db.prepare("SELECT comment_id, outcome, source FROM outcomes").all() as { comment_id: number; outcome: string; source: string }[]).map((r) => [r.comment_id, `${r.outcome}/${r.source}`]));

test("applies rules in order and asks Jev only when needed", async () => {
  const db = seed([
    { id: 1, addressed: "abc" },
    { id: 2 },
    { id: 3, outdated: 1 },
    { id: 4, state: "OPEN" },
    { id: 5 },
    { id: 6, resolved: 1 },
    { id: 7, replies: [["alice", "Not worth it here."]] },
    { id: 8, replies: [["coderabbitai[bot]", "Thanks"], ["github-actions", "ci"]] },
    { id: 9, replies: [["bob", "Later"]] },
  ]);
  const states: any[] = [];
  const decide = async (state: any, qs: any) => {
    states.push(state);
    assert.doesNotMatch(qs.outcome.instructions, /Not worth|Null check/);
    const choice = state.replies[0]?.body === "Later" ? "deferred" : state.replies.length ? "disputed" : "fixed";
    return { outcome: { type: "choice" as const, choice, confidence: choice === "fixed" ? 0.5 : 0.9, probabilities: {} } };
  };
  db.prepare("UPDATE comments SET original_commit_oid = 'changed' WHERE id = 2").run();
  const git = { ensureClone: async () => "/g", changedNear: (_g: string, from: string) => from === "changed" };
  await runOutcomes("o/r", opts, { db, decide, git });
  assert.deepEqual(outcomes(db), {
    1: "fixed/rule:addressed",
    2: "fixed/rule:diff",
    3: "superseded/rule:outdated",
    4: "unknown/rule:open",
    5: "ignored/rule:silent",
    6: "unknown/jev",
    7: "disputed/jev",
    8: "ignored/rule:silent",
    9: "deferred/jev",
  });
  assert.equal(states.length, 3);
  const s7 = states.find((s) => s.replies[0]?.body === "Not worth it here.");
  assert.deepEqual(s7.replies, [{ by_pr_author: true, body: "Not worth it here." }]);
  assert.equal(s7.code_changed_near_comment, false);

  await runOutcomes("o/r", opts, { db, decide, git });
  assert.equal(states.length, 3, "already decided findings are skipped");
});

test("saves finished outcomes before rethrowing BudgetExceeded", async () => {
  const db = seed([{ id: 1, addressed: "abc" }, { id: 2, replies: [["bob", "no"]] }]);
  const decide = async () => { throw new BudgetExceeded("cap"); };
  const git = { ensureClone: async () => "/g", changedNear: () => null };
  await assert.rejects(runOutcomes("o/r", opts, { db, decide, git }), BudgetExceeded);
  assert.deepEqual(outcomes(db), { 1: "fixed/rule:addressed" });
});
