import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { ToolObservationEvent } from "../../src/scheduler/orchestration/tool-observation.ts";

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function isNmgTool(name: string): boolean {
  return /^(?:nmg__|mcp__nmg|nmg_(?:search|get|remember|state|lab)$)/i.test(name);
}

function normalizeToolNameAndInput(
  name: string,
  args: Record<string, unknown>,
): { toolName: string; input: Record<string, unknown> } {
  if (name === "run_command") {
    return {
      toolName: "bash",
      input: { ...args, command: args.CommandLine ?? args.command },
    };
  }
  if (name === "write_to_file") {
    return {
      toolName: "write",
      input: { ...args, path: args.TargetFile ?? args.path ?? args.filePath },
    };
  }
  if (name === "replace_file_content" || name === "multi_replace_file_content") {
    return {
      toolName: "edit",
      input: { ...args, path: args.TargetFile ?? args.path ?? args.filePath },
    };
  }
  if (name === "grep_search") return { toolName: "grep", input: args };
  return { toolName: name, input: args };
}

export function normalizeAntigravityToolResult(
  payload: Record<string, unknown>,
): ToolObservationEvent | null {
  const toolCall = object(payload.toolCall);
  const name = typeof toolCall.name === "string" ? toolCall.name.trim() : "";
  if (!name || isNmgTool(name)) return null;
  const args = object(toolCall.args);
  const mapped = normalizeToolNameAndInput(name, args);
  const errorText = typeof payload.error === "string" ? payload.error : "";
  const isError = errorText.trim().length > 0;
  return {
    toolName: mapped.toolName,
    input: mapped.input,
    content: isError ? errorText : "",
    isError,
    outcomeKnown: true,
  };
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      const item = object(part);
      return typeof item.text === "string" ? item.text : "";
    })
    .filter(Boolean)
    .join("\n")
    .trim();
}

function extractAssistantText(row: Record<string, unknown>): string {
  if (row.role === "assistant") {
    return contentText(row.content ?? row.text);
  }
  const message = object(row.message);
  if (message.role === "assistant") {
    return contentText(message.content ?? message.text);
  }
  const payload = object(row.payload);
  if (row.type === "response_item" && payload.role === "assistant") {
    return contentText(payload.content ?? payload.text);
  }
  if (typeof row.assistantText === "string") return row.assistantText.trim();
  return "";
}

/** Bounded tail read (64 KiB) of the host transcript JSONL; fail-open on unknown formats. */
export async function readLastAssistantMessage(transcriptPath: unknown): Promise<string> {
  if (typeof transcriptPath !== "string" || !isAbsolute(transcriptPath)) return "";
  let file;
  try {
    file = await open(transcriptPath, "r");
    const size = (await file.stat()).size;
    if (size === 0) return "";
    const length = Math.min(size, 65536);
    const tail = Buffer.alloc(length);
    await file.read(tail, 0, length, size - length);
    const lines = tail.toString("utf8").split("\n").reverse();
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = object(JSON.parse(trimmed));
        const text = extractAssistantText(parsed);
        if (text) return text;
      } catch {
        continue;
      }
    }
    return "";
  } catch {
    return "";
  } finally {
    await file?.close().catch(() => undefined);
  }
}
