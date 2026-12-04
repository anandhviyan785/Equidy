// Minimal Google Gemini API client (generativelanguage.googleapis.com) built on fetch,
// so the server needs no SDK dependency. Supports one-shot requests and SSE streaming.

export type ThinkingLevel = "low" | "high";
export type ChatMessage = { role: "user" | "assistant"; content: string };

export interface GenerateRequest {
  model: string;
  instructions: string;
  input: ChatMessage[];
  maxOutputTokens: number;
  /** Omit to let the model decide how much to think (dynamic thinking). */
  thinking?: ThinkingLevel;
  /** Ground the answer in live Google Search results (for news, prices and anything recent). */
  webSearch?: boolean;
  signal?: AbortSignal;
}

export type WebSource = { uri: string; title: string };

/** How a response ended: completed normally, hit the token limit, or was blocked/refused. */
export type FinishReason = "completed" | "max_tokens" | "refusal";

export class GeminiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "GeminiError";
  }
}

const BASE_URL = () => (process.env.GEMINI_BASE_URL ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
const apiKey = () => process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;

export const hasGeminiKey = () => !!apiKey();

/** Gemini calls the assistant "model" and expects turns to alternate, so consecutive same-role messages are merged. */
export function toContents(input: ChatMessage[]) {
  const out: { role: "user" | "model"; parts: { text: string }[] }[] = [];
  for (const m of input) {
    const role = m.role === "assistant" ? "model" : "user";
    const last = out[out.length - 1];
    if (last?.role === role) last.parts[0].text += `\n\n${m.content}`;
    else out.push({ role, parts: [{ text: m.content }] });
  }
  return out;
}

function body(req: GenerateRequest) {
  return JSON.stringify({
    systemInstruction: { parts: [{ text: req.instructions }] },
    contents: toContents(req.input),
    ...(req.webSearch ? { tools: [{ google_search: {} }] } : {}),
    generationConfig: {
      maxOutputTokens: req.maxOutputTokens,
      ...(req.thinking ? { thinkingConfig: { thinkingLevel: req.thinking } } : {}),
    },
  });
}

async function post(req: GenerateRequest, stream: boolean): Promise<Response> {
  const method = stream ? "streamGenerateContent?alt=sse" : "generateContent";
  let res: Response;
  try {
    res = await fetch(`${BASE_URL()}/models/${encodeURIComponent(req.model)}:${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey() ?? "" },
      body: body(req),
      signal: req.signal,
    });
  } catch (err) {
    if (req.signal?.aborted) throw err;
    throw new GeminiError("Could not reach the AI provider.", undefined, "connection_error");
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let message = `Gemini request failed (${res.status}).`;
    let code: string | undefined;
    try {
      const j = JSON.parse(text) as { error?: { message?: string; status?: string } };
      if (j.error?.message) message = j.error.message;
      code = j.error?.status;
    } catch {
      /* non-JSON error body */
    }
    throw new GeminiError(message, res.status, code);
  }
  return res;
}

type Part = { text?: string; thought?: boolean };
type GroundingMetadata = { groundingChunks?: { web?: { uri?: string; title?: string } }[] };
export type GenerateResponse = {
  candidates?: { content?: { parts?: Part[] }; finishReason?: string; groundingMetadata?: GroundingMetadata }[];
  promptFeedback?: { blockReason?: string };
  error?: { message?: string; status?: string; code?: number };
};

const BLOCKED = new Set(["SAFETY", "RECITATION", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "IMAGE_SAFETY"]);

export function finishReason(r: GenerateResponse): FinishReason | null {
  if (r.promptFeedback?.blockReason) return "refusal";
  const f = r.candidates?.[0]?.finishReason;
  if (!f || f === "FINISH_REASON_UNSPECIFIED") return null;
  if (f === "MAX_TOKENS") return "max_tokens";
  if (BLOCKED.has(f)) return "refusal";
  return "completed";
}

/** Visible answer text in a response chunk (thought summaries are skipped). */
export const textOf = (r: GenerateResponse) =>
  (r.candidates?.[0]?.content?.parts ?? [])
    .filter((p) => !p.thought && typeof p.text === "string")
    .map((p) => p.text)
    .join("");

const MAX_SOURCES = 6;

/** Web pages Google Search grounded this response on, de-duplicated. */
export function sourcesOf(r: GenerateResponse): WebSource[] {
  const seen = new Set<string>();
  const out: WebSource[] = [];
  for (const c of r.candidates?.[0]?.groundingMetadata?.groundingChunks ?? []) {
    const uri = c.web?.uri;
    if (!uri || !/^https?:\/\//.test(uri) || seen.has(uri)) continue;
    seen.add(uri);
    out.push({ uri, title: c.web?.title || new URL(uri).hostname });
  }
  return out;
}

/** Markdown list of sources; characters that would break link syntax are removed from titles and URLs. */
function sourcesMarkdown(sources: WebSource[]): string {
  if (!sources.length) return "";
  const items = sources
    .slice(0, MAX_SOURCES)
    .map((s) => `- [${s.title.replace(/[[\]()\n]/g, " ").trim()}](${s.uri.replace(/[()\s]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0").toUpperCase()}`)})`);
  return `\n\n**Sources**\n${items.join("\n")}`;
}

/** Single request; returns the output text. */
export async function generate(req: GenerateRequest): Promise<{ text: string; finish: FinishReason }> {
  const r = (await (await post(req, false)).json()) as GenerateResponse;
  if (r.error) throw new GeminiError(r.error.message ?? "The AI provider returned an error.", r.error.code, r.error.status);
  return { text: textOf(r), finish: finishReason(r) ?? "completed" };
}

/** Parses an SSE byte stream into JSON event payloads. Exported for tests. */
export async function* sseEvents(stream: ReadableStream<Uint8Array>): AsyncGenerator<Record<string, unknown>> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const parse = (chunk: string) => {
    const data = chunk
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n");
    if (!data || data === "[DONE]") return null;
    try {
      return JSON.parse(data) as Record<string, unknown>;
    } catch {
      // Keep-alives carry no data lines (handled above), so unparseable data means a corrupted frame.
      throw new GeminiError("The AI provider sent a malformed response frame.");
    }
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      // Normalise after appending, so a \r\n split across two network chunks is still caught.
      buf = (buf + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");
      let idx: number;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const evt = parse(buf.slice(0, idx));
        buf = buf.slice(idx + 2);
        if (evt) yield evt;
      }
    }
    const tail = parse(buf);
    if (tail) yield tail;
  } finally {
    reader.releaseLock();
  }
}

/** Streams output text through onDelta and resolves with how the response finished. */
export async function streamGenerate(req: GenerateRequest, onDelta: (text: string) => void): Promise<FinishReason> {
  const res = await post(req, true);
  if (!res.body) throw new GeminiError("The AI provider returned an empty stream.");
  let finish: FinishReason | null = null;
  let sources: WebSource[] = [];
  for await (const evt of sseEvents(res.body)) {
    const r = evt as GenerateResponse;
    if (r.error) throw new GeminiError(r.error.message ?? "The AI provider returned an error.", r.error.code, r.error.status);
    const text = textOf(r);
    if (text) onDelta(text);
    const found = sourcesOf(r);
    if (found.length) sources = found; // grounding metadata arrives on the final chunk(s)
    finish = finishReason(r) ?? finish;
  }
  // Every complete answer ends with a finish reason; without one the stream was cut off.
  if (!finish) throw new GeminiError("The AI provider's response was incomplete.", undefined, "incomplete_response");
  if (req.webSearch && finish !== "refusal") {
    const list = sourcesMarkdown(sources);
    if (list) onDelta(list);
  }
  return finish;
}

/** Only claims fresh news when the prompt really contains some. */
function searchUnavailableNote(instructions: string): string {
  const source = instructions.includes("LATEST NEWS (live")
    ? "Answer from the PLATFORM CONTEXT, especially the LATEST NEWS section, which was fetched live seconds ago and overrides what you remember. If the news there doesn't cover the question, say you couldn't confirm the very latest developments"
    : "No live news was fetched for this message. Answer from the PLATFORM CONTEXT, say clearly that you could not check the latest news just now";
  return `\n\nLIVE SEARCH STATUS\nLive web search is unavailable for this message, whatever earlier instructions say about searching. ${source}, and never state that something has not happened.`;
}

const SERVER_ERROR_MIN = 500;

/** Errors where the same request without search may still succeed: quota (429) and provider-side failures (5xx). */
const isSearchFailure = (err: unknown) =>
  err instanceof GeminiError && (err.status === 429 || err.code === "RESOURCE_EXHAUSTED" || (err.status ?? 0) >= SERVER_ERROR_MIN);

/**
 * Streams with Google Search grounding; if search is refused (quota used up or provider error),
 * retries once without it so chat keeps working. The retry only happens when nothing has been streamed yet.
 */
export async function streamGenerateWithSearch(req: GenerateRequest, onDelta: (text: string) => void): Promise<FinishReason> {
  let streamed = false;
  const track = (text: string) => { streamed = true; onDelta(text); };
  try {
    return await streamGenerate({ ...req, webSearch: true }, track);
  } catch (err) {
    if (streamed || !isSearchFailure(err) || req.signal?.aborted) throw err;
    console.warn(`[equidy] search-grounded request failed (${(err as GeminiError).status ?? "?"}); answering without search`);
  }
  const plain: GenerateRequest = { ...req, webSearch: false, instructions: req.instructions + searchUnavailableNote(req.instructions) };
  try {
    return await streamGenerate(plain, track);
  } catch (err) {
    if (streamed || !isSearchFailure(err) || req.signal?.aborted) throw err;
    // Last resort: the one-shot endpoint with light thinking, which has stayed up when streaming returns 503.
    console.warn(`[equidy] streaming failed (${(err as GeminiError).status ?? "?"}); answering in one piece`);
    const { text, finish } = await generate({ ...plain, thinking: "low" });
    // An empty "success" would leave the reply on "Analysing…" for ever, so report it as a failure.
    if (!text && finish !== "refusal") throw new GeminiError("The AI provider returned an empty response.");
    if (text) onDelta(text);
    return finish;
  }
}

/** User-facing error text that never leaks provider details. */
export function describeError(err: unknown): string {
  if (err instanceof GeminiError) {
    if (err.status === 429 || err.code === "RESOURCE_EXHAUSTED") return "The AI's free usage limit was reached — please retry in a minute.";
    if (err.status === 401 || err.status === 403 || /api key/i.test(err.message)) return "The server's Gemini API key was rejected.";
    if (err.code === "connection_error") return "Could not reach the AI provider.";
    if (err.code === "incomplete_response") return "The reply was cut off. Please try again.";
    return `AI provider error (${err.status ?? "unknown"}).`;
  }
  return "Unexpected server error.";
}
