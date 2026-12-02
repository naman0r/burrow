import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changedNear, defaultBranch, fileHistory, haveCommit, hunksTouch, showFile } from "../src/git.ts";
import { fetchPrs, graphql, type Pr } from "../src/github.ts";
import { openDb } from "../src/db.ts";

process.env.GITHUB_TOKEN = "test-token";

test("hunksTouch checks old-file ranges against line +/- radius", () => {
  const diff = "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -20,3 +20,4 @@\n-x\n+y\n@@ -50 +51,0 @@\n-z\n";
  assert.equal(hunksTouch(diff, 10, 5), false);
  assert.equal(hunksTouch(diff, 16, 5), true);
  assert.equal(hunksTouch(diff, 27, 5), true);
  assert.equal(hunksTouch(diff, 28, 5), false);
  assert.equal(hunksTouch(diff, 50, 0), true);
  assert.equal(hunksTouch("@@ -30,0 +31,2 @@\n+a\n+b\n", 30, 0), true);
  assert.equal(hunksTouch("@@ -30,0 +31,2 @@\n+a\n+b\n", 32, 1), false);
  assert.equal(hunksTouch("", 5, 5), false);
  assert.equal(hunksTouch("diff --git a/f b/f\ndeleted file mode 100644\n--- a/f\n+++ /dev/null\n", 900, 1), true);
});

test("haveCommit fetches a missing commit once, then retries", () => {
  const present = new Set(["a"]);
  const fetched: string[] = [];
  const tried = new Set<string>();
  const has = (oid: string) => present.has(oid);
  const fetchOid = (oid: string) => {
    fetched.push(oid);
    if (oid === "gone") throw new Error("not our ref");
    present.add(oid);
  };
  assert.equal(haveCommit("a", has, fetchOid, tried), true);
  assert.equal(haveCommit("b", has, fetchOid, tried), true);
  assert.equal(haveCommit("gone", has, fetchOid, tried), false);
  assert.equal(haveCommit("gone", has, fetchOid, tried), false);
  assert.deepEqual(fetched, ["b", "gone"]);
});

test("git helpers on a local repo", (t) => {
  const work = mkdtempSync(join(tmpdir(), "burrow-git-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const g = (...args: string[]) =>
    execFileSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
  g("init", "-q", "-b", "trunk");
  const commit = (msg: string) => {
    g("add", "-A");
    g("commit", "-q", "-m", msg);
    return g("rev-parse", "HEAD");
  };
  writeFileSync(join(work, "AGENTS.md"), "# Rules\n- one\n");
  writeFileSync(join(work, "code.txt"), Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
  const c1 = commit("first");
  mkdirSync(join(work, "pkg"));
  writeFileSync(join(work, "pkg", "CLAUDE.md"), "- nested rule\n");
  writeFileSync(join(work, "AGENTS.md"), "# Rules\n- one\n- two\n");
  const c2 = commit("second");
  writeFileSync(join(work, "AGENTS.md"), "# Rules\n- one\n- two\n\n");
  commit("whitespace only");
  const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
  lines[29] = "changed";
  writeFileSync(join(work, "code.txt"), lines.join("\n") + "\n");
  const c4 = commit("edit line 30");
  unlinkSync(join(work, "pkg", "CLAUDE.md"));
  const c5 = commit("delete");
  const gitDir = join(work, ".git");

  assert.equal(defaultBranch(gitDir), "trunk");
  const hist = fileHistory(gitDir, "trunk", ["*AGENTS.md", "*CLAUDE.md"]);
  assert.deepEqual(
    hist.map((h) => [h.oid, h.file, h.added]),
    [
      [c1, "AGENTS.md", "# Rules\n- one"],
      [c2, "AGENTS.md", "- two"],
      [c2, "pkg/CLAUDE.md", "- nested rule"],
    ],
  );
  assert.match(hist[0].date, /^\d{4}-\d\d-\d\dT/);

  assert.equal(showFile(gitDir, c2, "pkg/CLAUDE.md"), "- nested rule\n");
  assert.equal(showFile(gitDir, c1, "pkg/CLAUDE.md"), null);

  assert.equal(changedNear(gitDir, c2, c4, "code.txt", 33), true);
  assert.equal(changedNear(gitDir, c2, c4, "code.txt", 10), false);
  assert.equal(changedNear(gitDir, c2, c4, "code.txt", 36, 5), false);
  assert.equal(changedNear(gitDir, c4, c5, "pkg/CLAUDE.md", 1), true);
  assert.equal(changedNear(gitDir, "0".repeat(40), c4, "code.txt", 30), null);
});

const page = <T>(nodes: T[], next: string | null = null) => ({
  pageInfo: { hasNextPage: next !== null, endCursor: next },
  nodes,
});

const comment = (id: number, login: string, replyTo: number | null = null) => ({
  databaseId: id,
  author: { login },
  body: `made-up comment ${id}`,
  createdAt: "2026-01-01T00:00:00Z",
  url: `https://example.test/c/${id}`,
  commit: { oid: "b".repeat(40) },
  originalCommit: { oid: "a".repeat(40) },
  replyTo: replyTo === null ? null : { databaseId: replyTo },
});

const pr = (number: number, updatedAt: string, threads: Pr["reviewThreads"]): Pr => ({
  number,
  title: `PR ${number}`,
  author: { login: "dev" },
  state: "MERGED",
  createdAt: "2026-01-01T00:00:00Z",
  mergedAt: "2026-01-02T00:00:00Z",
  updatedAt,
  baseRefOid: "a".repeat(40),
  headRefOid: "b".repeat(40),
  commits: page([{ commit: { oid: "b".repeat(40), committedDate: "2026-01-01T12:00:00Z" } }]),
  reviewThreads: threads,
  comments: page([{ id: `IC${number}`, author: { login: "dev" }, body: "made-up deferral", createdAt: "2026-01-03T00:00:00Z" }]),
  reviews: page([
    { id: `R${number}`, author: { login: "dev" }, body: "made-up summary", submittedAt: "2026-01-03T00:00:00Z" },
    { id: `RE${number}`, author: { login: "dev" }, body: " ", submittedAt: "2026-01-03T00:00:00Z" },
  ]),
});

const thread = (id: string, comments: ReturnType<typeof page<ReturnType<typeof comment>>>) => ({
  id, path: "src/a.ts", line: null, originalLine: 7, isResolved: true, isOutdated: false, resolvedBy: { login: "coderabbitai" }, comments,
});

function fakeFetch(handler: (query: string, vars: Record<string, unknown>) => unknown) {
  const calls: Record<string, unknown>[] = [];
  const fn = (async (_url: string, init: { body: string }) => {
    const { query, variables } = JSON.parse(init.body);
    calls.push(variables);
    return new Response(JSON.stringify({ data: handler(query, variables) }), { status: 200 });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

test("fetchPrs paginates PRs, threads and comments, and stops at an unchanged PR", async () => {
  const { fn, calls } = fakeFetch((query, vars) => {
    if (query.includes("node(id:")) return { node: { comments: page([comment(3, "coderabbitai", 2)]) } };
    if (query.includes("reviewThreads(first: 50, after"))
      return { repository: { pullRequest: { reviewThreads: page([thread("T2", page([comment(4, "dev")]))]) } } };
    if (query.includes("pullRequest(number:"))
      return { repository: { pullRequest: { comments: page([{ id: "IC9", author: null, body: "more", createdAt: "2026-01-04T00:00:00Z" }]) } } };
    const first = pr(2, "2026-03-01T00:00:00Z", page([thread("T1", page([comment(2, "coderabbitai")], "c1"))], "t1"));
    first.comments.pageInfo = { hasNextPage: true, endCursor: "pc1" };
    const prs = vars.cursor === null ? page([first], "p1") : page([pr(1, "2026-02-01T00:00:00Z", page([]))], "p2");
    return { repository: { pullRequests: prs } };
  });
  const pages: Pr[][] = [];
  for await (const p of fetchPrs("o/r", (n) => n === 1, fn)) pages.push(p);
  assert.equal(pages.length, 1);
  const [only] = pages[0];
  assert.deepEqual(only.reviewThreads.nodes.map((t) => t.id), ["T1", "T2"]);
  assert.deepEqual(only.reviewThreads.nodes[0].comments.nodes.map((c) => c.databaseId), [2, 3]);
  assert.deepEqual(only.comments.nodes.map((c) => c.id), ["IC2", "IC9"]);
  assert.equal(calls.length, 5);
});

test("graphql retries a 502", async () => {
  let n = 0;
  const fn = (async () =>
    ++n === 1 ? new Response("bad gateway", { status: 502 }) : new Response(JSON.stringify({ data: { ok: 1 } }))) as unknown as typeof fetch;
  assert.deepEqual(await graphql("query{}", {}, fn), { ok: 1 });
  assert.equal(n, 2);
});

test("storePrs upserts without duplicates", { skip: !existsSync(new URL("../src/parse.ts", import.meta.url)) }, async () => {
  const { storePrs } = await import("../src/collect.ts");
  const db = openDb(":memory:");
  const prs = [pr(5, "2026-03-01T00:00:00Z", page([thread("T9", page([comment(10, "coderabbitai"), comment(11, "dev", 10)]))]))];
  storePrs(db, "o/r", prs);
  storePrs(db, "o/r", prs);
  const n = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  assert.equal(n("SELECT COUNT(*) AS n FROM prs"), 1);
  assert.equal(n("SELECT COUNT(*) AS n FROM commits"), 1);
  assert.equal(n("SELECT COUNT(*) AS n FROM threads"), 1);
  assert.equal((db.prepare("SELECT resolved_by FROM threads").get() as { resolved_by: string }).resolved_by, "coderabbitai");
  assert.equal(n("SELECT COUNT(*) AS n FROM comments"), 2);
  assert.deepEqual(
    db.prepare("SELECT id, pr, author, body, created_at, kind FROM pr_comments ORDER BY id").all().map((r) => ({ ...r })),
    [
      { id: "IC5", pr: 5, author: "dev", body: "made-up deferral", created_at: "2026-01-03T00:00:00Z", kind: "comment" },
      { id: "R5", pr: 5, author: "dev", body: "made-up summary", created_at: "2026-01-03T00:00:00Z", kind: "review" },
    ],
  );
  assert.ok(n("SELECT COUNT(*) AS n FROM findings WHERE comment_id = 11") === 0);
  assert.ok(n("SELECT COUNT(*) AS n FROM findings") <= 1);
});

test("storePrs clears a refetched PR's outcomes except addressed ones", { skip: !existsSync(new URL("../src/parse.ts", import.meta.url)) }, async () => {
  const { storePrs } = await import("../src/collect.ts");
  const db = openDb(":memory:");
  db.exec(`INSERT INTO findings (comment_id, repo, pr) VALUES (1, 'o/r', 5), (2, 'o/r', 5), (3, 'o/r', 6), (4, 'x/y', 5);
    INSERT INTO outcomes VALUES (1, 'o/r', 'ignored', 'rule:silent', 0.9, ''), (2, 'o/r', 'fixed', 'rule:addressed', 0.95, ''),
      (3, 'o/r', 'disputed', 'jev', 0.9, ''), (4, 'x/y', 'disputed', 'jev', 0.9, '');`);
  storePrs(db, "o/r", [pr(5, "2026-03-01T00:00:00Z", page([]))]);
  assert.deepEqual(db.prepare("SELECT comment_id FROM outcomes ORDER BY comment_id").all().map((r: any) => r.comment_id), [2, 3, 4]);
});

test("openDb adds resolved_by to a threads table created without it", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "burrow-db-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "old.db");
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, repo TEXT, pr INTEGER, path TEXT, line INTEGER, original_line INTEGER,
    is_resolved INTEGER, is_outdated INTEGER); INSERT INTO threads VALUES ('T1', 'o/r', 1, 'a.ts', 1, 1, 1, 0);`);
  old.close();
  const db = openDb(path);
  assert.deepEqual({ ...db.prepare("SELECT id, resolved_by FROM threads").get() }, { id: "T1", resolved_by: null });
  db.close();
  openDb(path).close();
});
