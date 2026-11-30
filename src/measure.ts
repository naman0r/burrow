import type { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb, outDir } from "./db.ts";
import { BudgetExceeded, decide, type Question } from "./jev.ts";
import { defaultBranch, ensureClone, fileHistory } from "./git.ts";
import type { Opts, Pattern } from "./types.ts";

const PATHSPECS = ["*AGENTS.md", "*CLAUDE.md", ".coderabbit.yaml", ".cursorrules", ".github/copilot-instructions.md"];
const MATCH = 0.7;
const MAX_DAYS = 90;
const DAY = 86_400_000;
const CODERABBIT = "('coderabbitai', 'coderabbitai[bot]')";

type Deps = {
  db: DatabaseSync;
  decide: typeof decide;
  ensureClone: typeof ensureClone;
  defaultBranch: typeof defaultBranch;
  fileHistory: typeof fileHistory;
};

type Window = { findings: number; prs: number; rate: number | null };

type MeasureRow = {
  pattern: string;
  commit: string;
  date: string;
  days: number;
  before: Window | null;
  after: Window | null;
  change: number | null;
  small: boolean;
};

export async function runMeasure(repo: string, opts: Opts, deps: Partial<Deps> = {}): Promise<void> {
  const d: Deps = { decide, ensureClone, defaultBranch, fileHistory, ...deps, db: deps.db ?? openDb() };
  const { db } = d;

  const patterns = db.prepare("SELECT id, name, definition FROM patterns WHERE repo = ?").all(repo) as Pattern[];
  if (!patterns.length) {
    console.log("No patterns yet. Run `burrow patterns` first.");
    return;
  }

  const gitDir = await d.ensureClone(repo);
  const history = d.fileHistory(gitDir, d.defaultBranch(gitDir), PATHSPECS);
  const seen = new Set(
    (db.prepare("SELECT DISTINCT commit_oid, file FROM rule_events WHERE repo = ?").all(repo) as { commit_oid: string; file: string }[])
      .map((r) => `${r.commit_oid}\0${r.file}`),
  );
  // Pattern text came from review findings, so it goes in state and the instructions only point at it.
  const questions: Record<string, Question> = {};
  const statePatterns: Record<string, { name: string; definition: string }> = {};
  patterns.forEach((p, i) => {
    statePatterns[`p${i}`] = { name: p.name, definition: p.definition };
    questions[`p${i}`] = {
      type: "noul",
      instructions: `Does the added instruction text in the state tell the developer or reviewer how to avoid the mistake described in state.patterns.p${i}?`,
    };
  });
  const insert = db.prepare("INSERT OR REPLACE INTO rule_events VALUES (?, ?, ?, ?, ?, ?)");
  let stopped = false;
  const results = await Promise.allSettled(
    history
      .filter((h) => !seen.has(`${h.oid}\0${h.file}`))
      .map(async (h) => {
        if (stopped) return;
        // %cI keeps the committer's offset; UTC makes dates sort and compare as strings.
        const date = new Date(h.date).toISOString();
        let answers;
        try {
          answers = await d.decide({ file: h.file, added_text: h.added.slice(0, 8000), patterns: statePatterns }, questions);
        } catch (err) {
          if (!(err instanceof BudgetExceeded)) throw err;
          if (!stopped) console.error(err.message);
          stopped = true;
          return;
        }
        patterns.forEach((p, i) => {
          const a = answers[`p${i}`];
          if (a?.type === "noul" && a.noul >= MATCH) insert.run(repo, h.oid, date, h.file, p.id, a.noul);
        });
        // Sentinel: marks the commit as checked so a commit that matched nothing is not asked again.
        insert.run(repo, h.oid, date, h.file, "", 0);
      }),
  );

  const rows = measureRows(db, repo);
  const table = renderTable(rows);
  const md = `# Rule changes and finding rates for ${repo}\n\n${rows.length ? table : "No instruction file change matched a pattern."}\n\n## How to read this\n\nEach row takes the first commit that added an instruction about a pattern, then compares an equal stretch of time before and after it. Rate is pattern findings per 10 PRs that CodeRabbit reviewed. This shows correlation over time, not cause: the code, the team and the reviewer all changed too. Rows flagged small sample are only suggestive.\n`;
  const path = join(outDir(repo), "measure.md");
  writeFileSync(path, md);
  console.log(rows.length ? table : "No instruction file change matched a pattern.");
  console.log(`\nWrote ${path}`);
  const failed = results.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
}

function measureRows(db: DatabaseSync, repo: string): MeasureRow[] {
  // Normalized again on read for rows stored before dates were kept in UTC.
  const events = (db.prepare(
    `SELECT e.pattern_id, p.name, e.commit_oid, e.committed_at FROM rule_events e
     JOIN patterns p ON p.repo = e.repo AND p.id = e.pattern_id
     WHERE e.repo = ? AND e.pattern_id != ''`,
  ).all(repo) as { pattern_id: string; name: string; commit_oid: string; committed_at: string }[])
    .map((e) => ({ ...e, committed_at: new Date(e.committed_at).toISOString() }))
    .sort((a, b) => a.committed_at.localeCompare(b.committed_at));
  const findings = db.prepare(
    `SELECT f.created_at, a.pattern_id FROM findings f
     LEFT JOIN assignments a ON a.comment_id = f.comment_id
     WHERE f.repo = ? AND f.reviewer = 'coderabbit'`,
  ).all(repo) as { created_at: string; pattern_id: string | null }[];
  // The rate's denominator counts every PR CodeRabbit commented on, not only PRs it left findings on.
  const reviewed = (db.prepare(
    `SELECT p.created_at FROM prs p WHERE p.repo = ? AND (
       EXISTS (SELECT 1 FROM comments c WHERE c.repo = p.repo AND c.pr = p.number AND c.author IN ${CODERABBIT})
       OR EXISTS (SELECT 1 FROM pr_comments c WHERE c.repo = p.repo AND c.pr = p.number AND c.author IN ${CODERABBIT}))`,
  ).all(repo) as { created_at: string }[]).map((p) => Date.parse(p.created_at));
  const times = findings.map((f) => Date.parse(f.created_at));
  const first = times.reduce((a, b) => Math.min(a, b), Infinity);
  const last = times.reduce((a, b) => Math.max(a, b), -Infinity);

  const rows: MeasureRow[] = [];
  const done = new Set<string>();
  for (const e of events) {
    if (done.has(e.pattern_id)) continue;
    done.add(e.pattern_id);
    const at = Date.parse(e.committed_at);
    const span = Math.min(at - first, last - at, MAX_DAYS * DAY);
    const row: MeasureRow = {
      pattern: e.name, commit: e.commit_oid.slice(0, 7), date: e.committed_at.slice(0, 10),
      days: 0, before: null, after: null, change: null, small: true,
    };
    if (span > 0) {
      // Before is [D - span, D), after is [D, D + span]; both ends closed so the first and last findings count.
      const count = (lo: number, hi: number, closed: boolean): Window => {
        const within = (t: number) => t >= lo && (closed ? t <= hi : t < hi);
        const prs = reviewed.filter(within).length;
        const n = findings.filter((f, i) => within(times[i]) && f.pattern_id === e.pattern_id).length;
        return { findings: n, prs, rate: prs ? (n / prs) * 10 : null };
      };
      row.days = Math.round(span / DAY);
      row.before = count(at - span, at, false);
      row.after = count(at, at + span, true);
      const b = row.before.rate;
      const a = row.after.rate;
      row.change = b && a !== null ? ((a - b) / b) * 100 : null;
      row.small = row.before.prs < 10 || row.after.prs < 10 || row.before.findings < 5;
    }
    rows.push(row);
  }
  return rows;
}

function renderTable(rows: MeasureRow[]): string {
  const win = (w: Window | null) => (w ? `${w.findings} / ${w.prs} / ${w.rate === null ? "n/a" : w.rate.toFixed(1)}` : "n/a");
  const lines = [
    "| Pattern | Rule commit | Window | Before (findings / PRs / rate) | After (findings / PRs / rate) | Change | Flag |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...rows.map((r) =>
      `| ${r.pattern.replaceAll("|", "\\|")} | ${r.commit} (${r.date}) | ${r.days ? `${r.days} days each side` : "no findings on both sides"} | ${win(r.before)} | ${win(r.after)} | ${r.change === null ? "n/a" : `${r.change > 0 ? "+" : ""}${r.change.toFixed(0)}%`} | ${r.small ? "small sample" : ""} |`,
    ),
  ];
  return lines.join("\n");
}
