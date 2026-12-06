// Runs one MCP tool and turns every refusal into a tool error the client can read, never a protocol failure.

import { SiteApiError } from "@dustinedwards/site-api/client";
import { logEvent } from "@dustinedwards/site-runtime/log";
import { outsideResult } from "@dustinedwards/site-runtime/mcp-server";

import { AiRefusal } from "~/lib/ai.server";
import { GoogleNotConnected } from "~/lib/google/service-account.server";
import { SiteNotConnected } from "~/lib/sites.server";
import { TranscriptRefusal } from "~/lib/transcripts.server";

import type { Tool, ToolContext, ToolResult } from "./kit";

const OUTSIDE_LABEL = "carrel-outside";

/**
 * Runs a tool, once site-runtime's invokeTool (server.ts) has checked its scope and logged the start.
 * Every refusal comes back as a tool error the client can read, never as a protocol failure.
 */
export async function runTool(
  tool: Tool,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    const value = (await tool.run(args, ctx)) as Record<string, unknown>;
    // Outside content is data (rule 12.5, checklist S2): outsideResult leads with the shared notice and wraps the value in <data>.
    if (tool.outside) return outsideResult(OUTSIDE_LABEL, value) as ToolResult;
    return {
      content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
      structuredContent: value,
    };
  } catch (error) {
    let message: string;
    if (error instanceof AiRefusal || error instanceof TranscriptRefusal) message = error.message;
    else if (error instanceof Response) {
      // A refusal says why in its own words (a room that must be opened first is a 409, not a missing permission).
      const said = (
        await error
          .clone()
          .text()
          .catch(() => "")
      ).trim();
      message =
        error.status === 404
          ? "Not found, or not shared with this person."
          : error.status === 403 || !said
            ? "Forbidden: this person's role does not allow that."
            : said;
    } else if (error instanceof SiteNotConnected || error instanceof GoogleNotConnected)
      message = `${error instanceof SiteNotConnected ? "The site" : "Google"} is not connected: ${error.detail}`;
    else if (error instanceof SiteApiError && error.body)
      message = `The site refused: ${error.body.message}`;
    else {
      logEvent("mcp.tool-failed", { tool: tool.name, error: String(error) }, { level: "error" });
      message = "The tool failed unexpectedly. Check the post in Carrel before trying again.";
    }
    return { content: [{ type: "text", text: message }], isError: true };
  }
}
