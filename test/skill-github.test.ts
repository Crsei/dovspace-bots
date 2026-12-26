import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { githubSkillLocation, importGitHubSkill } from "../server/skill-github";

const commit = "1".repeat(40);
const root = "2".repeat(40);
const tree = "3".repeat(40);
const content = "---\nname: Release notes\ndescription: Review the changelog\n---\n# Review\r\nCheck the release notes.\n";
const bytes = Buffer.from(content);
const blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
const path = "https://api.github.com/repos/acme/workflows";

function githubFixture({ mode = "100644", body = bytes }: { mode?: string; body?: Buffer } = {}) {
  const requests: string[] = [];
  const replies = new Map<string, unknown>([
    [`${path}/commits/main`, { sha: commit, commit: { tree: { sha: root } } }],
    [`${path}/git/trees/${root}`, { sha: root, truncated: false, tree: [{ path: "review", mode: "040000", type: "tree", sha: tree }] }],
    [`${path}/git/trees/${tree}`, { sha: tree, truncated: false, tree: [{ path: "SKILL.md", mode, type: "blob", sha: blob }] }],
    [`${path}/git/blobs/${blob}`, { sha: blob, size: body.length, encoding: "base64", content: body.toString("base64") }],
  ]);
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    requests.push(url);
    expect(new URL(url).origin).toBe("https://api.github.com");
    expect(init?.redirect).toBe("error");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(init?.headers).has("Authorization")).toBe(false);
    if (!replies.has(url)) throw new Error(`Unexpected request: ${url}`);
    return Response.json(replies.get(url));
  };
  return { fetcher, requests };
}

const location = { repo: "https://github.com/acme/workflows/blob/main/review/SKILL.md" };

describe("GitHub skill import", () => {
  it("loads one regular SKILL.md and preserves the exact verified bytes and provenance", async () => {
    const { fetcher, requests } = githubFixture();
    const result = await importGitHubSkill(location, fetcher);
    expect(result.source).toEqual({ kind: "github", repo: "acme/workflows", path: "review/SKILL.md", ref: "main", commit, blob });
    expect(result.draft).toEqual({ name: "Release notes", description: "Review the changelog", content });
    expect(requests.at(-1)).toBe(`${path}/git/blobs/${blob}`);
  });

  it("rejects links, submodules, and bytes that do not match the Git blob SHA", async () => {
    for (const mode of ["120000", "160000"]) {
      const { fetcher, requests } = githubFixture({ mode });
      await expect(importGitHubSkill(location, fetcher)).rejects.toThrow("must be a regular file");
      expect(requests.at(-1)).not.toContain("/git/blobs/");
    }
    const { fetcher } = githubFixture({ body: Buffer.from(content.replace("release notes.", "unreviewed content.")) });
    await expect(importGitHubSkill(location, fetcher)).rejects.toThrow("bytes do not match");
  });

  it("rejects escaped paths, credentials, alternate hosts, and non-HTTPS references before fetching", async () => {
    const { fetcher, requests } = githubFixture();
    const badSources = [
      "http://github.com/acme/workflows", "https://github.com@127.0.0.1/acme/workflows",
      "https://github.com.evil.invalid/acme/workflows", "https://acme@github.com/acme/workflows", "https://github.com:443/acme/workflows",
      "https://github.com/acme/workflows/blob/main/%2e%2e/SKILL.md", "https://github.com/acme/workflows/blob/main/a%2Fb/SKILL.md",
      "https://raw.githubusercontent.com/acme/workflows/main/%5cSKILL.md", "https://github.com/acme/workflows?download=1",
      "acme/workflows/../review/SKILL.md",
    ];
    for (const repo of badSources) await expect(importGitHubSkill({ repo }, fetcher)).rejects.toThrow("public GitHub");
    expect(requests).toEqual([]);
  });

  it("supports repository, folder, and trusted file links without using link-provided network destinations", () => {
    expect(githubSkillLocation({ repo: "Acme/Workflows" })).toEqual({ repo: "acme/workflows", path: "SKILL.md", ref: null });
    expect(githubSkillLocation({ repo: "https://github.com/Acme/Workflows/tree/main/a%20folder" })).toEqual({ repo: "acme/workflows", path: "a folder/SKILL.md", ref: "main" });
    expect(githubSkillLocation({ repo: "https://raw.githubusercontent.com/Acme/Workflows/team%2Fnotes/review/SKILL.md" }))
      .toEqual({ repo: "acme/workflows", path: "review/SKILL.md", ref: "team/notes" });
  });

  it("does not consume an oversized streamed response without Content-Length", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(1024 * 1024 + 1)); controller.close(); },
    });
    // Node accepts a web stream body; the React Native Response declaration doesn't.
    const fetcher: typeof fetch = async () => new Response(stream as unknown as ConstructorParameters<typeof Response>[0]);
    await expect(importGitHubSkill(location, fetcher)).rejects.toThrow("response is too large");
  });
});
