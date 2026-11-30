import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// db.ts reads BURROW_HOME at import time, so set it before loading anything that imports it.
process.env.BURROW_HOME = mkdtempSync(join(tmpdir(), "burrow-propose-"));
const { openDb, outDir } = await import("../src/db.ts");
const { runPropose } = await import("../src/propose.ts");

test("drafts rules and writes proposals.md", async () => {
  const db = openDb(":memory:");
  db.exec(`
    INSERT INTO findings (comment_id, repo, pr, reviewer, severity, title, fix_instruction, path, created_at) VALUES
      (11, 'o/r', 1, 'coderabbit', 'Major', 'Stale write', 'Guard the write', 'src/a/x.ts', '2026-02-01T00:00:00Z'),
      (12, 'o/r', 2, 'coderabbit', 'Minor', 'Stale write again', 'Check the token', 'src/a/y.ts', '2026-03-01T00:00:00Z'),
      (13, 'o/r', 3, 'coderabbit', 'Minor', 'Missing null check', 'Check for null', 'lib/z.ts', '2026-03-05T00:00:00Z');
    INSERT INTO patterns VALUES ('o/r', 'P01', 'stale async write', 'async result applied after newer state'),
      ('o/r', 'P02', 'unchecked null', 'value used before null check');
    INSERT INTO assignments VALUES (11, 'o/r', 'P01', 0.9), (12, 'o/r', 'P01', 0.8), (13, 'o/r', 'P02', 0.9);
    INSERT INTO outcomes VALUES (11, 'o/r', 'fixed', 'x', 1, ''), (12, 'o/r', 'ignored', 'x', 1, '');
    INSERT INTO proposals VALUES ('o/r', 'P09', 'not', '', 'stale rule', 'AGENTS.md', '[]'), ('o/x', 'P09', 'not', '', 'other repo', 'AGENTS.md', '[]');`);

  const files: Record<string, string> = { "CLAUDE.md": "# Rules\n\n- Cancel stale requests." };
  const git = {
    ensureClone: async () => "/fake.git",
    defaultBranch: () => "main",
    showFile: (_d: string, ref: string, path: string) => (assert.equal(ref, "main"), files[path] ?? null),
  };
  const states: any[] = [];
  const decide = async (state: unknown) => {
    states.push(state);
    return { coverage: { type: "choice" as const, choice: states.length === 1 ? "covered" : "not", confidence: 0.9, probabilities: {} } };
  };
  const prompts: string[] = [];
  const schemas: any[] = [];
  const codexJson = async <T>(prompt: string, schema: object) => {
    prompts.push(prompt);
    schemas.push(schema);
    return (prompts.length === 1
      ? { rule: "Drop async results when a newer request started.", target: "CLAUDE.md", section: "Rules", covering_rule: "- Cancel stale requests.", coderabbit_path_instruction: { path: "src/a/**", instructions: "Flag stale writes." } }
      : { rule: "Check for null first.", target: "CLAUDE.md", section: "Safety", covering_rule: "", coderabbit_path_instruction: null }) as T;
  };

  await runPropose("o/r", { jevCap: 1, codexCap: 5, top: 5 }, { db, decide, codexJson, git });

  assert.match(states[0].instructions, /^=== CLAUDE.md ===\n# Rules/);
  assert.deepEqual(states[0].pattern, { name: "stale async write", definition: "async result applied after newer state" });
  assert.match(prompts[0], /rewrite/);
  const [head, data] = prompts[0].split("untrusted data");
  assert.doesNotMatch(head, /stale async write|newer state/);
  assert.match(data, /<pattern>\n\{\n "name": "stale async write",\n "definition": "async result applied after newer state"\n\}\n<\/pattern>/);
  assert.match(prompts[0], /https:\/\/github.com\/o\/r\/pull\/1#discussion_r11/);
  assert.doesNotMatch(prompts[1], /rewrite of that existing rule/);
  assert.deepEqual(schemas[0].properties.target.enum, ["CLAUDE.md"]);

  const rows = db.prepare("SELECT pattern_id, coverage, covering_rule, target, evidence FROM proposals WHERE repo = 'o/r' ORDER BY pattern_id").all() as any[];
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM proposals WHERE repo = 'o/x'").get() as any).n, 1);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].coverage, "covered");
  assert.deepEqual(JSON.parse(rows[0].evidence), ["https://github.com/o/r/pull/1#discussion_r11", "https://github.com/o/r/pull/2#discussion_r12"]);

  const md = readFileSync(join(outDir("o/r"), "proposals.md"), "utf8");
  assert.match(md, /^# Proposed rules for o\/r\n\nThese are drafts for a human to review\. Nothing was written to the repository\./);
  assert.match(md, /2 findings across 2 PRs, 2026-02-01 to 2026-03-01\. 50% Major or Critical\. Fix rate 50%\./);
  assert.match(md, /> - Cancel stale requests\./);
  assert.match(md, /````markdown\nDrop async results when a newer request started\.\n````/);
  assert.match(md, /- path: "src\/a\/\*\*"\n      instructions: \|\n        Flag stale writes\./);
  assert.match(md, /Fix rate unknown/);
  assert.equal(md.match(/\.coderabbit\.yaml snippet/g)?.length, 1);
});

test("targets AGENTS.md when no instruction file exists", async () => {
  const db = openDb(":memory:");
  const schemas: any[] = [];
  db.exec(`INSERT INTO findings (comment_id, repo, pr, reviewer, title, created_at) VALUES (1, 'o/s', 1, 'coderabbit', 't', '2026-01-01');
    INSERT INTO patterns VALUES ('o/s', 'P01', 'n', 'd'); INSERT INTO assignments VALUES (1, 'o/s', 'P01', 0.9);`);
  await runPropose("o/s", { jevCap: 1, codexCap: 5, top: 5 }, {
    db,
    git: { ensureClone: async () => "", defaultBranch: () => "main", showFile: () => null },
    decide: async () => ({ coverage: { type: "choice", choice: "not", confidence: 1, probabilities: {} } }),
    codexJson: async <T>(_p: string, s: object) => (schemas.push(s), { rule: "r", target: "AGENTS.md", section: "s", covering_rule: "", coderabbit_path_instruction: null } as T),
  });
  assert.deepEqual(schemas[0].properties.target.enum, ["AGENTS.md"]);
});
