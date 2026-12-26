import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { PaseoApi } from "../server/host";
import { readCodeEvidence, type CodeCheckpoint } from "../server/code-evidence";

let dir: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
const profile = {
  role: "code-changes" as const,
  repository: "someone/demo",
  login: "someone",
  workspaceId: "w",
  threshold: 3,
};
const paseo = {
  workspaces: { ref: () => ({ refresh: async () => ({ id: "w", workspaceDirectory: dir }) }) },
} as unknown as PaseoApi;
const review = (previous?: CodeCheckpoint) =>
  readCodeEvidence({ profile, paseo, previous, now: new Date(), prompt: "Review changes" });
const write = (file: string, data: string) => writeFile(join(dir, file), data);
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "code-review-")));
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/someone/demo.git");
  await write("a.ts", "export const a = 1;\n");
  git("add", "a.ts");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

it("counts the net staged, unstaged and new code once, only above threshold, then resumes at the accepted snapshot", async () => {
  await write("a.ts", "export const a = 2;\n");
  git("add", "a.ts");
  await write("a.ts", "export const a = 3;\nexport const b = 4;\n");
  await write("README.md", "more\n".repeat(500));
  await mkdir(join(dir, "dist"));
  await write("dist/bundle.js", "old\n".repeat(500));
  expect((await review()).skip).toBe("unchanged");
  await write("new.ts", "export function newCapability() { return 'do not export raw secrets' }\n");
  const result = await review();
  expect(result.skip).toBeUndefined();
  expect(result.changes).toEqual({ added: 3, deleted: 1, files: 2 });
  expect(result.data).toContain("newCapability");
  expect(JSON.stringify(result)).not.toContain("do not export raw secrets");
  expect((await review()).changes).toEqual(result.changes);
  expect((await review(result.checkpoint)).skip).toBe("unchanged");
  git("add", "a.ts", "new.ts");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "feat: already reviewed",
  );
  expect((await review(result.checkpoint)).skip).toBe("unchanged");
  await write(
    "new.ts",
    "export const first = 1;\nexport const second = 2;\nexport const third = 3;\n",
  );
  expect((await review(result.checkpoint)).changes).toEqual({ added: 3, deleted: 1, files: 1 });
});

it("detects a clean checkout with new commits between scans and refuses a different origin", async () => {
  const first = await review();
  expect(first.skip).toBe("unchanged");
  expect(first.checkpoint).toBeTruthy();
  await write("b.ts", "export const b = 1;\n".repeat(4));
  git("add", "b.ts");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "feat: example",
  );
  expect((await review(first.checkpoint)).changes?.added).toBe(4);
  git("remote", "set-url", "origin", "https://github.com/other/repo.git");
  await expect(review(first.checkpoint)).rejects.toThrow(/match/);
});
