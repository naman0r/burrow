import type { DatabaseSync } from "node:sqlite";
import { openDb } from "./db.ts";
import { BudgetExceeded, decide, jevSpent } from "./jev.ts";
import type { Opts, Outcome } from "./types.ts";

const BOTS = new Set(["coderabbitai", "chatgpt-codex-connector", "copilot-pull-request-reviewer", "Copilot", "github-actions"]);
export const isBot = (login: string) => login.endsWith("[bot]") || BOTS.has(login);

type Git = {
  ensureClone(repo: string): Promise<string>;
  changedNear(gitDir: string, fromOid: string, toOid: string, path: string, line: number, radius?: number): boolean | null;
  diffNear(gitDir: string, fromOid: string, toOid: string, path: string, line: number): string | null;
};
type Deps = { db?: DatabaseSync; decide?: typeof decide; git?: Git };

type Row = {
  comment_id: number; pr: number; created_at: string; title: string; description: string; fix_instruction: string | null;
  addressed_commit: string | null; path: string | null; line: number | null;
  original_commit_oid: string | null; is_resolved: number | null; is_outdated: number | null;
  original_line: number | null; pr_author: string | null; pr_state: string | null; head_oid: string | null;
};
type Decision = { outcome: Outcome; source: string; confidence: number };

const CRITERIA = {
  fixed: "the code was changed to address it",
  disputed: "the author argued it is wrong or not worth changing, and did not change it",
  deferred: "acknowledged but postponed to later work or a follow-up issue",
  ignored: "neither the replies nor the code changes address the finding",
};

export async function runOutcomes(repo: string, opts: Opts & { fresh?: boolean }, deps: Deps = {}): Promise<void> {
  const db = deps.db ?? openDb();
  const ask = deps.decide ?? decide;
  if (opts.fresh) db.prepare("DELETE FROM outcomes WHERE repo = ?").run(repo);

  const rows = db.prepare(`
    SELECT f.comment_id, f.pr, f.created_at, f.title, f.description, f.fix_instruction, f.addressed_commit, f.path, f.line,
           c.original_commit_oid, t.is_resolved, t.is_outdated, t.original_line,
           p.author AS pr_author, p.state AS pr_state, p.head_oid
    FROM findings f
    LEFT JOIN outcomes o ON o.comment_id = f.comment_id
    LEFT JOIN comments c ON c.id = f.comment_id
    LEFT JOIN threads t ON t.id = f.thread_id
    LEFT JOIN prs p ON p.repo = f.repo AND p.number = f.pr
    WHERE f.repo = ? AND f.reviewer = 'coderabbit' AND o.comment_id IS NULL`).all(repo) as Row[];

  const git = rows.length ? (deps.git ?? ((await import("./git.ts")) as Git)) : null;
  const gitDir = git ? await git.ensureClone(repo) : "";
  const repliesOf = db.prepare("SELECT id, author, body FROM comments WHERE reply_to = ? ORDER BY created_at, id");
  const prCommentsOf = db.prepare(
    "SELECT id, author, body FROM pr_comments WHERE repo = ? AND pr = ? AND created_at >= ? ORDER BY created_at DESC, id DESC",
  );
  const save = db.prepare("INSERT INTO outcomes VALUES (?, ?, ?, ?, ?, ?)");

  const one = async (f: Row) => {
    // The thread's original_line is the line in original_commit_oid; f.line may be the current one.
    const line = f.original_line ?? f.line;
    const changed = f.original_commit_oid && f.head_oid && f.path && line != null
      ? git!.changedNear(gitDir, f.original_commit_oid, f.head_oid, f.path, line)
      : null;
    const resolved = !!f.is_resolved;
    const outdated = !!f.is_outdated;
    const replies = (repliesOf.all(f.comment_id) as { id: number; author: string; body: string }[]).filter((r) => !isBot(r.author));
    const prAfter = (prCommentsOf.all(repo, f.pr, f.created_at) as { id: string; author: string | null; body: string }[])
      .filter((c) => !isBot(c.author ?? "")).slice(0, 5).reverse();
    const evidence: Record<string, unknown> = {
      addressed_commit: f.addressed_commit, from_commit: f.original_commit_oid, to_commit: f.head_oid,
      code_changed: changed, thread_resolved: resolved, thread_outdated: outdated, pr_state: f.pr_state,
      replies: replies.map((r) => r.id), pr_comments_after: prAfter.map((c) => c.id),
    };

    let d: Decision | null = null;
    if (f.addressed_commit) d = { outcome: "fixed", source: "rule:addressed", confidence: 0.95 };
    else if (!replies.length) {
      if (changed === true) d = { outcome: "fixed", source: "rule:diff", confidence: 0.8 };
      // A PR-level comment, such as a deferral covering several threads, leaves the call to Jev.
      else if (!prAfter.length) {
        if (f.pr_state === "OPEN") d = { outcome: "unknown", source: "rule:open", confidence: 0 };
        // An outdated thread only says the lines moved, so Jev reads the nearby diff to tell a fix from an unrelated edit.
        else if (!resolved && !outdated) d = { outcome: "ignored", source: "rule:silent", confidence: 0.9 };
      }
    }
    if (!d) {
      // Only for silent threads: with replies to read, the diff made Jev less decisive on the labeled set.
      const diff = !replies.length && !prAfter.length && f.original_commit_oid && f.head_oid && f.path && line != null
        ? git!.diffNear(gitDir, f.original_commit_oid, f.head_oid, f.path, line)
        : null;
      const state = {
        finding: { path: f.path, title: f.title, description: f.description.slice(0, 1000), fix_instruction: f.fix_instruction },
        replies: replies.map((r) => ({ by_pr_author: r.author === f.pr_author, body: r.body.slice(0, 1500) })),
        pr_comments_after: prAfter.map((c) => ({ by_pr_author: c.author === f.pr_author, body: c.body.slice(0, 1500) })),
        code_changed_near_comment: changed,
        commented_line: line,
        code_diff_near_comment: diff,
        thread_resolved: resolved,
        thread_outdated: outdated,
        pr_state: f.pr_state,
      };
      const { outcome } = await ask(state, {
        outcome: {
          type: "choice",
          instructions: "A code reviewer left the finding in the state on a pull request. Using the replies and the code and thread facts in the state, decide what happened to the finding. code_diff_near_comment shows how the lines around commented_line changed between the reviewed commit and the pull request head; count it as a fix only if the change addresses this finding. PR-level comments may be about other findings or other topics, so count one only if it clearly refers to this finding (its file, its title, or \"these threads\").",
          criteria: CRITERIA,
        },
      });
      if (outcome.type !== "choice") throw new Error(`Jev answered with a ${outcome.type}, expected a choice`);
      evidence.jev = { choice: outcome.choice, confidence: outcome.confidence };
      const ok = outcome.confidence >= 0.6 && outcome.choice in CRITERIA;
      d = { outcome: ok ? (outcome.choice as Outcome) : "unknown", source: "jev", confidence: outcome.confidence };
    }
    save.run(f.comment_id, repo, d.outcome, d.source, d.confidence, JSON.stringify(evidence));
  };

  const results = await Promise.allSettled(rows.map(one));

  const count = (col: string) =>
    (db.prepare(`SELECT ${col} AS k, COUNT(*) AS n FROM outcomes WHERE repo = ? GROUP BY ${col} ORDER BY n DESC`).all(repo) as { k: string; n: number }[])
      .map((r) => `  ${r.k}: ${r.n}`).join("\n");
  console.log(`Decided ${results.filter((r) => r.status === "fulfilled").length} of ${rows.length} findings.`);
  console.log(`By outcome:\n${count("outcome")}\nBy source:\n${count("source")}`);
  console.log(`Jev spend: $${jevSpent().toFixed(4)}`);

  const errors = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
  const err = errors.find((e) => !(e instanceof BudgetExceeded)) ?? errors[0];
  if (err) throw err;
}
