import type { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb, outDir, reviewerIn } from "./db.ts";
import { REVIEWERS } from "./reviewers.ts";
import type { Opts, PatternScore, Reviewer } from "./types.ts";

type Deps = { db: DatabaseSync; scorePatterns: (db: DatabaseSync, repo: string) => PatternScore[] };

const pct = (n: number, of: number) => `${of ? Math.round((n / of) * 100) : 0}%`;
const cell = (s: string) => s.replaceAll("|", "\\|");

export async function runReport(repo: string, opts: Pick<Opts, "reviewers"> = {}, deps: Partial<Deps> = {}): Promise<void> {
  const db = deps.db ?? openDb();
  // Loaded lazily so the report still works on a checkout without the patterns step.
  const scorePatterns = deps.scorePatterns ?? (await import("./patterns.ts")).scorePatterns;
  const dir = outDir(repo);
  const all = <T>(sql: string) => db.prepare(sql).all(repo) as T[];
  const [inReviewers, ids] = reviewerIn("f.reviewer", opts.reviewers);
  const selected = <T>(sql: string) => db.prepare(sql).all(repo, ...ids) as T[];
  const out = [`# Burrow report for ${repo}`];

  const perReviewer = selected<{ reviewer: Reviewer; n: number }>(
    `SELECT reviewer, COUNT(*) AS n FROM findings f WHERE repo = ? AND ${inReviewers} GROUP BY reviewer ORDER BY n DESC, reviewer`,
  );
  const total = perReviewer.reduce((s, r) => s + r.n, 0);
  if (total) {
    const prs = (db.prepare("SELECT COUNT(*) AS n FROM prs WHERE repo = ?").get(repo) as { n: number }).n;
    const [range] = selected<{ lo: string; hi: string }>(
      `SELECT MIN(created_at) AS lo, MAX(created_at) AS hi FROM findings f WHERE repo = ? AND ${inReviewers}`,
    );
    const lines = [
      "## Overview",
      "",
      `${prs} PRs. ${total} findings from ${range.lo.slice(0, 10)} to ${range.hi.slice(0, 10)}.`,
      "",
      ...perReviewer.map((r) => `- ${REVIEWERS[r.reviewer].name}: ${r.n}`),
    ];
    for (const col of ["severity", "category"]) {
      for (const { reviewer, n } of perReviewer) {
        const split = db.prepare(`SELECT ${col} AS v, COUNT(*) AS n FROM findings WHERE repo = ? AND reviewer = ? GROUP BY ${col} ORDER BY n DESC`)
          .all(repo, reviewer) as { v: string | null; n: number }[];
        lines.push("", `${REVIEWERS[reviewer].name} ${col}: ${split.map((r) => `${r.v ?? "none"} ${r.n} (${pct(r.n, n)})`).join(", ")}.`);
      }
    }
    out.push(lines.join("\n"));
  }

  const outcomes = all<{ outcome: string; source: string; n: number }>(
    "SELECT outcome, source, COUNT(*) AS n FROM outcomes WHERE repo = ? GROUP BY outcome, source",
  );
  if (outcomes.length) {
    const sum = (key: "outcome" | "source") => {
      const m = new Map<string, number>();
      for (const r of outcomes) m.set(r[key], (m.get(r[key]) ?? 0) + r.n);
      return [...m].sort((a, b) => b[1] - a[1]);
    };
    const n = outcomes.reduce((s, r) => s + r.n, 0);
    const unknown = sum("outcome").find(([k]) => k === "unknown")?.[1] ?? 0;
    out.push([
      "## Outcomes",
      "",
      `${n} findings have an outcome. ${unknown} (${pct(unknown, n)}) are unknown: there was not enough evidence to decide.`,
      "",
      "| Outcome | Findings | Share |",
      "| --- | --- | --- |",
      ...sum("outcome").map(([k, v]) => `| ${k} | ${v} | ${pct(v, n)} |`),
      "",
      "| Source | Findings | Share |",
      "| --- | --- | --- |",
      ...sum("source").map(([k, v]) => `| ${k} | ${v} | ${pct(v, n)} |`),
    ].join("\n"));
  }

  const scores = scorePatterns(db, repo).slice(0, 15);
  if (scores.length) {
    const [{ n: assigned }] = selected<{ n: number }>(
      `SELECT COUNT(*) AS n FROM assignments a JOIN patterns p ON p.repo = a.repo AND p.id = a.pattern_id
       JOIN findings f ON f.comment_id = a.comment_id WHERE a.repo = ? AND ${inReviewers}`,
    );
    out.push([
      "## Recurring patterns",
      "",
      `${assigned} of ${total} review bot findings (${pct(assigned, total)}) belong to a pattern.`,
      "",
      "| Pattern | Findings | PRs | First seen | Last seen | Major share | Fix rate | Top dirs |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      ...scores.map((s) =>
        `| ${cell(s.name)} | ${s.findings} | ${s.prs} | ${s.firstSeen.slice(0, 10)} | ${s.lastSeen.slice(0, 10)} | ${pct(s.majorShare, 1)} | ${s.fixRate === null ? "n/a" : pct(s.fixRate, 1)} | ${cell(s.topDirs.join(", "))} |`,
      ),
    ].join("\n"));
  }

  const proposals = all<{ name: string | null; pattern_id: string; coverage: string; target: string }>(
    `SELECT p.name, r.pattern_id, r.coverage, r.target FROM proposals r
     LEFT JOIN patterns p ON p.repo = r.repo AND p.id = r.pattern_id WHERE r.repo = ?`,
  );
  if (proposals.length) {
    out.push([
      "## Proposals",
      "",
      "Full rule text is in [proposals.md](proposals.md).",
      "",
      ...proposals.map((p) => `- ${p.name ?? p.pattern_id}: ${p.coverage}, target ${p.target}`),
    ].join("\n"));
  }

  const measure = join(dir, "measure.md");
  if (existsSync(measure)) {
    const body = readFileSync(measure, "utf8").replace(/^# .*\n+/, "").replaceAll(/^## /gm, "### ");
    out.push(`## Measurement\n\nFrom [measure.md](measure.md).\n\n${body.trim()}`);
  }

  const spend = db.prepare("SELECT COUNT(*) AS calls, SUM(usd) AS usd, SUM(input_tokens) AS tokens FROM spend WHERE provider = 'jev'").get() as {
    calls: number; usd: number | null; tokens: number | null;
  };
  if (spend.calls) {
    out.push(`## Spend\n\nJev: $${(spend.usd ?? 0).toFixed(2)} over ${spend.calls} requests, ${spend.tokens ?? 0} input tokens. This covers every repo in this database.`);
  }

  const path = join(dir, "report.md");
  writeFileSync(path, out.join("\n\n") + "\n");
  console.log(path);
}
