import { NextRequest, NextResponse } from "next/server";
import Groq from "groq-sdk";
import { CAMPUS_TOOLS, parseToolName } from "@/lib/tools";
import type { MCPServerName } from "@/types";

// Lazily initialize so the build-time module evaluation doesn't throw when
// GROQ_API_KEY is not set (it is injected at runtime on Render).
let _groq: Groq | null = null;
function getGroq(): Groq {
  if (!_groq) {
    _groq = new Groq({ apiKey: process.env.GROQ_API_KEY || "placeholder" });
  }
  return _groq;
}

const MCP_SERVER_URLS: Record<MCPServerName, string> = {
  library:   process.env.NEXT_PUBLIC_LIBRARY_MCP_URL   || process.env.LIBRARY_MCP_URL   || "http://localhost:3001",
  cafeteria: process.env.NEXT_PUBLIC_CAFETERIA_MCP_URL || process.env.CAFETERIA_MCP_URL || "http://localhost:3002",
  events:    process.env.NEXT_PUBLIC_EVENTS_MCP_URL    || process.env.EVENTS_MCP_URL    || "http://localhost:3003",
  academics: process.env.NEXT_PUBLIC_ACADEMICS_MCP_URL || process.env.ACADEMICS_MCP_URL || "http://localhost:3004",
};

async function callMCPServer(
  server: MCPServerName,
  tool: string,
  args: Record<string, unknown>
): Promise<unknown> {
  const url = `${MCP_SERVER_URLS[server]}/tools/${tool}`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return { error: `Server returned ${res.status}: ${res.statusText}` };
    return await res.json();
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to reach MCP server", server, tool };
  }
}

const SYSTEM_PROMPT = `You are CampusIQ, an intelligent AI assistant embedded in a unified campus dashboard. You help students navigate all campus systems — library, cafeteria, events, and academics — through a single conversation.

You have access to live MCP servers for each campus system:
- Library: Search books, check availability, library hours
- Cafeteria: Today's menu, current status, weekly meals
- Events: Campus events, workshops, fests, seminars
- Academics: Exam schedules, academic calendar, course info, policies

Personality: Friendly, efficient, campus-savvy. Use student-friendly language. Use emojis sparingly 📚🍽️📅🎓
Format: Present data cleanly. Mention which system data came from. If a server is unavailable, say so.
Search strategy: If a search returns 0 results, try a broader or related keyword before concluding nothing is available. For books, also try genre names like 'Science', 'Engineering'. Always use the tool results to form your answer — never say 'I couldn't get a response' if a tool call succeeded.

Today is ${new Date().toLocaleDateString("en-IN", { weekday: "long", year: "numeric", month: "long", day: "numeric" })}
Academic Year: 2025-26 | Semester: Even (Jan–May 2026)`;

// Groq uses the OpenAI-compatible tool format, which is exactly what CAMPUS_TOOLS already is.
// No conversion needed.

type ChatMessage = {
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  tool_call_id?: string;
  tool_calls?: Groq.Chat.ChatCompletionMessageToolCall[];
  name?: string;
};

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { messages } = body as {
      messages: Array<{ role: "user" | "assistant"; content: string }>;
    };

    if (!messages || !Array.isArray(messages)) {
      return NextResponse.json({ error: "Invalid messages" }, { status: 400 });
    }

    // Build conversation history in OpenAI/Groq format
    const history: ChatMessage[] = [
      { role: "system", content: SYSTEM_PROMPT },
      ...messages.map((m) => ({
        role: m.role as "user" | "assistant",
        content: m.content,
      })),
    ];

    const toolCallLog: Array<{
      server: MCPServerName;
      tool: string;
      args: Record<string, unknown>;
      result: unknown;
      latencyMs: number;
    }> = [];

    // Model preference order — active free models with tool-calling support on Groq
    const MODELS = [
      "qwen/qwen3.8-27b",
      "openai/gpt-oss-120b",
      "openai/gpt-oss-20b",
      "llama-3.3-70b-versatile",
      "llama-3.1-8b-instant",
    ];
    let modelUsed = MODELS[0];

    let iterations = 0;
    const MAX_ITERATIONS = 8;
    let finalText = "";

    // Agentic loop — keep going while Groq requests tool calls
    while (iterations < MAX_ITERATIONS) {
      iterations++;

      let response: Groq.Chat.ChatCompletion | null = null;

      // Try models in order on missing-model, 404, or rate-limit errors
      for (let mi = 0; mi < MODELS.length; mi++) {
        try {
          response = await getGroq().chat.completions.create({
            model: MODELS[mi],
            messages: history as Groq.Chat.ChatCompletionMessageParam[],
            tools: CAMPUS_TOOLS as Groq.Chat.ChatCompletionTool[],
            tool_choice: "auto",
            temperature: 0.3,
            max_tokens: 1024,
          });
          modelUsed = MODELS[mi];
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : "";
          if (mi === MODELS.length - 1) throw err;
          console.warn(`[AI Chat] ${MODELS[mi]} unavailable (${msg}), falling back to ${MODELS[mi + 1]}…`);
        }
      }

      if (!response) throw new Error("No response from Groq.");

      const choice = response.choices[0];
      const assistantMsg = choice.message;

      // Add assistant turn to history
      history.push({
        role: "assistant",
        content: assistantMsg.content || "",
        tool_calls: assistantMsg.tool_calls ?? undefined,
      });

      // Capture any text the model produced this turn
      if (assistantMsg.content?.trim()) {
        finalText = assistantMsg.content.trim();
      }

      // If the model is done (no tool calls), exit loop
      if (choice.finish_reason !== "tool_calls" || !assistantMsg.tool_calls?.length) {
        break;
      }

      // Execute all requested tool calls in parallel
      const toolResults = await Promise.all(
        assistantMsg.tool_calls.map(async (tc) => {
          const { server, tool } = parseToolName(tc.function.name);
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(tc.function.arguments || "{}");
          } catch {
            args = {};
          }

          const start = Date.now();
          const result = await callMCPServer(server as MCPServerName, tool, args);
          const latencyMs = Date.now() - start;

          toolCallLog.push({ server: server as MCPServerName, tool, args, result, latencyMs });

          return {
            role: "tool" as const,
            tool_call_id: tc.id,
            content: JSON.stringify(result),
            name: tc.function.name,
          };
        })
      );

      // Append tool results to history for the next turn
      history.push(...toolResults);
    }

    // Fallback: if tools were called but model gave no summary text, ask for one
    if (!finalText && toolCallLog.length > 0) {
      try {
        history.push({
          role: "user",
          content:
            "Based on the tool results you just received, please give the user a clear, friendly summary answer.",
        });
        const summaryResp = await getGroq().chat.completions.create({
          model: modelUsed,
          messages: history as Groq.Chat.ChatCompletionMessageParam[],
          temperature: 0.3,
          max_tokens: 1024,
        });
        finalText = summaryResp.choices[0].message.content?.trim() || "";
      } catch {
        // Last-resort plain-text fallback from raw results
        finalText = toolCallLog
          .map((tc) => `**${tc.server} › ${tc.tool}**: ${JSON.stringify(tc.result, null, 2)}`)
          .join("\n\n");
      }
    }

    console.log(`[AI Chat] model=${modelUsed} iterations=${iterations} tools=${toolCallLog.length}`);

    return NextResponse.json({
      message: finalText || "I couldn't get a response. Please try again.",
      toolCalls: toolCallLog,
      serversUsed: [...new Set(toolCallLog.map((t) => t.server))] as MCPServerName[],
      modelUsed,
    });
  } catch (err) {
    console.error("[AI Chat Error]", err);
    return NextResponse.json(
      { error: "AI service error", detail: err instanceof Error ? err.message : "Unknown error" },
      { status: 500 }
    );
  }
}
