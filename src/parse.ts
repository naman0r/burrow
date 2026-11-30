import type { ParsedFinding, Reviewer } from "./types.ts";

export function reviewerOf(login: string): Reviewer | null {
  const name = login.replace(/\[bot\]$/, "");
  if (name === "coderabbitai") return "coderabbit";
  if (name === "chatgpt-codex-connector") return "codex";
  return null;
}

const SEVERITY = /^(Critical|Major|Minor|Trivial|Info)$/;
const EFFORT = /^(Quick win|Heavy lift|Low value|Poor tradeoff)$/;
const TIER = /Advanced Tier|Security Review/;
const INDICATOR = /^(Potential issue|Refactor suggestion|Nitpick|Verification agent)\b/;
const BOLD = /^\*\*[^\n]+\*\*$/;
const BOILERPLATE = /^(Treat finding text|Verify each finding|After applying the fix)/;

function plain(md: string): string {
  return md
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/\*\*|`/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Segments carry emoji or <picture> icons ahead of the label; what is left is the bare word.
function label(seg: string): string {
  return plain(seg)
    .replace(/^[_*\s]+|[_*\s]+$/g, "")
    .replace(/^[^\p{L}]+/u, "")
    .trim();
}

function fixInstruction(body: string): string | null {
  const block = body.match(/Prompt (?:for AI Agents|to fix issue)<\/summary>[\s\S]*?```[^\n]*\n([\s\S]*?)```/);
  if (!block) return null;
  const text = block[1]
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter((p) => p && !BOILERPLATE.test(p))
    .join("\n\n")
    .replace(/^Review comment at\s+\S+[^:]*:\s*/, "");
  // The legacy prompt opens with "In <path> around lines A - B, ..."; some list extra ranges, some drop the comma.
  const stripped = text.replace(/^In\s+\S+[^,:]{0,120}?(?:,\s*(?:and\s+)?[\d\s–-]+(?:\([^)]*\))?)*[,:]\s*/, "");
  const instruction = (
    stripped !== text ? stripped : text.replace(/^In\s+\S+\s+(?:at|around|between|on)\s+lines?\s+\d+(?:\s*(?:-|–|to|and)\s*\d+)?\s*/, "")
  ).trim();
  return instruction || null;
}

function addressedCommit(body: string): string | null {
  const m = body.match(/✅ Addressed in commits? ([0-9a-f]{7,40})(?: to ([0-9a-f]{7,40}))?/);
  return m ? (m[2] ?? m[1]) : null;
}

// Everything that is not the finding's own prose: hidden markers, collapsed blocks, code, and footers.
function clean(text: string): string {
  let prev = "";
  text = text.split(/<!-- This is an auto-generated|Useful\? React with/)[0].replace(/<!--[\s\S]*?-->/g, "").replace(/<\/?bold>/g, "**");
  // Strip innermost <details> first so nested blocks fall away whole.
  while (prev !== text) {
    prev = text;
    text = text.replace(/<details>(?:(?!<details>)[\s\S])*?<\/details>/g, "");
  }
  return text
    .replace(/```[\s\S]*?```/g, "")
    .replace(/^(\*\*(Reachability|Exploitability|CWE):\*\*|\[View Security blast radius\]|_Source:|✅|> Committable suggestion skipped|Also applies to:).*$/gm, "");
}

const description = (text: string) => plain(text).slice(0, 1200).trim();

function parseCodex(body: string): ParsedFinding | null {
  const m = body.match(/^\s*\*\*<sub><sub>!\[(P\d) Badge\][^\n]*?<\/sub><\/sub>\s*(.+?)\*\*\s*$/m);
  if (!m) return null;
  const title = plain(m[2]);
  if (!title) return null;
  return {
    format: "v1",
    severity: m[1],
    category: null,
    effort: null,
    title,
    description: description(clean(body.slice(body.indexOf(m[0]) + m[0].length))),
    fixInstruction: null,
    addressedCommit: null,
  };
}

function parseCodeRabbit(body: string): ParsedFinding | null {
  const lines = clean(body).split("\n");
  const at = lines.findIndex((l) => l.trim());
  const header = lines[at]?.trim() ?? "";
  const format = /^\*\*/.test(header) ? "v1" : /^_/.test(header) ? "legacy" : null;
  if (!format) return null;

  let severity: string | null = null;
  let effort: string | null = null;
  let category: string | null = null;
  const segs = header.split(/\s+[|·]\s+/);
  for (const seg of segs) {
    if (TIER.test(seg)) continue;
    const word = label(seg);
    if (SEVERITY.test(word)) severity = word;
    else if (EFFORT.test(word)) effort = word;
    else category ??= word.replace(/\s*\(.*\)$/, "");
  }
  if (segs.length < 2 && !INDICATOR.test(category ?? "")) return null;

  // Skip repeated indicator lines, then take the last of the leading bold lines: security findings put a bold vulnerability class ahead of the real title.
  let i = at + 1;
  while (i < lines.length && (!lines[i].trim() || /^_.*_$/.test(lines[i].trim()))) i++;
  let title = "";
  for (; i < lines.length && (!lines[i].trim() || BOLD.test(lines[i].trim())); i++) {
    if (lines[i].trim()) title = lines[i];
  }
  // Some titles share their line with the first sentence of the description.
  const lead = title ? null : lines[i]?.match(/^\s*\*\*(.+?)\*\*(.*)$/);
  if (lead) [title, lines[i]] = [lead[1], lead[2]];
  const rest = lines.slice(i).join("\n");
  // Verification-agent comments can leave the only bold title inside the collapsed analysis chain.
  title = plain(title || (body.slice(body.indexOf(header) + header.length).split("\n").find((l) => BOLD.test(l.trim())) ?? ""));
  if (!title) return null;

  return {
    format,
    severity,
    category,
    effort,
    title,
    description: description(rest),
    fixInstruction: fixInstruction(body),
    addressedCommit: addressedCommit(body),
  };
}

export function parseFinding(body: string, reviewer: Reviewer): ParsedFinding | null {
  return reviewer === "codex" ? parseCodex(body) : parseCodeRabbit(body);
}
