import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { PaseoApi } from "./host";
import { activeExecutionWorkspace } from "../shared/execution-target";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Resolve a registered Git source for each read. It never becomes the model's execution directory. */
export async function gitSource(paseo: PaseoApi | undefined, id: string, repository: string) {
  const source = await paseo?.workspaces.ref(id).refresh();
  if (!source || source.id !== id || !activeExecutionWorkspace(source))
    throw new Error("Git source is unavailable.");
  const directory = source.workspaceDirectory;
  if (
    !isAbsolute(directory) ||
    (await realpath(directory)) !== directory ||
    /[/\\]plugin-data(?:[/\\]|$)/.test(directory)
  ) {
    throw new Error("Choose an active Git workspace.");
  }
  const git = async (...args: string[]) =>
    (
      await run(
        "git",
        [
          "--no-optional-locks",
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.untrackedCache=false",
          ...args,
        ],
        {
          cwd: directory,
          timeout: 3000,
          maxBuffer: 2_000_000,
          env: { PATH: process.env.PATH, GIT_TERMINAL_PROMPT: "0" },
        },
      )
    ).stdout;
  if ((await git("rev-parse", "--show-toplevel")).trimEnd() !== directory)
    throw new Error("Select the repository root.");
  const origin =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+)$/i
      .exec((await git("config", "--local", "--get", "remote.origin.url")).trimEnd())?.[1]
      .replace(/\.git$/i, "");
  if (origin?.toLowerCase() !== repository.toLowerCase())
    throw new Error("Workspace does not match the selected repository.");
  return { directory, git };
}
