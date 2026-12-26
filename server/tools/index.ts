import { z } from "zod";
import { pmTools } from "./pm";
import { routineTools } from "./routines";
import { botTools } from "./bots";
import { botSetupTools } from "./bot-setup";
import { skillTools } from "./skills";
import type { McpTool, NativeTool, ToolCaller } from "./types";

export const NATIVE_TOOLS: NativeTool[] = [...pmTools, ...routineTools, ...botTools, ...botSetupTools, ...skillTools];

export function inputSchemaOf(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _schema, ...rest } = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  return rest;
}

/** The native tools this chat may see, in MCP JSON-schema form. */
export function mcpNativeTools(caller: ToolCaller, allowed?: Readonly<Record<string, true>>): McpTool[] {
  const project = caller.scope.workspaceId || caller.scope.allWorkspaces;
  return NATIVE_TOOLS.filter((tool) => (!allowed || Object.hasOwn(allowed, tool.name))
    && (project || !pmTools.includes(tool) || tool.name === "show_card")
    && (!tool.available || tool.available(caller))).map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: inputSchemaOf(tool.input),
    validate(args: unknown) {
      const parsed = tool.input.safeParse(args);
      if (!parsed.success) {
        throw new Error(
          `Invalid ${tool.name} arguments: ${parsed.error.issues
            .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
            .join("; ")}`,
        );
      }
      return parsed.data;
    },
    run: (args, runCaller) => tool.run(args, runCaller),
  }));
}

export type { McpTool, ToolCaller } from "./types";
