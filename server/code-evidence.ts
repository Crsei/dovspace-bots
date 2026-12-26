import type { PaseoApi } from "./host";
import { gitSource } from "./code-source";
import { readCodeChanges, type ChangeCounts } from "./code-changes";
import { z } from "zod";
import { foldText, redactSecrets } from "../shared/activity";
import type { Bot } from "../shared/bot";
import { isReport, reportWindow, type PersonalCode } from "../shared/code-profile";
import { clipText } from "../shared/prompt";
import { digest, selectedNumber, sha, type CodeEvent } from "./code-events";

const actor = z.object({ login: z.string() }).nullable();
const entity = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  user: actor,
  state: z.string(),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
  body: z.string().nullish(),
});
const pull = entity.extend({
  draft: z.boolean(),
  merged_at: z.iso.datetime().nullable(),
  head: z.object({ sha, ref: z.string() }),
  requested_reviewers: z.array(actor).optional(),
});
const issue = entity.extend({
  pull_request: z.unknown().optional(),
  assignees: z.array(actor),
  labels: z.array(z.object({ name: z.string() })),
});
const review = z.object({
  id: z.number(),
  user: actor,
  state: z.string(),
  submitted_at: z.iso.datetime().nullish(),
  commit_id: sha.nullish(),
  body: z.string().nullish(),
});
const comment = z.object({
  id: z.number(),
  user: actor,
  body: z.string(),
  commit_id: sha.optional(),
  path: z.string().optional(),
  line: z.number().nullish(),
});
const checks = z.object({
  total_count: z.number(),
  check_runs: z.array(
    z.object({
      id: z.number(),
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      head_sha: sha,
      output: z.object({ title: z.string().nullish(), summary: z.string().nullish() }).optional(),
    }),
  ),
});
const file = z.object({ filename: z.string(), patch: z.string().optional(), status: z.string() });
const commit = z.object({
  sha,
  author: actor,
  commit: z.object({ message: z.string(), author: z.object({ date: z.iso.datetime() }) }),
});
const brief = (s?: string | null, limit = 300) => foldText(redactSecrets(s ?? ""), limit);
async function localSnapshot(
  paseo: PaseoApi | undefined,
  id: string,
  repository: string,
  from: string,
  until: string,
) {
  const { git } = await gitSource(paseo, id, repository);
  const status = await git("status", "--porcelain=v1", "--branch", "--ignore-submodules=all");
  const log = await git(
    "log",
    "--no-show-signature",
    "-51",
    "--format=%h %cI %s",
    "--since=" + from,
    "--until=" + until,
  );
  return {
    snapshot: redactSecrets(status.trimEnd()).split("\n").slice(0, 151),
    commitsOnBranchOwnershipUnverified: log.trimEnd()
      ? log
          .trimEnd()
          .split("\n")
          .slice(0, 50)
          .map((s) => brief(s, 160))
      : [],
    truncated: status.trimEnd().split("\n").length > 151 || log.trimEnd().split("\n").length > 50,
  };
}

// Public GETs only. No automatic use of a host operator's account, PM token or delivery credentials.
export async function github(repository: string, path: string, signal: AbortSignal) {
  const response = await fetch("https://api.github.com/repos/" + repository + "/" + path, {
    signal,
    redirect: "error",
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!response.ok || !response.body) throw new Error("GitHub read failed.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0,
    body = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((bytes += value.byteLength) > 2_000_000) {
        await reader.cancel();
        throw new Error("GitHub response too large.");
      }
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(body + decoder.decode()) as unknown;
}

export interface CodeCheckpoint {
  baseline?: string;
  through: string;
  fingerprint: string;
}
export interface CodeReading {
  changes?: ChangeCounts;
  data: string;
  gaps: string[];
  checkpoint?: CodeCheckpoint;
  number?: number;
  head?: string;
  skip?: "stale" | "ineligible" | "unchanged";
}
export function codeScopeKey(bot: Bot) {
  if (bot.personalCode?.role === "code-changes") {
    const { repository, login, workspaceId } = bot.personalCode;
    return digest([bot.id, repository, login, workspaceId]);
  }
  return digest([bot.id, bot.personalCode, bot.execution, bot.soul]);
}

export async function readCodeEvidence(input: {
  profile: PersonalCode;
  prompt: string;
  now: Date;
  event?: CodeEvent;
  previous?: CodeCheckpoint;
  previousHead?: string;
  paseo?: PaseoApi;
  get?: typeof github;
}): Promise<CodeReading> {
  const { profile, prompt, event, now, previous, paseo, get = github } = input;
  const { repository, login, role } = profile;
  const gaps = new Set<string>();
  if (!repository || !login)
    return {
      data: "",
      gaps: ["No repository or login configured. Use only evidence supplied in this chat."],
    };
  if (role === "code-changes") return readCodeChanges(profile, paseo, previous, now);
  const n = isReport(role) ? undefined : (event?.number ?? selectedNumber(profile, prompt));
  if (!isReport(role) && !n)
    return { data: "", gaps: ["Provide one matching GitHub URL or #number in a new chat."] };
  const url = "https://github.com/" + repository;
  const mine = (user: z.infer<typeof actor>) => user?.login.toLowerCase() === login.toLowerCase();
  const range = reportWindow(role, now, previous?.through);
  const inWindow = (date?: string | null) =>
    !!date &&
    Date.parse(date) >= Date.parse(range.from) &&
    Date.parse(date) < Date.parse(range.until);
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 12_000);
  deadline.unref();
  const { signal } = controller;
  const facts: Record<string, unknown> = {};
  let budget = 32;
  const read = async <T>(source: string, path: string, schema: z.ZodType<T>) => {
    try {
      if (--budget < 0) throw new Error();
      return schema.parse(await get(repository, path, signal));
    } catch {
      gaps.add(source);
      return undefined;
    }
  };
  const pages = async <T>(
    source: string,
    path: string,
    schema: z.ZodType<T>,
    stop?: (last: T) => boolean,
  ) => {
    const rows: T[] = [];
    for (let page = 1; page <= 5; page++) {
      const batch = await read(
        source,
        path + (path.includes("?") ? "&" : "?") + "per_page=50&page=" + page,
        z.array(schema),
      );
      if (!batch) break;
      rows.push(...batch);
      if (batch.length < 50 || stop?.(batch[batch.length - 1])) break;
      if (page === 5) gaps.add(source + " (truncated)");
    }
    return rows;
  };
  const checksFor = async (head: string) => {
    const result = await read("CI", "commits/" + head + "/check-runs?per_page=100", checks);
    if (result && result.total_count > result.check_runs.length) gaps.add("CI (truncated)");
    return result?.check_runs
      .filter((c) => c.head_sha === head)
      .map((c) => ({
        id: c.id,
        head: c.head_sha,
        name: brief(c.name),
        status: c.status,
        conclusion: c.conclusion,
        detail:
          c.conclusion === "failure" ? brief(c.output?.title || c.output?.summary) : undefined,
        url: url + "/runs/" + c.id,
      }));
  };
  const pullInfo = (p: z.infer<typeof pull>) => ({
    url: url + "/pull/" + p.number,
    title: brief(p.title),
    author: p.user?.login,
    state: p.state,
    opened: p.created_at,
    merged: p.merged_at,
    draft: p.draft,
    head: p.head.sha,
    branch: brief(p.head.ref),
    reviewRequested: p.requested_reviewers?.some(mine),
  });
  const reviewsFor = async (id: number) =>
    (await pages("reviews", "pulls/" + id + "/reviews", review)).map((r) => ({
      url: url + "/pull/" + id + "#pullrequestreview-" + r.id,
      id: r.id,
      author: r.user?.login,
      state: r.state,
      submitted: r.submitted_at,
      head: r.commit_id,
      text: brief(r.body),
    }));
  const issueInfo = (i: z.infer<typeof issue>) => ({
    url: url + "/issues/" + i.number,
    title: brief(i.title),
    state: i.state,
    updated: i.updated_at,
    assignees: i.assignees.map((a) => a?.login),
    labels: i.labels.map((l) => brief(l.name)),
  });
  const ignored = (skip: "stale" | "ineligible"): CodeReading => ({ data: "", gaps: [], skip });
  let head: string | undefined;

  async function collectReport() {
    const morning = role === "code-morning";
    const [prs, issues, commits, local] = await Promise.all([
      pages(
        "PRs",
        "pulls?state=" + (morning ? "open" : "all") + "&sort=updated&direction=desc",
        pull,
        (p) => !morning && Date.parse(p.updated_at) < Date.parse(range.from),
      ),
      morning ? pages("assigned issues", "issues?state=open&assignee=" + login, issue) : [],
      morning
        ? []
        : pages(
            "commits",
            // GitHub's author query can omit freshly rewritten history. Check the linked login per returned SHA.
            "commits?since=" + range.from + "&until=" + range.until,
            commit,
          ),
      !morning && profile.workspaceId
        ? localSnapshot(paseo, profile.workspaceId, repository, range.from, range.until).catch(
            () => {
              gaps.add("local Git");
            },
          )
        : undefined,
    ]);
    if (morning) {
      facts.coverage =
        "Current open backlog including older items. Non-draft PRs owned by or requesting review from the bound login, plus assigned open issues. The time range is for new activity only.";
      facts.issues = issues.filter((i) => !i.pull_request && i.assignees.some(mine)).map(issueInfo);
    } else {
      const authored = [
        ...new Map(
          commits
            .filter((c) => mine(c.author) && inWindow(c.commit.author.date))
            .map((c) => [c.sha, c]),
        ).values(),
      ];
      facts.githubAuthor = login;
      facts.confirmedPersonalCommitCount = authored.length;
      facts.commits = authored.map((c) => ({
        sha: c.sha.slice(0, 10),
        author: c.author?.login,
        date: c.commit.author.date,
        subject: brief(c.commit.message),
        url: url + "/commit/" + c.sha,
      }));
      if (local) {
        const [branch, ...files] = local.snapshot;
        facts.currentWorktree = {
          branch,
          modifiedOrStaged: files.filter((s) => !s.startsWith("??")).length,
          untrackedEntries: files.filter((s) => s.startsWith("??")).length,
          examples: files.slice(0, 8),
          countsTruncated: local.truncated,
          attribution:
            "Current snapshot only. Local modifications are neither dated work nor unpushed commits.",
          unmatchedBranchCommits: local.commitsOnBranchOwnershipUnverified.filter(
            (line) => !authored.some((c) => c.sha.startsWith(line.split(" ")[0])),
          ),
        };
      } else facts.currentWorktree = "Local snapshot unavailable";
      if (local?.truncated) gaps.add("local Git (truncated)");
    }
    const candidates = [...new Map(prs.map((p) => [p.number, p])).values()].filter((p) =>
      morning
        ? !p.draft && (mine(p.user) || p.requested_reviewers?.some(mine))
        : Date.parse(p.updated_at) >= Date.parse(range.from) &&
          Date.parse(p.created_at) < Date.parse(range.until),
    );
    if (candidates.length > 12) gaps.add("PR checks and reviews (truncated)");
    const results = await Promise.all(
      candidates.slice(0, 12).map(async (p) => {
        const owned = mine(p.user);
        const [reviews, ci] = await Promise.all([
          !morning || owned ? reviewsFor(p.number) : [],
          owned ? checksFor(p.head.sha) : undefined,
        ]);
        const personalReviews = reviews.filter(
          (r) => r.author?.toLowerCase() === login.toLowerCase() && inWindow(r.submitted),
        );
        if (
          !morning &&
          !personalReviews.length &&
          (!owned || !(inWindow(p.created_at) || inWindow(p.merged_at) || inWindow(p.updated_at)))
        )
          return null;
        const info = pullInfo(p);
        // Current state may include changes after a historical reporting period.
        return Object.assign(info, {
          ci,
          reviews: morning ? reviews : personalReviews,
          mergedInPeriod: !morning && inWindow(p.merged_at),
          openedInPeriod: !morning && inWindow(p.created_at),
        });
      }),
    );
    facts.pulls = results.filter(Boolean);
  }
  async function collectPull() {
    const path = "pulls/" + n;
    const p = await read("PR", path, pull);
    if (p) {
      if (!eligible(p)) return ignored("ineligible");
      if (event && p.head.sha !== event.sha) return ignored("stale");
      head = p.head.sha;
      const [ci, reviews, comments, files] = await Promise.all([
        checksFor(head),
        reviewsFor(p.number),
        pages("review comments", path + "/comments", comment),
        pages("diff", path + "/files", file),
      ]);
      function superseded() {
        if (
          event?.kind === "check" &&
          ci &&
          !ci.some(
            (c) =>
              c.id === event.id &&
              ["failure", "timed_out", "action_required"].includes(c.conclusion ?? ""),
          )
        )
          return true;
        if (
          event?.kind === "review" &&
          !gaps.has("reviews") &&
          !reviews.some(
            (r) => r.id === event.id && r.head === head && r.state === "CHANGES_REQUESTED",
          )
        )
          return true;
        if (
          event?.kind === "comment" &&
          !gaps.has("review comments") &&
          !comments.some((c) => c.id === event.id && c.commit_id === head)
        )
          return true;
        return false;
      }
      if (superseded()) return ignored("stale");
      facts.linkedIssues = await linkedIssues(p.body ?? "");
      const latest = await read("PR head recheck", path, pull);
      if (latest && (!eligible(latest) || latest.head.sha !== head)) return ignored("stale");
      facts.pr = {
        ...pullInfo(p),
        body: brief(p.body, 1200),
        ci,
        reviews,
      };
      facts.comments = comments.map((c) => ({
        id: c.id,
        author: c.user?.login,
        commit: c.commit_id,
        path: c.path,
        line: c.line,
        body: brief(c.body),
        url: url + "/pull/" + n + "#discussion_r" + c.id,
      }));
      if (input.previousHead && input.previousHead !== head) {
        const change = await read(
          "incremental diff",
          "compare/" + input.previousHead + "..." + head,
          z.object({ files: z.array(file) }),
        );
        if (change) facts.increment = { since: input.previousHead, files: change.files };
      }
      facts.files = files;
    }
  }
  function eligible(p: z.infer<typeof pull>) {
    return (
      p.number === n && p.state === "open" && !p.draft && (role !== "pr-follow" || mine(p.user))
    );
  }
  async function linkedIssues(text: string) {
    const links = new Set(
      [
        ...text.matchAll(/(?:^|\s)(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?)\s+#([1-9]\d{0,9})\b/gi),
      ].map((match) => match[1]),
    );
    if (links.size > 3) gaps.add("linked issues (truncated)");
    return Promise.all(
      [...links].slice(0, 3).map(async (id) => {
        const row = await read("linked issue #" + id, "issues/" + id, issue);
        if (!row || row.pull_request) return null;
        return { url: url + "/issues/" + id, title: brief(row.title), body: brief(row.body, 1400) };
      }),
    );
  }
  async function collectIssue() {
    const path = "issues/" + n;
    const i = await read("Issue", path, issue);
    if (i) {
      if (i.number !== n) return ignored("ineligible");
      if (i.state !== "open" || i.pull_request) return ignored("ineligible");
      if (
        role === "issue-fix" &&
        (!i.assignees.some(mine) || !i.labels.some((l) => l.name === "agent-fix"))
      )
        return ignored("ineligible");
      const [comments, open, recent] = await Promise.all([
        pages("comments", path + "/comments", comment),
        pages("open PRs", "pulls?state=open", pull),
        role === "issue-triage"
          ? read("recent issues", "issues?state=all&sort=updated&per_page=30", z.array(issue))
          : undefined,
      ]);
      facts.issue = { ...issueInfo(i), body: brief(i.body, 2400) };
      facts.comments = comments.map((c) => ({
        author: c.user?.login,
        text: brief(c.body, 600),
        url: url + "/issues/" + n + "#issuecomment-" + c.id,
      }));
      const reference = new RegExp("(?:#|/issues/)" + n + "(?![0-9])");
      facts.possibleOpenPRs = open
        .filter((p) => reference.test(p.title + "\n" + p.body))
        .map((p) => Object.assign(pullInfo(p), { referencesIssueNumber: i.number }));
      if (recent)
        facts.recentForDuplicateCheck = recent
          .filter((row) => !row.pull_request && row.number !== n)
          .map((row) => ({ title: brief(row.title), url: url + "/issues/" + row.number }));
      facts.assignment =
        "A maintainer's explicit handoff, occupied branches and in-flight work need independent confirmation. No execution authorized.";
    }
  }
  async function collect() {
    if (isReport(role)) return collectReport();
    if (role === "pr-review" || role === "pr-follow") return collectPull();
    return collectIssue();
  }
  const skipped = await collect().finally(() => clearTimeout(deadline));
  if (skipped) return skipped;
  const content = clipText(redactSecrets(JSON.stringify(facts)), 32_000);
  if (content.clipped) gaps.add("evidence (truncated)");
  const fingerprint = digest(content.text);
  const skip =
    role === "code-morning" && !gaps.size && previous?.fingerprint === fingerprint
      ? "unchanged"
      : undefined;
  return {
    data: (isReport(role) ? JSON.stringify(range) + " " : "") + content.text,
    gaps: [...gaps],
    number: n,
    head,
    skip,
    checkpoint: isReport(role) && !gaps.size ? { through: range.until, fingerprint } : undefined,
  };
}
