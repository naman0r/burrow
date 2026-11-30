import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb, outDir } from "./db.ts";
import { OUTCOMES, type Outcome } from "./types.ts";

type Deps = { db?: DatabaseSync; dir?: string };

const SAMPLE_SIZE = 50;
const stable = (id: number) => createHash("sha1").update(String(id)).digest("hex");

export async function runSample(repo: string, deps: Deps = {}): Promise<void> {
  const db = deps.db ?? openDb();
  const dir = deps.dir ?? outDir(repo);
  const rows = db.prepare("SELECT comment_id, source FROM outcomes WHERE repo = ?").all(repo) as { comment_id: number; source: string }[];

  const groups = new Map<string, number[]>();
  for (const r of rows) groups.set(r.source, [...(groups.get(r.source) ?? []), r.comment_id]);
  const queues = [...groups.keys()].sort().map((s) => groups.get(s)!.sort((a, b) => stable(a).localeCompare(stable(b))));
  const picked: number[] = [];
  // Round-robin so small sources (often jev) get as many slots as they can fill.
  for (let i = 0; picked.length < SAMPLE_SIZE && queues.some((q) => i < q.length); i++)
    for (const q of queues) if (i < q.length && picked.length < SAMPLE_SIZE) picked.push(q[i]);

  const finding = db.prepare(`
    SELECT f.comment_id, c.url, f.pr, f.path, f.line, f.title, f.description, f.fix_instruction, f.addressed_commit,
           c.original_commit_oid, p.head_oid AS pr_head_oid, t.is_resolved, t.is_outdated
    FROM findings f
    LEFT JOIN comments c ON c.id = f.comment_id
    LEFT JOIN threads t ON t.id = f.thread_id
    LEFT JOIN prs p ON p.repo = f.repo AND p.number = f.pr
    WHERE f.comment_id = ?`);
  const replies = db.prepare("SELECT author, body FROM comments WHERE reply_to = ? ORDER BY created_at, id");
  const items = picked.map((id) => {
    const { is_resolved, is_outdated, ...f } = finding.get(id) as Record<string, unknown>;
    return { ...f, thread_resolved: !!is_resolved, thread_outdated: !!is_outdated, replies: replies.all(id) };
  });

  const file = join(dir, "labels.todo.json");
  writeFileSync(file, JSON.stringify(items, null, 2) + "\n");
  console.log(`Wrote ${items.length} findings to ${file}. Label each with { comment_id, outcome, evidence, rationale } in labels.json, then run eval.`);
}

type Label = { comment_id: number; outcome: Outcome; evidence: string; rationale: string };

export async function runEval(repo: string, deps: Deps = {}): Promise<void> {
  const db = deps.db ?? openDb();
  const dir = deps.dir ?? outDir(repo);
  const file = join(dir, "labels.json");
  if (!existsSync(file)) throw new Error(`No labels at ${file}. Run sample, label the findings in labels.todo.json, and save them as labels.json.`);

  const labels = (JSON.parse(readFileSync(file, "utf8")) as Label[]).filter((l) => l.outcome !== "unknown");
  for (const l of labels) if (!OUTCOMES.includes(l.outcome)) throw new Error(`Label for ${l.comment_id} has unknown outcome "${l.outcome}".`);

  const pred = db.prepare(`
    SELECT o.outcome, o.source, c.url FROM outcomes o LEFT JOIN comments c ON c.id = o.comment_id
    WHERE o.repo = ? AND o.comment_id = ?`);
  const scored = labels.flatMap((l) => {
    const p = pred.get(repo, l.comment_id) as { outcome: Outcome; source: string; url: string | null } | undefined;
    return p ? [{ ...l, predicted: p.outcome, source: p.source, url: p.url }] : [];
  });
  if (!scored.length) throw new Error("None of the labels match a predicted outcome.");

  const pct = (xs: typeof scored) => `${((100 * xs.filter((x) => x.outcome === x.predicted).length) / xs.length).toFixed(1)}% (${xs.filter((x) => x.outcome === x.predicted).length}/${xs.length})`;
  const sources = [...new Set(scored.map((x) => x.source))].sort();
  const committed = scored.filter((x) => x.predicted !== "unknown");
  const wrong = scored.filter((x) => x.outcome !== x.predicted);

  const md = [
    `# Outcome eval for ${repo}`,
    "",
    `Overall accuracy: ${pct(scored)}${labels.length > scored.length ? `. ${labels.length - scored.length} labels had no prediction and were skipped.` : ""}`,
    "",
    `When burrow commits to an answer (not unknown): ${committed.length ? pct(committed) : "n/a"}, abstaining on ${scored.length - committed.length} of ${scored.length}.`,
    "",
    "## By source",
    "",
    "| source | accuracy |",
    "| --- | --- |",
    ...sources.map((s) => `| ${s} | ${pct(scored.filter((x) => x.source === s))} |`),
    "",
    "## Confusion matrix (rows: label, columns: predicted)",
    "",
    `| label | ${OUTCOMES.join(" | ")} |`,
    `| --- |${" --- |".repeat(OUTCOMES.length)}`,
    ...OUTCOMES.map((l) => `| ${l} | ${OUTCOMES.map((p) => scored.filter((x) => x.outcome === l && x.predicted === p).length).join(" | ")} |`),
    "",
    "## Disagreements",
    "",
    ...(wrong.length
      ? wrong.map((x) => `- ${x.url ?? x.comment_id}: labeled ${x.outcome}, predicted ${x.predicted} (${x.source}). ${x.rationale ?? ""}`.trimEnd())
      : ["None."]),
    "",
  ].join("\n");

  writeFileSync(join(dir, "eval.md"), md);
  console.log(md);
}
