/**
 * Web search via Exa API — provides Gemma 4 with real-time web access.
 * Used as a tool in the Cerebras agentic loop.
 */

import type { Env } from "./types";
import type { ToolDef, ToolExecutor } from "./subagent";

export const WEB_SEARCH_TOOL: ToolDef = {
  type: "function",
  function: {
    name: "web_search",
    description:
      "Search the web for current information. Use this when you need up-to-date facts, " +
      "news, documentation, or any information that may not be in your training data. " +
      "Returns relevant web page titles, URLs, and text excerpts.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "The search query. Be specific and descriptive for better results.",
        },
        num_results: {
          type: "number",
          description: "Number of results to return (1-10, default 5).",
        },
      },
      required: ["query"],
    },
  },
};

export const GET_PAGE_CONTENTS_TOOL: ToolDef = {
  type: "function",
  function: {
    name: "get_page_contents",
    description:
      "Fetch the text content of a specific web page URL. Use after web_search to read " +
      "full page content when snippets aren't enough.",
    parameters: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "The URL to fetch content from.",
        },
      },
      required: ["url"],
    },
  },
};

interface ExaSearchResult {
  title: string;
  url: string;
  text?: string;
  highlights?: string[];
  publishedDate?: string;
}

interface ExaResponse {
  results: ExaSearchResult[];
}

async function exaSearch(env: Env, query: string, numResults: number): Promise<string> {
  const key = env.EXA_API_KEY;
  if (!key) return JSON.stringify({ error: "EXA_API_KEY not configured — web search unavailable." });

  const res = await fetch("https://api.exa.ai/search", {
    method: "POST",
    headers: {
      "x-api-key": key,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query,
      numResults: Math.min(Math.max(numResults, 1), 10),
      type: "auto",
      useAutoprompt: true,
      text: { maxCharacters: 1500 },
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return JSON.stringify({ error: `Exa API error ${res.status}: ${errText.slice(0, 200)}` });
  }

  const data = (await res.json()) as ExaResponse;
  const results = data.results.map((r) => ({
    title: r.title,
    url: r.url,
    snippet: r.text?.slice(0, 500) || "",
    published: r.publishedDate || null,
  }));

  return JSON.stringify({ results });
}

async function getPageContents(url: string): Promise<string> {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "CerebrasConnector/1.0" },
      redirect: "follow",
    });
    if (!res.ok) return JSON.stringify({ error: `HTTP ${res.status} fetching ${url}` });
    const text = await res.text();
    const cleaned = text
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 8000);
    return JSON.stringify({ url, content: cleaned });
  } catch (e) {
    return JSON.stringify({ error: `Failed to fetch ${url}: ${e instanceof Error ? e.message : String(e)}` });
  }
}

export function createToolExecutor(env: Env): ToolExecutor {
  return async (name: string, args: Record<string, unknown>): Promise<string> => {
    switch (name) {
      case "web_search":
        return exaSearch(env, String(args.query || ""), Number(args.num_results) || 5);
      case "get_page_contents":
        return getPageContents(String(args.url || ""));
      default:
        return JSON.stringify({ error: `Unknown tool: ${name}` });
    }
  };
}

export function allTools(): ToolDef[] {
  return [WEB_SEARCH_TOOL, GET_PAGE_CONTENTS_TOOL];
}
