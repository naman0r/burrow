import type { DatabaseSync } from "node:sqlite";

const ENDPOINT = "https://api.typesafe.ai/v1/systemone";
const MODEL = "jev-latest";
const USD_PER_INPUT_TOKEN = 0.042 / 1_000_000;
const CONCURRENCY = 8;

export type Question =
  | { type: "noul"; instructions: string }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] };

export type Answer =
  | { type: "noul"; noul: number }
  | { type: "choice"; choice: string; confidence: number; probabilities: Record<string, number> }
  | { type: "score"; score: number; confidence: number; probabilities: Record<string, number> };

export class BudgetExceeded extends Error {}

let capUsd = 3;
let spentUsd = 0;
let active = 0;
const waiting: (() => void)[] = [];
let spendDb: DatabaseSync | null = null;

export function setJevBudget(usd: number, db?: DatabaseSync) {
  capUsd = usd;
  spentUsd = 0;
  spendDb = db ?? null;
}

export function jevSpent() {
  return spentUsd;
}

// Review text is untrusted, so it only ever goes in `state`, never in instructions.
export async function decide(
  state: unknown,
  questions: Record<string, Question>,
): Promise<Record<string, Answer>> {
  const key = process.env.TYPESAFE_API_KEY;
  if (!key) throw new Error("TYPESAFE_API_KEY is not set. Put it in .env or the environment.");

  if (active >= CONCURRENCY) await new Promise<void>((r) => waiting.push(r));
  active++;
  try {
    // Checked after the queue, so callers that queued thousands of calls at once still stop at the cap.
    if (spentUsd >= capUsd) throw new BudgetExceeded(`Jev spend reached the $${capUsd} cap; rerun with a higher --jev-cap to continue.`);
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(ENDPOINT, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: MODEL, state, questions }),
      });
      if ((res.status === 429 || res.status >= 500) && attempt < 5) {
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
        continue;
      }
      if (!res.ok) throw new Error(`Jev returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const body = (await res.json()) as { answers: Record<string, Answer>; usage?: { input_tokens: number } };
      const tokens = body.usage?.input_tokens ?? 0;
      const usd = tokens * USD_PER_INPUT_TOKEN;
      spentUsd += usd;
      spendDb?.prepare("INSERT INTO spend VALUES (?, 'jev', ?, ?)").run(new Date().toISOString(), tokens, usd);
      return body.answers;
    }
  } finally {
    active--;
    waiting.shift()?.();
  }
}
