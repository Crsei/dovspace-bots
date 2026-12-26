export const DRAFT_LIMIT = 64_000;
export const START_LIMIT = 20_000;

/** Complete a slash prefix, or switch commands without consuming the body of an existing draft. */
export function applyDraftCommand(draft: string, command: string, limit: number): string | null {
  const body = command.startsWith(draft) ? "" : draft.replace(/^\s*\/(?:pm|learn(?:\s+skill)?)(?=\s|$) ?/, "");
  return command.length + 1 + body.length > limit ? null : `${command} ${body}`;
}

interface ComposerKey {
  key: string; isComposing?: boolean; keyCode?: number; repeat?: boolean;
  shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean;
}

/** React Native Web exposes the browser key event. Leave composition and modified keys to the editor. */
export function composerKeyAction(event: ComposerKey, hasSuggestion: boolean) {
  if (event.isComposing || event.keyCode === 229 || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return null;
  if (event.key === "Escape") return "dismiss";
  if (hasSuggestion && event.key === "ArrowUp") return "previous";
  if (hasSuggestion && event.key === "ArrowDown") return "next";
  if (event.key !== "Enter" && !(hasSuggestion && event.key === "Tab")) return null;
  return event.repeat ? "suppress" : hasSuggestion ? "pick" : "send";
}

/** Never truncate a draft or let a copied slash command become an instruction. */
export function appendChatDraft(draft: string, addition: string, limit: number): string | null {
  const separator = draft && !draft.endsWith("\n") ? "\n" : "";
  return draft.length + separator.length + addition.length > limit ? null : draft + separator + addition;
}

/** A quote preserves every line. A follow-up leaves room for the question even on long reports. */
export function quoteMessage(text: string, followUp?: string): string {
  if (!followUp) return `> ${text.replace(/\r\n?|\n/g, "\n> ")}\n\n`;
  const reply = text.trim();
  const excerpt = reply.slice(0, 240).replace(/\s+/g, " ");
  const context = reply.length > 240 ? `${excerpt.replace(/[\uD800-\uDBFF]$/, "")}…` : excerpt;
  return `> ${context}\n\n${followUp}`;
}
