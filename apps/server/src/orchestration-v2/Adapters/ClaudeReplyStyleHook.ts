import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { ResponseStyle } from "@specweave-studio/contracts";
import { messageResponseStyleInstructions } from "../../provider/RuntimeInstructions.ts";

/**
 * A process kept alive by its background work keeps the system prompt it opened
 * with. While the thread's reply style differs from that one, every prompt
 * carries the current style. The conversation then holds that style, so later
 * prompts keep naming the current one, also back in the opened style and after
 * the process is replaced. Hook context leaves the prompt itself unchanged, so
 * slash commands still run.
 */
export function makeClaudeReplyStyleHooks() {
  const current = new Map<string, ResponseStyle>();
  const carried = new Set<string>();
  return {
    register: (nativeId: string, style: ResponseStyle) => {
      current.set(nativeId, style);
    },
    hooks: (
      nativeId: string,
      openedStyle: ResponseStyle,
      existing: Options["hooks"],
    ): NonNullable<Options["hooks"]> => ({
      ...existing,
      UserPromptSubmit: [
        ...(existing?.UserPromptSubmit ?? []),
        {
          hooks: [
            async (input) => {
              if (input.hook_event_name !== "UserPromptSubmit") return {};
              const style = current.get(nativeId) ?? openedStyle;
              if (style === openedStyle && !carried.has(nativeId)) return {};
              carried.add(nativeId);
              return {
                hookSpecificOutput: {
                  hookEventName: "UserPromptSubmit",
                  additionalContext: messageResponseStyleInstructions(style),
                },
              };
            },
          ],
        },
      ],
    }),
  };
}
