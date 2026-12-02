import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { runEval, runSample } from "../src/evaluate.ts";

function seed() {
  const db = openDb(":memory:");
  const sources = ["rule:addressed", "rule:silent"];
  for (let id = 1; id <= 120; id++) {
    const source = id <= 5 ? "jev" : sources[id % 2];
    db.prepare("INSERT INTO prs (repo, number, state, head_oid) VALUES ('o/r', ?, 'MERGED', 'head') ON CONFLICT DO NOTHING").run(id % 7);
    db.prepare("INSERT INTO threads VALUES (?, 'o/r', ?, 'a.ts', 3, 3, 1, 0, NULL)").run(`t${id}`, id % 7);
    db.prepare("INSERT INTO comments (id, repo, pr, thread_id, author, body, original_commit_oid, url) VALUES (?, 'o/r', ?, ?, 'coderabbitai', 'x', 'base', ?)").run(id, id % 7, `t${id}`, `https://example.test/c/${id}`);
    db.prepare("INSERT INTO comments (id, repo, pr, thread_id, author, body, reply_to) VALUES (?, 'o/r', ?, ?, 'alice', 'made-up reply', ?)").run(1000 + id, id % 7, `t${id}`, id);
    db.prepare("INSERT INTO findings (comment_id, repo, pr, thread_id, reviewer, title, description, path, line) VALUES (?, 'o/r', ?, ?, 'coderabbit', 'Title', 'Desc', 'a.ts', 3)").run(id, id % 7, `t${id}`);
    db.prepare("INSERT INTO outcomes VALUES (?, 'o/r', ?, ?, 0.9, '{}')").run(id, id % 3 ? "fixed" : "ignored", source);
  }
  return db;
}

test("sample is stratified, blind and stable", async () => {
  const db = seed();
  const dir = mkdtempSync(join(tmpdir(), "burrow-eval-"));
  await runSample("o/r", { db, dir });
  const first = readFileSync(join(dir, "labels.todo.json"), "utf8");
  const items = JSON.parse(first);
  assert.equal(items.length, 50);
  const src = (id: number) => (db.prepare("SELECT source FROM outcomes WHERE comment_id = ?").get(id) as { source: string }).source;
  assert.equal(items.filter((i: any) => src(i.comment_id) === "jev").length, 5);
  assert.ok(!("outcome" in items[0]) && !("source" in items[0]));
  assert.deepEqual(items[0].replies, [{ author: "alice", body: "made-up reply" }]);
  assert.equal(items[0].thread_resolved, true);
  await runSample("o/r", { db, dir });
  assert.equal(readFileSync(join(dir, "labels.todo.json"), "utf8"), first);
});

test("eval scores labels and lists disagreements", async () => {
  const db = seed();
  const dir = mkdtempSync(join(tmpdir(), "burrow-eval-"));
  await assert.rejects(runEval("o/r", { db, dir }), /No labels/);
  writeFileSync(join(dir, "labels.json"), JSON.stringify([
    { comment_id: 1, outcome: "fixed", evidence: "", rationale: "" },
    { comment_id: 3, outcome: "fixed", evidence: "", rationale: "reply says it was done" },
    { comment_id: 4, outcome: "unknown", evidence: "", rationale: "" },
  ]));
  await runEval("o/r", { db, dir });
  const md = readFileSync(join(dir, "eval.md"), "utf8");
  assert.match(md, /Overall accuracy: 50\.0% \(1\/2\)/);
  assert.match(md, /\| jev \| 50\.0% \(1\/2\) \|/);
  assert.match(md, /\| fixed \| 1 \| 0 \| 0 \| 1 \| 0 \| 0 \|/);
  assert.match(md, /example\.test\/c\/3: labeled fixed, predicted ignored \(jev\)\. reply says it was done/);
});
