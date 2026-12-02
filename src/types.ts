export type Outcome = "fixed" | "disputed" | "deferred" | "ignored" | "superseded" | "unknown";

export const OUTCOMES: Outcome[] = ["fixed", "disputed", "deferred", "ignored", "superseded", "unknown"];

export type Reviewer =
  | "coderabbit" | "codex" | "greptile" | "cursor" | "gemini" | "copilot"
  | "graphite" | "claude" | "sourcery" | "qodo" | "ellipsis";

export type ParsedFinding = {
  format: "v1" | "legacy";
  severity: string | null;
  category: string | null;
  effort: string | null;
  title: string;
  description: string;
  fixInstruction: string | null;
  addressedCommit: string | null;
};

export type Finding = {
  comment_id: number;
  repo: string;
  pr: number;
  thread_id: string;
  reviewer: Reviewer;
  format: string;
  severity: string | null;
  category: string | null;
  effort: string | null;
  title: string;
  description: string;
  fix_instruction: string | null;
  addressed_commit: string | null;
  path: string | null;
  line: number | null;
  created_at: string;
};

export type Pattern = { id: string; name: string; definition: string };

export type PatternScore = Pattern & {
  findings: number;
  prs: number;
  firstSeen: string;
  lastSeen: string;
  majorShare: number;
  fixRate: number | null;
  topDirs: string[];
  rank: number;
};

export type Opts ={ jevCap: number; codexCap: number; top: number; reviewers?: Reviewer[] };
