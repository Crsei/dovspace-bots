import { StringDecoder } from "node:string_decoder";
import { McpNotice } from "./mcp-network";

/** Buffer one legacy SSE event at a time; endpoint locations are never sent directly to a provider. */
export async function* mcpSseEvents(chunks: AsyncIterable<Buffer>, endpoint: (url: string) => string): AsyncGenerator<string> {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let lines: string[] = [];
  let size = 0;
  let skipLf = false;
  let first = true;
  for await (const chunk of chunks) {
    const text = decoder.write(chunk);
    if (!text) continue;
    let cursor = skipLf && text[0] === "\n" ? 1 : 0;
    skipLf = false;
    const newline = /\r\n|\r|\n/g;
    newline.lastIndex = cursor;
    let next: RegExpExecArray | null;
    while ((next = newline.exec(text))) {
      const line = pending + text.slice(cursor, next.index);
      cursor = newline.lastIndex;
      pending = "";
      if (next[0] === "\r" && cursor === text.length) skipLf = true;
      const current = first ? line.replace(/^\uFEFF/, "") : line;
      first = false;
      if (current) {
        size += Buffer.byteLength(current) + 1;
        if (size > 512 * 1024) throw new McpNotice("MCP SSE event is too large.");
        lines.push(current);
        // A standalone keepalive need not wait for a following blank line.
        if (lines.length === 1 && current.startsWith(":")) { yield `${current}\n`; lines = []; size = 0; }
        continue;
      }
      let event = "";
      const data: string[] = [];
      for (const field of lines) {
        if (field === "event" || field.startsWith("event:")) event = field.slice(6).replace(/^ /, "");
        if (field === "data" || field.startsWith("data:")) data.push(field.slice(5).replace(/^ /, ""));
      }
      if (event === "endpoint" && data.length > 0) {
        const url = endpoint(data.join("\n"));
        yield `${lines.filter((field) => field !== "data" && !field.startsWith("data:")).join("\n")}\ndata: ${url}\n\n`;
      } else yield `${lines.join("\n")}${lines.length ? "\n" : ""}\n`;
      lines = []; size = 0;
    }
    pending += text.slice(cursor);
    if (Buffer.byteLength(pending) + size > 512 * 1024) throw new McpNotice("MCP SSE event is too large.");
  }
}
