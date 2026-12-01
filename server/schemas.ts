import { z } from "zod";

// Request body schemas for the API boundary. Generous caps reject abuse; the handlers then trim to what they use.

const MAX_MESSAGES = 500;
const MAX_MESSAGE_CHARS = 100_000;
const MAX_CONTEXT_CHARS = 200_000;
const MAX_SYMBOLS = 20;

const message = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().max(MAX_MESSAGE_CHARS),
});

// The client sends the whole history; keep only the newest messages instead of rejecting long chats.
// Slice before validating so one old malformed message cannot make the whole chat unsendable.
const messageList = z
  .array(z.unknown())
  .transform((m) => m.slice(-MAX_MESSAGES))
  .pipe(z.array(message).min(1));

export const chatBody = z.object({
  messages: messageList,
  context: z.string().max(MAX_CONTEXT_CHARS).optional(),
  symbols: z.array(z.string().max(15)).max(MAX_SYMBOLS).optional(),
});

export const titleBody = z.object({
  messages: messageList,
});

export const accountBody = z.object({
  name: z.string().max(200).optional(),
  email: z.string().max(320),
  password: z.string().max(1000),
});

export const tokenBody = z.object({ token: z.string().min(1).max(10_000) });

export type ChatBody = z.infer<typeof chatBody>;

/** Parses a body or returns null, so routes answer 400 with one friendly message. */
export function parseBody<T>(schema: z.ZodType<T>, body: unknown): T | null {
  const r = schema.safeParse(body ?? {});
  return r.success ? r.data : null;
}
