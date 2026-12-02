import { execFileSync } from "node:child_process";

type Fetch = typeof fetch;

export type Comment = {
  databaseId: number;
  author: { login: string } | null;
  body: string;
  createdAt: string;
  url: string;
  commit: { oid: string } | null;
  originalCommit: { oid: string } | null;
  replyTo: { databaseId: number } | null;
};

type Page<T> = { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: T[] };

export type Thread = {
  id: string;
  path: string;
  line: number | null;
  originalLine: number | null;
  isResolved: boolean;
  isOutdated: boolean;
  resolvedBy: { login: string } | null;
  comments: Page<Comment>;
};

export type Pr = {
  number: number;
  title: string;
  author: { login: string } | null;
  state: string;
  createdAt: string;
  mergedAt: string | null;
  updatedAt: string;
  baseRefOid: string;
  headRefOid: string;
  commits: Page<{ commit: { oid: string; committedDate: string } }>;
  reviewThreads: Page<Thread>;
  comments: Page<{ id: string; author: { login: string } | null; body: string; createdAt: string }>;
  reviews: Page<{ id: string; author: { login: string } | null; body: string; submittedAt: string | null }>;
};

const PAGE_INFO = "pageInfo { hasNextPage endCursor }";
const COMMENT = "databaseId author { login } body createdAt url commit { oid } originalCommit { oid } replyTo { databaseId }";
const COMMENTS = (after = "") => `comments(first: 100${after}) { ${PAGE_INFO} nodes { ${COMMENT} } }`;
const THREADS = (after = "") =>
  `reviewThreads(first: 50${after}) { ${PAGE_INFO} nodes { id path line originalLine isResolved isOutdated resolvedBy { login } ${COMMENTS()} } }`;
const COMMITS = (after = "") => `commits(first: 100${after}) { ${PAGE_INFO} nodes { commit { oid committedDate } } }`;
const PR_COMMENTS = (after = "") => `comments(first: 50${after}) { ${PAGE_INFO} nodes { id author { login } body createdAt } }`;
const REVIEWS = (after = "") => `reviews(first: 50${after}) { ${PAGE_INFO} nodes { id author { login } body submittedAt } }`;
const PR_FIELDS = `number title author { login } state createdAt mergedAt updatedAt baseRefOid headRefOid ${COMMITS()} ${THREADS()} ${PR_COMMENTS()} ${REVIEWS()}`;

// Bigger pages 502 on repos with thousands of threads.
const PRS_QUERY = `query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 10, after: $cursor, states: [OPEN, MERGED, CLOSED], orderBy: { field: UPDATED_AT, direction: DESC }) {
      ${PAGE_INFO} nodes { ${PR_FIELDS} }
    }
  }
}`;
const PR_MORE = (field: string) => `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { ${field} } }
}`;
const THREAD_COMMENTS = `query($id: ID!, $cursor: String) {
  node(id: $id) { ... on PullRequestReviewThread { ${COMMENTS(", after: $cursor")} } }
}`;

let token: string | undefined;
export function githubToken(): string {
  token ??= process.env.GITHUB_TOKEN || execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
  return token;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function graphql<T>(query: string, variables: object, fetchFn: Fetch = fetch): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchFn("https://api.github.com/graphql", {
      method: "POST",
      headers: { Authorization: `bearer ${githubToken()}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    const text = await res.text();
    let body: { data?: T; errors?: { type?: string; message: string }[] } = {};
    try {
      body = JSON.parse(text);
    } catch {}
    const rateLimited =
      res.status === 429 ||
      (res.status === 403 && /rate limit/i.test(text)) ||
      body.errors?.some((e) => e.type === "RATE_LIMITED" || /rate limit/i.test(e.message)) === true;
    const retryable = rateLimited || res.status === 502 || res.status === 503 || res.status === 504;
    if (retryable && attempt < 8) {
      const retryAfter = Number(res.headers.get("retry-after"));
      const reset = Number(res.headers.get("x-ratelimit-reset"));
      const wait = retryAfter
        ? retryAfter * 1000
        : rateLimited && reset
          ? Math.max(0, reset * 1000 - Date.now()) + 1000
          : Math.min(60_000, 1000 * 2 ** attempt);
      process.stderr.write(`GitHub ${rateLimited ? "rate limit" : res.status}; retrying in ${Math.ceil(wait / 1000)}s\n`);
      await sleep(wait);
      continue;
    }
    if (!res.ok) throw new Error(`GitHub GraphQL returned ${res.status}: ${text.slice(0, 300)}`);
    if (body.errors?.length) throw new Error(`GitHub GraphQL error: ${body.errors.map((e) => e.message).join("; ")}`);
    return body.data as T;
  }
}

async function drain<T>(page: Page<T>, next: (cursor: string) => Promise<Page<T>>): Promise<T[]> {
  const nodes = [...page.nodes];
  let info = page.pageInfo;
  while (info.hasNextPage && info.endCursor) {
    const more = await next(info.endCursor);
    nodes.push(...more.nodes);
    info = more.pageInfo;
  }
  return nodes;
}

// Yields pages of fully paginated PRs, newest update first, until `isUnchanged` says a PR
// has nothing new since the last collect.
export async function* fetchPrs(
  repo: string,
  isUnchanged: (number: number, updatedAt: string) => boolean,
  fetchFn: Fetch = fetch,
): AsyncGenerator<Pr[]> {
  const [owner, name] = repo.split("/");
  type PrMore = { repository: { pullRequest: Pr } };
  const more = (field: string, number: number, cursor: string) =>
    graphql<PrMore>(PR_MORE(field), { owner, name, number, cursor }, fetchFn).then((d) => d.repository.pullRequest);

  let cursor: string | null = null;
  for (;;) {
    const data: { repository: { pullRequests: Page<Pr> } } = await graphql(PRS_QUERY, { owner, name, cursor }, fetchFn);
    const page = data.repository.pullRequests;
    const out: Pr[] = [];
    let stop = false;
    for (const pr of page.nodes) {
      if (isUnchanged(pr.number, pr.updatedAt)) {
        stop = true;
        break;
      }
      pr.commits.nodes = await drain(pr.commits, (c) => more(COMMITS(", after: $cursor"), pr.number, c).then((p) => p.commits));
      pr.reviewThreads.nodes = await drain(pr.reviewThreads, (c) =>
        more(THREADS(", after: $cursor"), pr.number, c).then((p) => p.reviewThreads),
      );
      pr.comments.nodes = await drain(pr.comments, (c) => more(PR_COMMENTS(", after: $cursor"), pr.number, c).then((p) => p.comments));
      pr.reviews.nodes = await drain(pr.reviews, (c) => more(REVIEWS(", after: $cursor"), pr.number, c).then((p) => p.reviews));
      for (const t of pr.reviewThreads.nodes) {
        t.comments.nodes = await drain(t.comments, (c) =>
          graphql<{ node: Thread }>(THREAD_COMMENTS, { id: t.id, cursor: c }, fetchFn).then((d) => d.node.comments),
        );
      }
      out.push(pr);
    }
    if (out.length) yield out;
    if (stop || !page.pageInfo.hasNextPage) return;
    cursor = page.pageInfo.endCursor;
  }
}
