import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.BURROW_HOME = mkdtempSync(join(tmpdir(), "burrow-report-"));
const { openDb, outDir } = await import("../src/db.ts");
const { runReport } = await import("../src/report.ts");

const REPO = "acme/gadgets";
const read = () => readFileSync(join(outDir(REPO), "report.md"), "utf8");

test("skips every section when there is no data", async () => {
  await runReport(REPO, {}, { db: openDb(":memory:"), scorePatterns: () => [] });
  assert.equal(read().trim(), `# Burrow report for ${REPO}`);
});

test("writes each section from its data", async () => {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO prs (repo, number) VALUES (?, 1), (?, 2)").run(REPO, REPO);
  const f = db.prepare("INSERT INTO findings (comment_id, repo, pr, reviewer, severity, category, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
  f.run(1, REPO, 1, "coderabbit", "major", "bug", "2025-02-01T00:00:00Z");
  f.run(2, REPO, 1, "coderabbit", "minor", "style", "2025-02-03T00:00:00Z");
  f.run(3, REPO, 2, "codex", null, null, "2025-03-05T00:00:00Z");
  db.prepare("INSERT INTO outcomes VALUES (1, ?, 'fixed', 'rule:addressed', 1, ''), (2, ?, 'unknown', 'jev', 0.4, '')").run(REPO, REPO);
  db.prepare("INSERT INTO patterns VALUES (?, 'p1', 'Missing null check', 'x')").run(REPO);
  db.prepare("INSERT INTO assignments VALUES (1, ?, 'p1', 0.9)").run(REPO);
  db.prepare("INSERT INTO proposals VALUES (?, 'p1', 'uncovered', NULL, 'Check for null.', 'AGENTS.md', '')").run(REPO);
  db.prepare("INSERT INTO spend VALUES ('2025-03-01', 'jev', 1000, 0.25)").run();
  writeFileSync(join(outDir(REPO), "measure.md"), "# Title\n\n| a |\n\n## How to read this\n\nText.\n");

  const scorePatterns = () => [{
    id: "p1", name: "Missing null check", definition: "x", findings: 1, prs: 1,
    firstSeen: "2025-02-01T00:00:00Z", lastSeen: "2025-02-01T00:00:00Z",
    majorShare: 1, fixRate: 0.5, topDirs: ["src/"], rank: 1,
  }];
  await runReport(REPO, {}, { db, scorePatterns });
  let md = read();
  assert.match(md, /2 PRs\. 3 findings from 2025-02-01 to 2025-03-05\./);
  assert.match(md, /- CodeRabbit: 2\n- Codex: 1/);
  assert.match(md, /CodeRabbit severity: (major|minor) 1 \(50%\), (major|minor) 1 \(50%\)\.\n\nCodex severity: none 1 \(100%\)\.\n\nCodeRabbit category:/);
  assert.match(md, /1 \(50%\) are unknown/);
  assert.match(md, /\| rule:addressed \| 1 \| 50% \|/);
  assert.match(md, /1 of 3 review bot findings \(33%\) belong to a pattern/);
  assert.match(md, /\| Missing null check \| 1 \| 1 \| 2025-02-01 \| 2025-02-01 \| 100% \| 50% \| src\/ \|/);
  assert.match(md, /- Missing null check: uncovered, target AGENTS\.md/);
  assert.match(md, /## Measurement[\s\S]*\| a \|[\s\S]*### How to read this/);
  assert.match(md, /Jev: \$0\.25 over 1 requests, 1000 input tokens/);

  await runReport(REPO, { reviewers: ["codex"] }, { db, scorePatterns });
  md = read();
  assert.match(md, /2 PRs\. 1 findings from 2025-03-05 to 2025-03-05\.\n\n- Codex: 1\n\nCodex severity/);
  assert.doesNotMatch(md, /CodeRabbit/);
  assert.match(md, /0 of 1 review bot findings \(0%\) belong to a pattern/);
});
