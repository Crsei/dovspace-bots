import type { TeamMessage } from "../shared/team-chat";
import type { WorkScope } from "../shared/work-scope";

/** Copy a single explicitly selected discussion. No thread, recipient or session data. */
export function feedbackQuote(scope: WorkScope, message: TeamMessage): string | undefined {
  const task = message.task?.id;
  if (!task || !message.discussionOnly || message.author.kind !== "host"
    || !/^[a-f0-9]{64}\.[1-9]\d*$/.test(message.id)
    || ![scope.workspaceId,scope.projectId,task].every(id => /^[a-zA-Z0-9_-]+$/.test(id))) return;
  // Quote literally so copied feedback cannot mention someone or embed a PM action.
  const excerpt = message.text.trim().split(/\r\n?|\n/).map(line =>
    "> " + line.replace(/([\\`*_[\]<>@!~|])/g, "\\$1")).join("\n");
  const quote = `Bots · ${scope.workspaceId}/${scope.projectId}/${task}/${message.id}\n${excerpt}`;
  return quote.length <= 16000 && message.text.trim() ? quote : undefined;
}
