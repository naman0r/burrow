import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.ts";
import { BudgetExceeded, setJevBudget } from "../src/jev.ts";
import { runOutcomes } from "../src/outcomes.ts";

const opts = { jevCap: 1, codexCap: 1, top: 1 };

type F = {
  id: number; addressed?: string; resolved?: number; outdated?: number; state?: string; resolvedBy?: string; reviewer?: string;
  replies?: [string, string][]; prComments?: [string, string, string][];
};

function seed(fs: F[]) {
  const db = openDb(":memory:");
  for (const f of fs) {
    db.prepare("INSERT INTO prs (repo, number, author, state, head_oid) VALUES ('o/r', ?, 'alice', ?, 'head')").run(f.id, f.state ?? "MERGED");
    db.prepare("INSERT INTO threads VALUES (?, 'o/r', ?, 'a.ts', 10, 10, ?, ?, ?)").run(`t${f.id}`, f.id, f.resolved ?? 0, f.outdated ?? 0, f.resolvedBy ?? null);
    db.prepare("INSERT INTO comments (id, repo, pr, thread_id, author, body, original_commit_oid) VALUES (?, 'o/r', ?, ?, 'coderabbitai', 'x', 'base')").run(f.id, f.id, `t${f.id}`);
    db.prepare("INSERT INTO findings (comment_id, repo, pr, thread_id, reviewer, title, description, addressed_commit, path, line, created_at) VALUES (?, 'o/r', ?, ?, ?, 'Null check', 'Guard the value', ?, 'a.ts', 10, '2026-01-10T00:00:00Z')")
      .run(f.id, f.id, `t${f.id}`, f.reviewer ?? "coderabbit", f.addressed ?? null);
    (f.replies ?? []).forEach(([author, body], i) =>
      db.prepare("INSERT INTO comments (id, repo, pr, thread_id, author, body, reply_to) VALUES (?, 'o/r', ?, ?, ?, ?, ?)").run(f.id * 100 + i, f.id, `t${f.id}`, author, body, f.id));
    (f.prComments ?? []).forEach(([author, body, at], i) =>
      db.prepare("INSERT INTO pr_comments VALUES (?, 'o/r', ?, ?, ?, ?, 'comment')").run(`pc${f.id}-${i}`, f.id, author, body, at));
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
    { id: 10, outdated: 1, state: "OPEN" },
    { id: 11, outdated: 1, prComments: [["alice", "Keep these threads open, the setup owner will address them.", "2026-01-11T00:00:00Z"]] },
    { id: 12, prComments: [["alice", "Old note", "2026-01-09T00:00:00Z"], ["coderabbitai[bot]", "Summary", "2026-01-11T00:00:00Z"]] },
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
    const choice = state.replies[0]?.body === "Later" || state.pr_comments_after.length ? "deferred" : state.replies.length ? "disputed" : "fixed";
    return { outcome: { type: "choice" as const, choice, confidence: choice === "fixed" ? 0.5 : 0.9, probabilities: {} } };
  };
  db.prepare("UPDATE comments SET original_commit_oid = 'changed' WHERE id = 2").run();
  const git = { ensureClone: async () => "/g", changedNear: (_g: string, from: string) => from === "changed", diffNear: () => "@@ -8,3 +8,3 @@\n-old\n+new\n" };
  await runOutcomes("o/r", opts, { db, decide, git });
  assert.deepEqual(outcomes(db), {
    1: "fixed/rule:addressed",
    2: "fixed/rule:diff",
    3: "unknown/jev",
    4: "unknown/rule:open",
    5: "ignored/rule:silent",
    6: "unknown/jev",
    7: "disputed/jev",
    8: "ignored/rule:silent",
    9: "deferred/jev",
    10: "unknown/rule:open",
    11: "deferred/jev",
    12: "ignored/rule:silent",
  });
  assert.equal(states.length, 5);
  const s3 = states.find((s) => s.thread_outdated && !s.pr_comments_after.length);
  assert.match(s3.code_diff_near_comment, /\+new/);
  const s11 = states.find((s) => s.pr_comments_after.length);
  assert.deepEqual(s11.pr_comments_after, [{ by_pr_author: true, body: "Keep these threads open, the setup owner will address them." }]);
  assert.equal(s11.finding.path, "a.ts");
  const s7 = states.find((s) => s.replies[0]?.body === "Not worth it here.");
  assert.deepEqual(s7.replies, [{ by_pr_author: true, body: "Not worth it here." }]);
  assert.equal(s7.code_changed_near_comment, false);

  await runOutcomes("o/r", opts, { db, decide, git });
  assert.equal(states.length, 5, "already decided findings are skipped");

  db.prepare("UPDATE threads SET is_outdated = 0 WHERE id = 't3'").run();
  await runOutcomes("o/r", { ...opts, fresh: true }, { db, decide, git });
  assert.equal(states.length, 9, "fresh decides every finding again");
  assert.equal(outcomes(db)[3], "ignored/rule:silent");
});

const noGit = { ensureClone: async () => "/g", changedNear: () => false, diffNear: () => null };
const choice = (c: string) => ({ outcome: { type: "choice" as const, choice: c, confidence: 0.9, probabilities: {} } });

test("a thread its own reviewer resolved is fixed, unless the reviewer replied first", async () => {
  const db = seed([
    { id: 1, resolved: 1, resolvedBy: "coderabbitai" },
    { id: 2, resolved: 1, resolvedBy: "coderabbitai[bot]", replies: [["coderabbitai[bot]", "You're right, I'll withdraw this one."]] },
    { id: 3, resolved: 1, resolvedBy: "chatgpt-codex-connector" },
    { id: 4, resolved: 1, resolvedBy: "coderabbitai", state: "OPEN", replies: [["coderabbitai", "y".repeat(1200)]] },
  ]);
  const states: any[] = [];
  const decide = async (state: any, qs: any) => {
    states.push(state);
    assert.doesNotMatch(qs.outcome.instructions, /withdraw this one/);
    assert.match(qs.outcome.instructions, /withdraws its own finding in reviewer_replies counts as disputed/);
    return choice(state.reviewer_replies?.[0]?.includes("withdraw") ? "disputed" : "fixed");
  };
  await runOutcomes("o/r", opts, { db, decide, git: noGit });
  assert.deepEqual(outcomes(db), { 1: "fixed/rule:reviewer-resolved", 2: "disputed/jev", 3: "fixed/jev", 4: "fixed/jev" });
  assert.equal((db.prepare("SELECT confidence FROM outcomes WHERE comment_id = 1").get() as any).confidence, 0.85);
  const s2 = states.find((s) => s.reviewer_replies?.[0]?.includes("withdraw"));
  assert.deepEqual(s2.reviewer_replies, ["You're right, I'll withdraw this one."]);
  assert.deepEqual(s2.replies, []);
  assert.equal(states.find((s) => s.reviewer_replies?.[0]?.startsWith("y")).reviewer_replies[0].length, 1000);
  assert.equal(states.filter((s) => "reviewer_replies" in s).length, 2, "only self-resolved threads carry reviewer replies");
});

test("decides only the selected reviewers' findings", async () => {
  const db = seed([{ id: 1 }, { id: 2, reviewer: "codex" }]);
  await runOutcomes("o/r", { ...opts, reviewers: ["codex"] }, { db, decide: async () => choice("fixed"), git: noGit });
  assert.deepEqual(outcomes(db), { 2: "ignored/rule:silent" });
});

test("keeps the latest 5 human PR comments, each cut to 1,500 chars", async () => {
  const at = (d: number) => `2026-01-${String(d).padStart(2, "0")}T00:00:00Z`;
  const prComments: [string, string, string][] = Array.from({ length: 7 }, (_, i) => ["bob", `note ${i}`, at(11 + i)]);
  prComments.push(["dependabot[bot]", "bump", at(25)], ["bob", "x".repeat(2000), at(26)]);
  const db = seed([{ id: 1, prComments }]);
  let state: any;
  const decide = async (s: any) => {
    state = s;
    return { outcome: { type: "choice" as const, choice: "deferred", confidence: 0.9, probabilities: {} } };
  };
  await runOutcomes("o/r", opts, { db, decide, git: { ensureClone: async () => "/g", changedNear: () => false, diffNear: () => "@@ -8,3 +8,3 @@\n-old\n+new\n" } });
  assert.deepEqual(state.pr_comments_after.map((c: any) => c.body.slice(0, 6)), ["note 3", "note 4", "note 5", "note 6", "xxxxxx"]);
  assert.equal(state.pr_comments_after[4].body.length, 1500);
  assert.equal(state.pr_comments_after[0].by_pr_author, false);
});

test("saves finished outcomes before rethrowing BudgetExceeded", async () => {
  const db = seed([{ id: 1, addressed: "abc" }, { id: 2, replies: [["bob", "no"]] }]);
  const decide = async () => { throw new BudgetExceeded("cap"); };
  const git = { ensureClone: async () => "/g", changedNear: () => null, diffNear: () => "@@ -8,3 +8,3 @@\n-old\n+new\n" };
  await assert.rejects(runOutcomes("o/r", opts, { db, decide, git }), BudgetExceeded);
  assert.deepEqual(outcomes(db), { 1: "fixed/rule:addressed" });
});

test("keeps the Jev budget the CLI set instead of resetting it per step", async (t) => {
  const { fetch, env } = { fetch: globalThis.fetch, env: process.env.TYPESAFE_API_KEY };
  t.after(() => {
    globalThis.fetch = fetch;
    if (env === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = env;
    setJevBudget(3);
  });
  process.env.TYPESAFE_API_KEY = "made-up";
  globalThis.fetch = (async () => { throw new Error("network used"); }) as typeof globalThis.fetch;
  setJevBudget(0);
  const db = seed([{ id: 1, replies: [["bob", "no"]] }]);
  const git = { ensureClone: async () => "/g", changedNear: () => null, diffNear: () => "@@ -8,3 +8,3 @@\n-old\n+new\n" };
  await assert.rejects(runOutcomes("o/r", { jevCap: 5, codexCap: 1, top: 1 }, { db, git }), BudgetExceeded);
});
