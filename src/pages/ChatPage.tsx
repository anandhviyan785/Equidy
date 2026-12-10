import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { ArrowUp, Square, Mic, Copy, Check, RotateCcw, Apple, Percent, PieChart, Scale, Activity, ShieldAlert, WifiOff } from "lucide-react";
import { useChats, type ChatMessage } from "@/store";
import { regenerate, send, startConversation, stop, useRuns } from "@/lib/chatRunner";
import { aiStatus, type AIStatus } from "@/lib/ai";
import { Markdown } from "@/components/Markdown";
import { Logo } from "@/components/ui";
import { useMediaQuery } from "@/hooks";
import { cn } from "@/lib/format";
import { useSpeechInput } from "@/lib/speech";

const SUGGESTIONS = [
  { icon: Apple, title: "Analyze Apple's financial performance", hint: "Revenue, margins, cash flow and valuation" },
  { icon: Percent, title: "Explain how compound interest works", hint: "With a worked example and the Rule of 72" },
  { icon: PieChart, title: "Analyze my investment portfolio", hint: "Allocation, risk and concentration" },
  { icon: Scale, title: "Compare Microsoft vs Alphabet", hint: "Side-by-side fundamentals and risk" },
  { icon: Activity, title: "What are the markets doing today?", hint: "Indices, movers and sentiment" },
  { icon: ShieldAlert, title: "How risky is my portfolio?", hint: "Volatility, beta, drawdown and VaR" },
];

const MOBILE_SUGGESTIONS = [
  { icon: Apple, title: "Analyze a company" },
  { icon: PieChart, title: "Review my portfolio" },
  { icon: Scale, title: "Compare two companies" },
  { icon: Activity, title: "Learn about today's market" },
];

function useAIStatus() {
  const [s, setS] = useState<AIStatus | null>(null);
  useEffect(() => { aiStatus().then(setS); }, []);
  return s;
}

export function ChatPage() {
  const { id } = useParams();
  const conv = useChats((s) => s.conversations.find((c) => c.id === id));
  const streamingId = useRuns((s) => (id ? s.streaming[id] : undefined));
  const navigate = useNavigate();
  const status = useAIStatus();
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  // One home composer at a time (a hidden second one would size itself wrongly and keep dictating unseen);
  // the draft lives here so it survives the box moving when the window crosses the breakpoint.
  const isDesktop = useMediaQuery("(min-width: 1024px)");
  const homeDraft = useState("");
  const [, setHomeDraft] = homeDraft;
  // This component is reused for open chats, so drop the home draft once one is opened.
  useEffect(() => { if (id) setHomeDraft(""); }, [id, setHomeDraft]);

  const lastLen = conv?.messages[conv.messages.length - 1]?.content.length ?? 0;
  // Switching conversations reuses this component, so re-pin to the bottom before scrolling.
  useLayoutEffect(() => { stick.current = true; }, [id]);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [id, conv?.messages.length, lastLen]);

  if (id && !conv) return <Navigate to="/" replace />;

  const submit = (text: string) => {
    stick.current = true;
    if (!id) navigate(`/c/${startConversation(text)}`);
    else void send(id, text);
  };

  if (!conv) {
    const suggestions = (
      <>
        <div className="mt-6 hidden gap-2.5 lg:grid lg:grid-cols-3">
          {SUGGESTIONS.map((s, i) => (
            <button
              key={s.title}
              onClick={() => submit(s.title)}
              style={{ animationDelay: `${80 + i * 40}ms` }}
              className="card group flex items-start gap-3 p-3.5 text-left transition-colors hover:border-accent/40 hover:bg-elevated animate-fade-up"
            >
              <s.icon className="mt-0.5 h-4 w-4 shrink-0 text-muted transition-colors group-hover:text-accent" />
              <span className="min-w-0">
                <span className="block text-sm font-medium leading-snug">{s.title}</span>
                <span className="mt-0.5 block text-xs text-muted max-sm:hidden">{s.hint}</span>
              </span>
            </button>
          ))}
        </div>
        <div className="mt-5 grid gap-1 lg:hidden">
          {MOBILE_SUGGESTIONS.map(({ icon: Icon, title }, i) => (
            <button
              key={title}
              onClick={() => submit(title)}
              style={{ animationDelay: `${80 + i * 40}ms` }}
              className="flex min-h-12 w-full items-center gap-5 rounded-xl px-4 py-2.5 text-left text-[15px] text-muted transition-colors hover:bg-elevated animate-fade-up"
            >
              <Icon className="h-5 w-5 shrink-0" aria-hidden="true" />
              <span>{title}</span>
            </button>
          ))}
        </div>
      </>
    );
    return (
      <div className="flex h-full flex-col">
        <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto overflow-x-hidden overscroll-contain px-4 py-6 lg:py-10">
          <div className="my-auto w-full max-w-3xl animate-fade-up">
            <div className="mb-6 flex flex-col items-center text-center lg:mb-8">
              <div className="flex items-center justify-center gap-3 sm:gap-4">
                <Logo compact alt="" className="h-9 w-9 shrink-0 sm:h-11 sm:w-11" />
                <h1 className="text-balance text-center text-[26px] font-semibold leading-tight tracking-tight sm:text-[30px] lg:whitespace-nowrap lg:text-[36px]">Your financial intelligence, reimagined.</h1>
              </div>
              <p className="mt-3 max-w-xl text-balance text-[15px] leading-relaxed text-muted lg:mt-4">
                Ask anything about companies, markets or personal finance. Equidy analyses your portfolio, explains complex concepts and turns data into clear decisions.
              </p>
            </div>
            {/* Desktop: the message box sits in the middle of the page. */}
            {isDesktop && (
              <div>
                <Composer onSubmit={submit} streaming={false} draft={homeDraft} large />
                <AiDisclaimer />
              </div>
            )}
            {suggestions}
          </div>
        </div>
        {/* Phones: the message box is pinned to the bottom, so it never needs scrolling to reach. */}
        {!isDesktop && (
          <div className="shrink-0 px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2">
            <Composer onSubmit={submit} streaming={false} draft={homeDraft} />
            <AiDisclaimer />
          </div>
        )}
      </div>
    );
  }

  const lastAssistant = [...conv.messages].reverse().find((m) => m.role === "assistant");

  return (
    <div className="flex h-full flex-col">
      {/* Always present, unlike the visible title bar, which phones don't show. */}
      <h1 className="sr-only">{conv.title}</h1>
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-line px-4 max-lg:hidden">
        <p aria-hidden="true" className="truncate text-sm font-medium">{conv.title}</p>
        <StatusBadge status={status} />
      </div>
      <div className="relative min-h-0 flex-1">
        <div
          ref={scroller}
          className="h-full overflow-y-auto overflow-x-hidden overscroll-contain"
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          }}
        >
          <ReplyAnnouncer key={conv.id} streaming={!!streamingId} failed={!!lastAssistant?.error} empty={!lastAssistant?.content} />
          {/* Bottom padding keeps the last message clear of the floating message box. */}
          <div className="mx-auto w-full max-w-3xl space-y-7 px-4 pb-44 pt-8">
            {conv.messages.map((m) => (
              <Message
                key={m.id}
                m={m}
                streaming={streamingId === m.id}
                canRegenerate={!streamingId && m.id === lastAssistant?.id && m.id === conv.messages[conv.messages.length - 1].id}
                onRegenerate={() => regenerate(conv.id)}
              />
            ))}
          </div>
        </div>
        <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-bg from-[18%] to-transparent to-[42%] px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-10">
          <div className="pointer-events-auto mx-auto max-w-3xl">
            {/* Keyed so a draft or running dictation never carries into another conversation. */}
            <Composer key={conv.id} onSubmit={submit} streaming={!!streamingId} onStop={() => stop(conv.id)} />
            <AiDisclaimer />
          </div>
        </div>
      </div>
    </div>
  );
}

/** Tells screen reader users when a reply starts and ends, without reading every streamed word. */
function ReplyAnnouncer({ streaming, failed, empty }: { streaming: boolean; failed: boolean; empty: boolean }) {
  const [message, setMessage] = useState("");
  const wasStreaming = useRef(false);
  useEffect(() => {
    if (streaming) setMessage("Equidy is replying…");
    else if (wasStreaming.current) setMessage(failed ? "The reply failed." : empty ? "The reply was stopped." : "Reply ready.");
    wasStreaming.current = streaming;
  }, [streaming, failed, empty]);
  return <p role="status" className="sr-only">{message}</p>;
}

function StatusBadge({ status }: { status: AIStatus | null }) {
  // Only flag the unusual case; normal AI mode needs no label in the top bar.
  if (!status || status.ai) return null;
  return (
    <span className="chip" title="The AI service is currently unavailable">
      <WifiOff className="h-3 w-3" /> Offline engine
    </span>
  );
}

function Message({ m, streaming, canRegenerate, onRegenerate }: { m: ChatMessage; streaming: boolean; canRegenerate: boolean; onRegenerate: () => void }) {
  const [copied, setCopied] = useState(false);
  if (m.role === "user") {
    return (
      <article className="relative flex justify-end animate-fade-up">
        <span className="sr-only">You said:</span>
        <div className="max-w-[85%] whitespace-pre-wrap rounded-3xl rounded-br-lg bg-elevated px-4 py-2.5 text-[15px] leading-relaxed">{m.content}</div>
      </article>
    );
  }
  const copy = async () => {
    try { await navigator.clipboard.writeText(m.content); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* clipboard unavailable */ }
  };
  return (
    // Replies are plain text on the page; only the user's messages sit in a box.
    <article className="group relative animate-fade-up">
      <span className="sr-only">Equidy replied:</span>
      <span role="status" className="sr-only">{copied ? "Copied" : ""}</span>
      <div className="min-w-0">
        {!m.content && !streaming ? (
          <p className="py-2 text-sm text-muted">No reply — it was stopped or interrupted.</p>
        ) : m.content ? (
          <div className={cn(m.error && "text-down")}>
            <Markdown text={m.content} />
            {streaming && <span className="ml-0.5 inline-block h-4 w-1.5 translate-y-0.5 animate-blink rounded-sm bg-accent" />}
          </div>
        ) : (
          // ReplyAnnouncer is the single live region for reply progress; a second one here would announce twice.
          <div className="flex items-center gap-1.5 py-2">
            {[0, 1, 2].map((i) => <span key={i} aria-hidden="true" className="h-1.5 w-1.5 animate-blink rounded-full bg-muted" style={{ animationDelay: `${i * 0.2}s` }} />)}
            <span className="ml-2 text-xs text-muted">Analysing…</span>
          </div>
        )}
        {!streaming && (
          <div className="mt-2 flex items-center gap-1 text-muted opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 max-lg:opacity-100">
            {m.content && <button className="btn-ghost p-1.5" onClick={copy} aria-label={copied ? "Copied" : "Copy reply"}>{copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}</button>}
            {canRegenerate && <button className="btn-ghost p-1.5" onClick={onRegenerate} aria-label="Regenerate"><RotateCcw className="h-3.5 w-3.5" /></button>}
            {m.source && <span className="ml-1 text-[11px]">{SOURCE_LABEL[m.source] ?? "Offline engine"}</span>}
          </div>
        )}
      </div>
    </article>
  );
}

interface ComposerProps {
  onSubmit: (t: string) => void;
  streaming: boolean;
  onStop?: () => void;
  large?: boolean;
  /** Text held by the parent, for a box that can be remounted without losing what was typed. */
  draft?: [string, Dispatch<SetStateAction<string>>];
}

function Composer({ onSubmit, streaming, onStop, large, draft }: ComposerProps) {
  const ownDraft = useState("");
  const [text, setText] = draft ?? ownDraft;
  const ref = useRef<HTMLTextAreaElement>(null);
  const narrow = useMediaQuery("(max-width: 640px)");
  // Focus on desktop only; on phones it would pop the keyboard over the page.
  useEffect(() => { if (window.matchMedia?.("(pointer: fine)").matches) ref.current?.focus(); }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 220) + "px";
  }, [text]);

  const voice = useSpeechInput(setText);
  const { stop: stopVoice } = voice;
  // The mic button is hidden while a reply streams, so dictation must not keep running unseen.
  useEffect(() => { if (streaming) stopVoice(true); }, [streaming, stopVoice]);

  const go = () => {
    const t = text.trim();
    if (!t || streaming) return;
    voice.stop(true);
    onSubmit(t);
    setText("");
  };

  return (
    // The large (home, desktop) box puts the send button on its own row; the compact box keeps it beside the text.
    <>
    <div className={cn("card relative flex shadow-[0_8px_30px_rgb(0_0_0/0.12)] transition focus-within:border-accent/50", large ? "flex-col p-3" : "items-end gap-1 p-1.5 pl-2")}>
      <textarea
        ref={ref}
        rows={1}
        value={text}
        onChange={(e) => { if (voice.listening) voice.stop(true); setText(e.target.value); }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); go(); }
        }}
        placeholder={narrow ? "Ask Equidy anything…" : "Ask Equidy about stocks, markets, or your portfolio…"}
        className={cn("w-full resize-none bg-transparent px-2 leading-relaxed outline-none placeholder:text-muted", large ? "min-h-[56px] py-2 text-base" : "self-center py-1.5 text-[15px]")}
        aria-label="Message Equidy"
        maxLength={20_000}
      />
      <div className={cn("flex shrink-0 items-center", large && "justify-end pl-1 pt-1")}>
        <div className="flex items-center gap-1">
        {voice.supported && !streaming && (
          <button
            type="button"
            onClick={() => (voice.listening ? voice.stop() : voice.start(text))}
            aria-pressed={voice.listening}
            aria-label={voice.listening ? "Stop voice input" : "Speak your message"}
            title={voice.listening ? "Stop voice input" : "Speak your message"}
            className={cn(
              "grid h-9 w-9 place-items-center rounded-full transition",
              voice.listening ? "animate-pulse bg-down text-white" : "text-muted hover:bg-elevated hover:text-fg",
            )}
          >
            <Mic className="h-[18px] w-[18px]" />
          </button>
        )}
        {streaming ? (
          <button onClick={onStop} className="grid h-9 w-9 place-items-center rounded-full bg-fg text-bg transition hover:opacity-90" aria-label="Stop generating">
            <Square className="h-3.5 w-3.5 fill-current" />
          </button>
        ) : (
          <button onClick={go} disabled={!text.trim()} className="grid h-9 w-9 place-items-center rounded-full bg-fg text-bg transition hover:bg-fg/85 disabled:bg-line disabled:text-muted" aria-label="Send message">
            <ArrowUp className="h-4 w-4" strokeWidth={2.5} />
          </button>
        )}
        </div>
      </div>
    </div>
    {voice.error && <p role="alert" className="mt-2 px-2 text-xs text-down">{voice.error}</p>}
    </>
  );
}

export function askEquidy(navigate: (to: string) => void, prompt: string) {
  navigate(`/c/${startConversation(prompt)}`);
}

/** Tiny notice under the message box: the AI can be wrong, with a link to the full terms. */
function AiDisclaimer() {
  return (
    <p className="mt-2 text-center text-[10px] leading-snug text-muted">
      Equidy's AI can make mistakes and is not financial advice. Check important information before acting on it.{" "}
      <Link to="/terms" className="text-blue-700 underline dark:text-blue-400">Terms &amp; Conditions</Link>
    </p>
  );
}

const SOURCE_LABEL: Record<string, string> = { ai: "AI assistant", offline: "Offline engine" };
