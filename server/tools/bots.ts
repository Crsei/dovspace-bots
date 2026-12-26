import { z } from "zod";
import { ASKED_BY_LABEL } from "../../shared/handoff";
import { CodingDecision } from "../../shared/coding";
import { defineTool } from "./types";

const AskInput = z.object({
  bot: z.string().trim().min(1).max(120).describe("The other bot's name or id."),
  message: z.string().trim().min(1).max(20_000).describe("A self-contained request the other bot can act on."),
  chat_id: z.string().trim().min(1).max(200).optional().describe("Continue a chat this bot started with ask_bot."),
  wait: z.boolean().optional().describe("Wait up to about 45 seconds for the answer (the default)."),
  notify: z.boolean().optional().describe("Update this chat when the other bot finishes (default true)."),
});

const CheckInput = z.object({
  chat_id: z.string().trim().min(1).max(200).describe("A chat id from ask_bot or one of your own chats."),
  wait: z.boolean().optional().describe("If it is still working, wait up to about 45 seconds."),
});

export const botTools = [
  defineTool({
    name: "suggest_coding_work",
    description: "For a new repository task use propose_coding. For more requirements on the same work use continue. For progress or stopping use status or stop. Always leave both refs null. Suggestions only. No execution, authorization, cancellation or PM changes.",
    input: CodingDecision,
    available: caller => !!caller.suggestCoding && caller.bot.codingSuggestions !== false,
    async run(decision, caller) {
      if (!caller.suggestCoding || caller.bot.codingSuggestions === false) throw new Error("Coding suggestions unavailable.");
      const state = await caller.suggestCoding(decision);
      return state === "suggested" ? "Suggestion recorded. Await user confirmation in Bots. No session was started."
        : state === "followup" ? "Follow-up suggested for the existing coding session. Await confirmation on this message. Nothing sent yet."
        : state.startsWith("status:") ? "Verified work status: " + state.slice(7) + ". Refer to the work card for evidence. Do not infer acceptance."
        : state === "stop" ? "NO stop request has been submitted. Reply in the user’s language: 请在原工作卡点击「停止工作」，目前尚未发送停止请求。Do not say 已提交 or 已停止."
        : "No handoff. Ask the user to clarify or use the existing work card.";
    },
  }),
  defineTool({
    name: "list_bots",
    description:
      "List eligible teammates and only the PM scope shared with this conversation. For an assistant on several teams, open a team room to delegate.",
    input: z.object({}),
    async run(_args, caller) {
      const targets = await caller.handoffs.targets(caller.bot, caller.agentId);
      if (targets.length === 0) return "There are no other bots this bot may ask.";
      return targets
        .map((bot) => {
          const scope = bot.pm.projectIds.join(", ") || "workspace reads only";
          const about = [bot.title, bot.description].filter((part) => part.trim()).join(" — ");
          return `- ${bot.name} (id: ${bot.id}) · PM ${bot.pm.workspaceId ?? "unset"} · ${scope} · ${caller.localPm ? "direct local writes" : bot.writeMode}${about ? `: ${about}` : ""}`;
        })
        .join("\n");
    },
  }),
  defineTool({
    name: "ask_bot",
    description:
      "Ask another bot for help. It uses the current PM write policy and shared scope. The user may need to approve the request before it is sent. A bot answering a handoff cannot delegate again.",
    input: AskInput,
    available: (caller) => caller.bot.contactBots !== "off",
    async run(args, caller) {
      if ((await caller.host.chatOf(caller.agentId))?.labels[ASKED_BY_LABEL]) {
        throw new Error("A bot answering a handoff cannot delegate again.");
      }
      const targets = await caller.handoffs.targets(caller.bot, caller.agentId);
      const wanted = args.bot.trim();
      const exact = targets.find((bot) => bot.id === wanted);
      const named = targets.filter((bot) => bot.name.trim().toLowerCase() === wanted.toLowerCase());
      if (!exact && named.length > 1) {
        throw new Error(`More than one bot is called "${wanted}". Use one of their ids: ${named.map((bot) => bot.id).join(", ")}.`);
      }
      const target = exact ?? named[0];
      if (!target) {
        throw new Error(targets.length ? `No teammate called "${wanted}". Ask one of: ${targets.map((bot) => bot.name).join(", ")}.` : "There are no bots this bot may ask.");
      }
      const result = await caller.handoffs.start({
        caller: { bot: caller.bot, agentId: caller.agentId, scope: caller.scope },
        target,
        message: args.message,
        wait: args.wait ?? true,
        notify: args.notify ?? true,
        ...(args.chat_id ? { chatId: args.chat_id } : {}),
      });
      return result.text;
    },
  }),
  defineTool({
    name: "check_chat",
    description:
      "Check a chat this bot started with ask_bot, or one of its own chats: whether it is still working and its latest answer.",
    input: CheckInput,
    async run(args, caller) {
      const result = await caller.handoffs.check(
        { bot: caller.bot, agentId: caller.agentId },
        args.chat_id,
        args.wait ?? false,
      );
      return result.text;
    },
  }),
];
