import type { ParsedFinding, Reviewer } from "./types.ts";

const SEVERITY = /^(Critical|Major|Minor|Trivial|Info)$/;
const EFFORT = /^(Quick win|Heavy lift|Low value|Poor tradeoff)$/;
const TIER = /Advanced Tier|Security Review/;
const INDICATOR = /^(Potential issue|Refactor suggestion|Nitpick|Verification agent)\b/;
const BOLD = /^\*\*[^\n]+\*\*$/;
const BOILERPLATE = /^(Treat finding text|Verify each finding|After applying the fix)/;

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", quot: '"', amp: "&", "#x27": "'", "#39": "'" };

function plain(md: string): string {
  return md
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/&(lt|gt|quot|amp|#x27|#39);/g, (_, e: string) => ENTITIES[e])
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
  text = text
    .split(/<!-- This is an auto-generated|Useful\? React with|Note: If this suggestion doesn't match|\*Spotted by \[Graphite/)[0]
    .replace(/<i class=['"]graphite__hidden['"]>[\s\S]*?<\/i>/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\/?bold>/g, "**");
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

// Ends at the first sentence break or line break; the lookbehind keeps "e.g." from ending a sentence.
function firstSentence(text: string): string {
  return text.match(/^[\s\S]*?(?:(?<!\b(?:e\.g|i\.e|etc|vs))[.!?](?=\s+[\p{Lu}`"'(\[]|\s*$)|(?=\n)|$)/u)![0];
}

function finding(title: string, rest: string, f: Partial<ParsedFinding> = {}): ParsedFinding | null {
  title = plain(title);
  if (!title) return null;
  return {
    format: "v1",
    severity: null,
    category: null,
    effort: null,
    fixInstruction: null,
    addressedCommit: null,
    ...f,
    title,
    description: description(clean(rest)),
  };
}

// Bots without a title field: a leading bold span is the title, else the first sentence.
function prose(body: string, f: Partial<ParsedFinding> = {}): ParsedFinding | null {
  const text = clean(body).trim();
  const bold = text.match(/^\*\*([^*\n]+?)\*\*/);
  if (bold) return finding(bold[1], text.slice(bold[0].length), f);
  const flat = plain(text);
  const title = firstSentence(flat);
  return finding(title, flat.slice(title.length), f);
}

// The text of the fenced block inside a collapsed <details> whose summary matches.
function prompt(body: string, summary: string): string | null {
  return body.match(new RegExp(`${summary}[\\s\\S]*?</summary>[\\s\\S]*?(\`{3,}|~{3,})[^\\n]*\\n([\\s\\S]*?)\\1`))?.[2] ?? null;
}

const oneLine = (text: string | null | undefined) => (text && plain(text).replace(/\s+/g, " ").trim()) || null;

function parseCodex(body: string): ParsedFinding | null {
  const m = body.match(/^\s*\*\*<sub><sub>!\[(P\d) Badge\][^\n]*?<\/sub><\/sub>\s*(.+?)\*\*\s*$/m);
  if (!m) return null;
  return finding(m[2], body.slice(body.indexOf(m[0]) + m[0].length), {
    severity: m[1],
    category: body.includes("codex-security-review-finding") ? "Security" : null,
  });
}

function parseGreptile(body: string): ParsedFinding | null {
  const badges = [...body.matchAll(/<img[^>]*\balt="([^"]*)"[^>]*>/g)].map((m) => m[1]);
  const fix = prompt(body, "Prompt To Fix With AI")?.match(/Comment:\s*\n([\s\S]*?)(?:\n\s*How can I resolve this\?[\s\S]*)?$/)?.[1];
  return prose(body.replace(/<a [^>]*>\s*<img[^>]*>\s*<\/a>|<img[^>]*>/g, ""), {
    severity: badges.find((a) => /^P\d$/.test(a)) ?? null,
    category: badges.some((a) => /security/i.test(a)) ? "Security" : null,
    fixInstruction: oneLine(fix?.replace(/^\s*\*\*[^*\n]+\*\*\s*/, "")),
  });
}

function parseCursor(body: string): ParsedFinding | null {
  if (!body.includes("BUGBOT_BUG_ID:")) return null;
  const title = body.match(/^\s*###\s+(.+)$/m)?.[1] ?? "";
  const desc = body.match(/<!-- DESCRIPTION START -->([\s\S]*?)<!-- DESCRIPTION END -->/)?.[1] ?? "";
  return finding(title, desc, { severity: body.match(/\*\*(Low|Medium|High) Severity\*\*/)?.[1] ?? null });
}

const GEMINI_BADGE = /^\s*!\[(security-)?(critical|high|medium|low)\]\([^)]*\)/i;

function parseGemini(body: string): ParsedFinding | null {
  // Gemini's notices (errors, quota, unsupported files) come as a GitHub alert block, never with a severity badge.
  if (/^> \[!(WARNING|NOTE)\]\s*\n> (Gemini|You have reached)/m.test(body)) return null;
  const m = body.match(GEMINI_BADGE);
  const level = m?.[2].toLowerCase();
  return prose(body.replace(GEMINI_BADGE, ""), {
    severity: level ? level[0].toUpperCase() + level.slice(1) : null,
    category: m?.[1] ? "Security" : null,
  });
}

function parseGraphite(body: string): ParsedFinding | null {
  const rule = body.match(/custom rule:?\s*\[?([^\]\n)*]+)/i)?.[1].trim();
  return prose(body, { category: rule || null });
}

const CLAUDE_SEVERITY: Record<string, string> = { "🔴": "Important", "🟡": "Nit", "🟣": "Pre-existing" };

function parseClaude(body: string): ParsedFinding | null {
  const managed = body.match(/^\s*(🔴|🟡|🟣)\s*(?:nit\s*)?(?:\(optional\)|pre-existing, not blocking)?:?\s*(?:(Convention):\s*)?/u);
  if (managed) {
    const fix = plain(clean(body)).match(/\bFix: (.+)/)?.[1];
    return prose(body.slice(managed[0].length), {
      severity: CLAUDE_SEVERITY[managed[1]],
      category: managed[2] ?? null,
      fixInstruction: fix ? firstSentence(fix).trim() : null,
    });
  }
  // claude-code-action comments are free-form; the ones worth keeping open with a bold severity.
  const free = body.match(/^\s*\*\*(Low|Medium|High)\b\s*(?:\([^)]*\))?\s*[:—–-]?\s*([^*]*)\*\*/);
  if (!free) return null;
  const rest = body.slice(free[0].length);
  return free[2].trim() ? finding(free[2], rest, { severity: free[1] }) : prose(rest, { severity: free[1] });
}

function parseSourcery(body: string): ParsedFinding | null {
  const addressedCommit = body.match(/✅ Addressed in ([0-9a-f]{40})/)?.[1] ?? null;
  const current = body.match(/^\s*\*\*\S+\s+(\w+)\s+·\s+(.+?)\*\*\s*$/m);
  if (current) {
    // The prompt repeats the whole finding; its last paragraph is the fix.
    const fix = prompt(body, "Prompt for AI agents")
      ?.split(/\n\s*\n/)
      .filter((p) => p.trim() && !/^\s*Also at /.test(p))
      .at(-1);
    return finding(current[2], body.slice(body.indexOf(current[0]) + current[0].length), {
      severity: current[1],
      fixInstruction: oneLine(fix),
      addressedCommit,
    });
  }
  const legacy = body.match(/^\s*\*\*(\w+(?: \([^)]+\))?):\*\*\s*(.+)$/m);
  if (!legacy) return null;
  const f = finding(firstSentence(legacy[2]), body.slice(body.indexOf(legacy[0]) + legacy[0].length), {
    category: legacy[1],
    addressedCommit,
  });
  return f && { ...f, format: "legacy" };
}

function parseQodo(body: string): ParsedFinding | null {
  const m = body.match(/^\s*(?:<s>)?\d+\\\.\s+(.+?)(?:<\/s>)?((?:\s*<code>[^<]*<\/code>)*)\s*$/m);
  if (!m) return null;
  const level = body.match(/img\.shields\.io\/badge\/([A-Za-z_]+)-/)?.[1];
  const chips = [...m[2].matchAll(/<code>([^<]*)<\/code>/g)].map((c) => label(c[1]));
  return finding(m[1], body.slice(body.indexOf(m[0]) + m[0].length).replace(/\[Dismiss ↗\][^\n]*/, ""), {
    severity: level?.replace(/_/g, " ") ?? null,
    category: chips.join(" · ") || null,
    fixInstruction: oneLine(prompt(body, "Agent Prompt")?.match(/Recommended Fix\s*\n([\s\S]*)/)?.[1]),
  });
}

const PARSERS: Record<Reviewer, (body: string) => ParsedFinding | null> = {
  coderabbit: parseCodeRabbit,
  codex: parseCodex,
  greptile: parseGreptile,
  cursor: parseCursor,
  gemini: parseGemini,
  copilot: (body) => prose(body),
  graphite: parseGraphite,
  claude: parseClaude,
  sourcery: parseSourcery,
  qodo: parseQodo,
  ellipsis: (body) => prose(body),
};

export function parseFinding(body: string, reviewer: Reviewer): ParsedFinding | null {
  return PARSERS[reviewer](body);
}
