import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb, outDir } from "./db.ts";
import { scorePatterns } from "./patterns.ts";
import { runReport } from "./report.ts";

export const DEMO_REPO = "example/shop";

// Made-up data in the shape collect, outcomes and patterns produce, so the report can be
// shown without a GitHub token, a TypeSafe key or Codex.
const PATTERNS = [
  ["P01", "Stale response overwrites newer state", "A slow request resolves after a newer one and its result replaces the newer state."],
  ["P02", "Cleanup skipped when setup fails", "A listener, timer or connection opened before a later step throws is never released."],
  ["P03", "Unvalidated input reaches a query", "Request parameters are used in a database query or file path before they are checked."],
  ["P04", "Test passes for the wrong reason", "The assertion would also pass if the code under test did nothing."],
] as const;

const TITLES: Record<string, string[]> = {
  P01: ["Ignore search results from an older query", "Guard cart totals against out-of-order responses", "Drop the profile fetch result after sign-out"],
  P02: ["Remove the resize listener if init throws", "Clear the retry timer when the socket fails to open", "Close the file handle on parse errors"],
  P03: ["Validate the sort column before building SQL", "Reject path segments in the upload name", "Check the coupon code length before lookup"],
  P04: ["Assert on the rendered total, not the mock call", "This test passes even when the handler is removed", "Wait for the request instead of a fixed sleep"],
};

const OUTCOMES = [
  ["fixed", "rule:addressed"], ["fixed", "rule:diff"], ["fixed", "jev"], ["fixed", "rule:addressed"],
  ["ignored", "rule:silent"], ["disputed", "jev"], ["deferred", "jev"], ["fixed", "jev"],
] as const;

export function seedDemo(db = openDb(":memory:")) {
  const repo = DEMO_REPO;
  const insPr = db.prepare("INSERT INTO prs (repo, number, title, author, state, created_at) VALUES (?, ?, ?, 'dev', 'MERGED', ?)");
  const insF = db.prepare(`INSERT INTO findings (comment_id, repo, pr, thread_id, reviewer, format, severity, category, effort, title, description, path, line, created_at)
    VALUES (?, ?, ?, ?, 'coderabbit', 'v1', ?, 'Functional Correctness', 'Quick win', ?, '', ?, 10, ?)`);
  const insO = db.prepare("INSERT INTO outcomes VALUES (?, ?, ?, ?, 0.9, '{}')");
  const insA = db.prepare("INSERT INTO assignments VALUES (?, ?, ?, 0.9)");
  for (const [id, name, def] of PATTERNS) db.prepare("INSERT INTO patterns VALUES (?, ?, ?, ?)").run(repo, id, name, def);

  const dirs = ["src/checkout", "src/search", "src/api", "test/e2e"];
  let id = 1000;
  for (let pr = 1; pr <= 40; pr++) {
    const day = `2026-10-${String(1 + Math.floor((pr - 1) * 0.75)).padStart(2, "0")}T12:00:00Z`;
    insPr.run(repo, pr, `Change ${pr}`, day);
    for (let k = 0; k < 1 + (pr % 3); k++) {
      const p = PATTERNS[(pr + k) % (pr % 5 === 0 ? 4 : 3)][0];
      const [outcome, source] = OUTCOMES[(pr * 3 + k) % OUTCOMES.length];
      id++;
      insF.run(id, repo, pr, `t${id}`, (pr + k) % 3 === 0 ? "Major" : "Minor", TITLES[p][(pr + k) % 3], `${dirs[(pr + k) % 4]}/file.ts`, day);
      insO.run(id, repo, outcome, source);
      insA.run(id, repo, (pr + k) % 7 === 0 ? null : p);
    }
  }
  db.prepare("INSERT INTO proposals VALUES (?, 'P01', 'not', '', ?, 'AGENTS.md', '[]')").run(repo,
    "When a request's result updates shared state, check that it is still the latest request before applying it, and drop the result otherwise.");
  db.prepare("INSERT INTO proposals VALUES (?, 'P02', 'partly', 'Release what you open.', ?, 'AGENTS.md', '[]')").run(repo,
    "Register cleanup for each resource right after it opens, before any step that can throw, so a failed setup still releases it.");
  return db;
}

export async function runDemo(): Promise<void> {
  const db = seedDemo();
  const dir = outDir(DEMO_REPO);
  const scores = new Map(scorePatterns(db, DEMO_REPO).map((s) => [s.id, s]));
  const rows = db.prepare("SELECT pattern_id, rule, coverage FROM proposals WHERE repo = ?").all(DEMO_REPO) as { pattern_id: string; rule: string; coverage: string }[];
  writeFileSync(join(dir, "proposals.md"), [
    `# Proposed rules for ${DEMO_REPO}`,
    "",
    "Made-up example data. These are drafts for a human to review. Nothing was written to any repository.",
    ...rows.map((r) => {
      const s = scores.get(r.pattern_id)!;
      return `\n## ${s.id}: ${s.name}\n\n${s.definition}\n\n${s.findings} findings across ${s.prs} PRs. Coverage: ${r.coverage}.\n\n\`\`\`markdown\n${r.rule}\n\`\`\``;
    }),
  ].join("\n") + "\n");
  await runReport(DEMO_REPO, {}, { db, scorePatterns });
  console.log(`\nThis is made-up example data. Run \`burrow analyze owner/repo\` on a repository reviewed by an AI review bot.`);
}
