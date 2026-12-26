import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { link, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pluginDataPath } from "./bot-home";
import { ensureRealDirectory, readRegularText } from "./files";

const PROOF = "dovspace-bots.agent-origin.v1";
const hex = /^[0-9a-f]{64}$/;
let identity: Promise<string> | undefined;

function loadIdentity(): Promise<string> {
  return identity ??= (async () => {
    const directory = join(pluginDataPath(), "composio");
    await ensureRealDirectory(pluginDataPath(), directory);
    const path = join(directory, "identity");
    let saved = await readRegularText(path, 64);
    if (saved === null) {
      const generated = randomBytes(32).toString("hex");
      const temporary = join(directory, `.identity-${randomBytes(16).toString("hex")}`);
      await writeFile(temporary, generated, { mode: 0o600, flag: "wx" });
      try {
        await link(temporary, path);
        saved = generated;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        saved = await readRegularText(path, 64);
      } finally {
        await rm(temporary, { force: true });
      }
    }
    if (!saved || !hex.test(saved)) throw new Error("The bot agent identity could not be verified.");
    return saved;
  })().catch((error: unknown) => { identity = undefined; throw error; });
}

export async function composioUserId(): Promise<string> {
  return `dovspace-bots-${createHash("sha256").update(await loadIdentity()).digest("hex").slice(0, 32)}`;
}

async function proof(agentId: string, workspaceId: string, botId: string): Promise<string> {
  return createHmac("sha256", await loadIdentity()).update(JSON.stringify([agentId, workspaceId, botId])).digest("hex");
}

export async function composioAgentMetadata(agentId: string, workspaceId: string, botId: string): Promise<Record<string, string>> {
  return { [PROOF]: await proof(agentId, workspaceId, botId) };
}

export async function verifyBotAgent(agentId: string, workspaceId: string | null, botId: string, metadata: Record<string, unknown>): Promise<boolean> {
  const value = metadata[PROOF];
  if (!workspaceId || typeof value !== "string" || !hex.test(value)) return false;
  return timingSafeEqual(Buffer.from(value, "hex"), Buffer.from(await proof(agentId, workspaceId, botId), "hex"));
}
