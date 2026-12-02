import type { DatabaseSync } from "node:sqlite";
import { openDb } from "./db.ts";
import { defaultBranch, ensureClone } from "./git.ts";
import { fetchPrs, type Pr } from "./github.ts";
import { parseFinding } from "./parse.ts";
import { reviewerOf } from "./reviewers.ts";

export async function collect(repo: string, { full = false } = {}): Promise<void> {
  const db = openDb();
  const gitDir = await ensureClone(repo);
  const startedAt = new Date().toISOString();
  const prev = db.prepare("SELECT collected_at FROM repos WHERE repo = ?").get(repo)?.collected_at as string | undefined;
  db.prepare(
    "INSERT INTO repos (repo, default_branch) VALUES (?, ?) ON CONFLICT (repo) DO UPDATE SET default_branch = excluded.default_branch",
  ).run(repo, defaultBranch(gitDir));

  const stored = db.prepare("SELECT updated_at FROM prs WHERE repo = ? AND number = ?");
  // Also require the PR to predate the last finished collect: an interrupted run stores the
  // newest PRs first, and stopping at them would skip the older ones it never reached.
  const isUnchanged = (number: number, updatedAt: string) => {
    if (full) return false;
    const at = stored.get(repo, number)?.updated_at as string | undefined;
    return !!at && !!prev && updatedAt <= at && updatedAt < prev;
  };

  let fetched = 0;
  for await (const page of fetchPrs(repo, isUnchanged)) {
    storePrs(db, repo, page);
    fetched += page.length;
    process.stderr.write(`fetched ${fetched} PRs (last updated ${page.at(-1)!.updatedAt})\n`);
  }

  db.prepare("UPDATE repos SET collected_at = ? WHERE repo = ?").run(startedAt, repo);
  const count = (table: string) =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE repo = ?`).get(repo) as { n: number }).n;
  const perReviewer = db
    .prepare("SELECT reviewer, COUNT(*) AS n FROM findings WHERE repo = ? GROUP BY reviewer ORDER BY reviewer")
    .all(repo) as { reviewer: string; n: number }[];
  console.log(
    `${repo}: ${fetched} PRs updated this run. Stored: ${count("prs")} PRs, ${count("threads")} threads, ${count("comments")} comments.`,
  );
  console.log(`Findings: ${perReviewer.map((r) => `${r.reviewer} ${r.n}`).join(", ") || "none"}`);
}

export function storePrs(db: DatabaseSync, repo: string, prs: Pr[]): void {
  const pr = db.prepare("INSERT OR REPLACE INTO prs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const commit = db.prepare("INSERT OR REPLACE INTO commits VALUES (?, ?, ?, ?)");
  const thread = db.prepare("INSERT OR REPLACE INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const comment = db.prepare("INSERT OR REPLACE INTO comments VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const finding = db.prepare("INSERT OR REPLACE INTO findings VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const prComment = db.prepare("INSERT OR REPLACE INTO pr_comments VALUES (?, ?, ?, ?, ?, ?, ?)");
  // A refetched PR may have new replies, commits or thread state, so its outcomes are decided again.
  // An addressed marker is final, so those rows stay.
  const staleOutcomes = db.prepare(
    "DELETE FROM outcomes WHERE source != 'rule:addressed' AND comment_id IN (SELECT comment_id FROM findings WHERE repo = ? AND pr = ?)",
  );

  db.exec("BEGIN");
  try {
    for (const p of prs) {
      pr.run(repo, p.number, p.title, p.author?.login ?? null, p.state, p.createdAt, p.mergedAt, p.baseRefOid, p.headRefOid, p.updatedAt);
      staleOutcomes.run(repo, p.number);
      for (const { commit: c } of p.commits.nodes) commit.run(repo, p.number, c.oid, c.committedDate);
      for (const c of p.comments.nodes) prComment.run(c.id, repo, p.number, c.author?.login ?? null, c.body, c.createdAt, "comment");
      for (const r of p.reviews.nodes) {
        if (r.body.trim()) prComment.run(r.id, repo, p.number, r.author?.login ?? null, r.body, r.submittedAt, "review");
      }
      for (const t of p.reviewThreads.nodes) {
        thread.run(
          t.id, repo, p.number, t.path, t.line, t.originalLine, Number(t.isResolved), Number(t.isOutdated), t.resolvedBy?.login ?? null,
        );
        for (const c of t.comments.nodes) {
          const author = c.author?.login ?? null;
          const replyTo = c.replyTo?.databaseId ?? null;
          comment.run(
            c.databaseId, repo, p.number, t.id, author, c.body, c.createdAt,
            c.commit?.oid ?? null, c.originalCommit?.oid ?? null, replyTo, c.url,
          );
          const reviewer = replyTo === null && author ? reviewerOf(author) : null;
          const f = reviewer && parseFinding(c.body, reviewer);
          if (!f) continue;
          finding.run(
            c.databaseId, repo, p.number, t.id, reviewer, f.format, f.severity, f.category, f.effort,
            f.title, f.description, f.fixInstruction, f.addressedCommit, t.path, t.line ?? t.originalLine, c.createdAt,
          );
        }
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
