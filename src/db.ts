import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Reviewer } from "./types.ts";

export const HOME = process.env.BURROW_HOME ?? ".burrow";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS repos (
  repo TEXT PRIMARY KEY,
  default_branch TEXT,
  collected_at TEXT
);
CREATE TABLE IF NOT EXISTS prs (
  repo TEXT, number INTEGER, title TEXT, author TEXT, state TEXT,
  created_at TEXT, merged_at TEXT, base_oid TEXT, head_oid TEXT, updated_at TEXT,
  PRIMARY KEY (repo, number)
);
CREATE TABLE IF NOT EXISTS commits (
  repo TEXT, pr INTEGER, oid TEXT, committed_at TEXT,
  PRIMARY KEY (repo, pr, oid)
);
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY, repo TEXT, pr INTEGER, path TEXT, line INTEGER, original_line INTEGER,
  is_resolved INTEGER, is_outdated INTEGER, resolved_by TEXT
);
CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY, repo TEXT, pr INTEGER, thread_id TEXT, author TEXT, body TEXT,
  created_at TEXT, commit_oid TEXT, original_commit_oid TEXT, reply_to INTEGER, url TEXT
);
CREATE TABLE IF NOT EXISTS pr_comments (
  id TEXT PRIMARY KEY, repo TEXT, pr INTEGER, author TEXT, body TEXT, created_at TEXT, kind TEXT
);
CREATE TABLE IF NOT EXISTS findings (
  comment_id INTEGER PRIMARY KEY, repo TEXT, pr INTEGER, thread_id TEXT,
  reviewer TEXT, format TEXT, severity TEXT, category TEXT, effort TEXT,
  title TEXT, description TEXT, fix_instruction TEXT, addressed_commit TEXT,
  path TEXT, line INTEGER, created_at TEXT
);
CREATE TABLE IF NOT EXISTS outcomes (
  comment_id INTEGER PRIMARY KEY, repo TEXT, outcome TEXT, source TEXT, confidence REAL, evidence TEXT
);
CREATE TABLE IF NOT EXISTS patterns (
  repo TEXT, id TEXT, name TEXT, definition TEXT,
  PRIMARY KEY (repo, id)
);
CREATE TABLE IF NOT EXISTS assignments (
  comment_id INTEGER PRIMARY KEY, repo TEXT, pattern_id TEXT, probability REAL
);
CREATE TABLE IF NOT EXISTS proposals (
  repo TEXT, pattern_id TEXT, coverage TEXT, covering_rule TEXT, rule TEXT, target TEXT, evidence TEXT,
  PRIMARY KEY (repo, pattern_id)
);
CREATE TABLE IF NOT EXISTS rule_events (
  repo TEXT, commit_oid TEXT, committed_at TEXT, file TEXT, pattern_id TEXT, probability REAL,
  PRIMARY KEY (repo, commit_oid, file, pattern_id)
);
CREATE TABLE IF NOT EXISTS spend (
  at TEXT, provider TEXT, input_tokens INTEGER, usd REAL
);
`;

export function openDb(path = join(HOME, "burrow.db")): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 30000;");
  db.exec(SCHEMA);
  // Databases created before resolved_by existed keep their old threads table under CREATE IF NOT EXISTS.
  const cols = db.prepare("PRAGMA table_info(threads)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "resolved_by")) db.exec("ALTER TABLE threads ADD COLUMN resolved_by TEXT");
  return db;
}

// An SQL condition and its params limiting `column` to the selected reviewers; none selected means all.
export function reviewerIn(column: string, reviewers: Reviewer[] = []): [string, string[]] {
  return reviewers.length ? [`${column} IN (${reviewers.map(() => "?").join(", ")})`, reviewers] : ["1 = 1", []];
}

export function outDir(repo: string): string {
  const dir = join(HOME, "out", repo.replace("/", "__"));
  mkdirSync(dir, { recursive: true });
  return dir;
}
