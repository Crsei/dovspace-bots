import type { Payload, Source, SourceMessage } from "../agent-sources";
import { effort, type Fields, label, modelName, object, publicText, timestamp, type Warnings } from "./privacy";

const runtimeInput = /^(?:# AGENTS\.md instructions\b|<[^>\s]+(?:\s|>)|\[Request interrupted by user|This session is being continued from a previous conversation|Base directory for this skill:)/i;

function visibleText(content: unknown, role: SourceMessage["role"], warnings: Warnings): string {
  const pieces: string[] = [];
  for (const part of Array.isArray(content) ? content : [content]) {
    const block = object(part) ? part : null;
    if (block && (block.hidden || block.isHidden || block.isMeta || block.channel === "analysis"
      || (block.type !== "text" && block.type !== (role === "user" ? "input_text" : "output_text")))) continue;
    const text = block ? block.text : part;
    if (typeof text !== "string" || (role === "user" && runtimeInput.test(text.trimStart()))) continue;
    pieces.push(text);
  }
  return publicText(pieces.join("\n"), warnings);
}

export function history(source: Source, input: unknown, warnings: Warnings): Payload | null {
  let title = "";
  let project = "";
  let model: string | undefined;
  let thinkingOptionId: string | undefined;
  let charactersLeft = 4_000_000;
  const messages: SourceMessage[] = [];
  let records = 0;
  let sidechain = false;
  let previousOrigin: "event" | "response" | undefined;

  function append(role: unknown, content: unknown, at: unknown, origin?: "event" | "response") {
    if (role !== "user" && role !== "assistant") return;
    let text = visibleText(content, role, warnings);
    if (!text) return;
    const previous = messages.at(-1);
    // Codex logs each utterance twice, in either order. Same-channel repetitions are real messages.
    if (origin && previousOrigin && previousOrigin !== origin && previous?.role === role && previous.text === text) {
      previousOrigin = undefined;
      return;
    }
    previousOrigin = origin;
    const limit = Math.min(100_000, charactersLeft);
    if (text.length > limit) {
      text = text.slice(0, limit);
      warnings.add("limited");
    }
    charactersLeft -= text.length;
    messages.push({ role, text, at: timestamp(at) });
  }

  function frame(row: Fields) {
    if (row.isSidechain || row.isMeta || row.isCompactSummary || row.isApiErrorMessage || row.hidden || row.isHidden
      || row.toolUseResult || row.channel === "analysis" || row.channel === "reasoning") return;
    if (!project && typeof row.cwd === "string") project = label(row.cwd.split(/[\\/]/).filter(Boolean).at(-1), warnings, 48);
    const at = row.timestamp ?? row.createdAt ?? row.created_at ?? row.createTime ?? row.time ?? row.at;
    const data = row.payload;
    if (source === "codex" && object(data)) {
      if (row.type === "session_meta") {
        if (data.parent_thread_id || data.parentThreadId || (object(data.source) && data.source.subagent)) sidechain = true;
        if (typeof data.cwd === "string") project = label(data.cwd.split(/[\\/]/).filter(Boolean).at(-1), warnings, 48);
      } else if (row.type === "turn_context") {
        model = modelName(data.model) ?? model;
        thinkingOptionId = effort(data.effort ?? data.reasoning_effort) ?? thinkingOptionId;
      } else if (row.type === "response_item" && data.type === "message" && data.channel !== "analysis"
        && (!data.recipient || data.recipient === "all") && !data.hidden && !data.isMeta) {
        append(data.role, data.content, at, "response");
      } else if (row.type === "event_msg") {
        if (data.hidden || data.isMeta || data.isHidden || data.channel === "analysis") return;
        if (data.type === "user_message") append("user", data.message, at, "event");
        if (data.type === "agent_message") append("assistant", data.message, at, "event");
        if (data.type === "thread_rolled_back" && typeof data.num_turns === "number") {
          let remaining = data.num_turns;
          while (messages.length && remaining > 0) {
            const removed = messages.pop()!;
            if (removed.role === "user") remaining--;
            charactersLeft += removed.text.length;
          }
          previousOrigin = undefined;
        }
      }
      return;
    }
    if (source === "claude") {
      if (row.type === "custom-title") title = label(row.customTitle, warnings);
      if (row.type === "ai-title" && !title) title = label(row.aiTitle, warnings);
      if (row.type === "attachment" && object(row.attachment)) {
        const queued = row.attachment;
        if (queued.type === "queued_command" && queued.commandMode === "prompt" && !queued.isMeta) append("user", queued.prompt, at);
        return;
      }
      if ((row.type === "user" || row.type === "assistant") && object(row.message)) {
        const message = row.message;
        if (message.model === "<synthetic>" || message.isMeta || message.hidden || message.channel === "analysis"
          || (message.role && message.role !== row.type)) return;
        if (row.type === "assistant") model = modelName(message.model) ?? model;
        append(row.type, message.content, at);
        return;
      }
    }
    if (source === "opencode" && object(row.info) && Array.isArray(row.parts)) {
      const info = row.info;
      if (info.hidden || info.isMeta || info.isSidechain || info.channel === "analysis" || info.error || info.summary) return;
      if (info.role === "assistant") model = modelName(info.modelID) ?? model;
      append(info.role, row.parts.filter(part => object(part) && !part.synthetic && !part.ignored && part.type === "text"),
        object(info.time) ? info.time.created : at);
      return;
    }
    if (source === "cursor" && object(row.message) && (row.role === "user" || row.role === "assistant")) {
      const m = row.message;
      if (!m.isMeta && !m.hidden && !m.isHidden && !m.isSidechain && !m.channel && (!m.role || row.role === m.role)) {
        append(row.role, m.content, at);
      }
      return;
    }
    // Exported conversations: do not recursively search logs or tool arguments for chat-shaped objects.
    if (row.type !== undefined && row.type !== "message" && row.type !== "text" && row.type !== "user" && row.type !== "assistant") return;
    const role = row.role ?? row.sender ?? row.type;
    if ((row.type === "user" || row.type === "assistant") && row.type !== role) return;
    const content = row.content ?? row.text ?? row.parts ?? row.message;
    append(role === "human" ? "user" : role === "ai" || role === "bot" ? "assistant" : role,
      content, at);
  }

  function consume(entry: unknown) {
    if (sidechain) return false;
    if (messages.length >= 10_000 || charactersLeft === 0 || records >= 200_000) {
      warnings.add("limited");
      return false;
    }
    if (object(entry)) {
      records++;
      frame(entry);
    } else warnings.add("partial");
    return true;
  }

  if (typeof input === "string") {
    // Iterate by offsets: a corrupt file can contain millions of tiny lines.
    for (let start = 0; start < input.length;) {
      const end = input.indexOf("\n", start);
      const line = input.slice(start, end === -1 ? input.length : end).trim();
      start = end === -1 ? input.length : end + 1;
      if (!line) continue;
      if (line.length > 4_000_000 || line[0] !== "{") {
        warnings.add("partial");
        continue;
      }
      let entry: unknown;
      try { entry = JSON.parse(line); } catch { warnings.add("partial"); continue; }
      if (!consume(entry)) break;
    }
    if (!records && input.trim()) throw new Error("Invalid export");
  } else {
    let entries = input;
    if (object(input)) {
      if (input.isMeta || input.isHidden || input.hidden || input.isSidechain) return null;
      if (input.role || (input.type && input.type !== "conversation" && input.type !== "chat")) {
        entries = [input];
      } else {
        const envelope = object(input.conversation) ? input.conversation : object(input.data) ? input.data : input;
        if (envelope.isMeta || envelope.hidden || envelope.isHidden || envelope.isSidechain) return null;
        entries = envelope.messages ?? envelope.messageList ?? envelope.history ?? (Array.isArray(input.data) ? input.data : [input]);
        const info = source === "opencode" && object(input.info) ? input.info : null;
        title = label(envelope.title ?? input.title ?? info?.title, warnings);
        if (source === "cursor" && envelope.activeBranchMessageIds !== undefined) {
          if (!Array.isArray(envelope.activeBranchMessageIds) || !Array.isArray(entries)) return null;
          const ids = new Set(envelope.activeBranchMessageIds.filter(id => typeof id === "string"));
          entries = entries.filter(row => object(row) && typeof row.id === "string" && ids.has(row.id));
        }
      }
    }
    if (Array.isArray(entries)) for (const entry of entries) if (!consume(entry)) break;
  }
  if (!messages.length || sidechain) return null;
  return {
    kind: "history", title: title || label(messages.find(m => m.role === "user")?.text ?? messages[0].text, warnings),
    subtitle: [project, model].filter(Boolean).join(" · ").slice(0, 120), messages, model, thinkingOptionId,
  };
}
