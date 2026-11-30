import { memo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeSanitize from "rehype-sanitize";

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="prose-equidy">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        // Raw HTML is never rendered, and the tree is sanitised (GitHub's allow-list) as defence in depth.
        rehypePlugins={[rehypeSanitize]}
        // Model output can be steered by web search results; an auto-loaded image URL could leak chat data.
        disallowedElements={["img"]}
        components={{
          table: ({ children }) => (
            <div className="not-prose my-3 overflow-x-auto rounded-xl border border-line">
              <table className="w-full text-left text-xs [&_td]:border-t [&_td]:border-line [&_td]:px-3 [&_td]:py-2 [&_th]:bg-elevated [&_th]:px-3 [&_th]:py-2 [&_th]:font-medium [&_th]:text-muted [&_td]:tabular-nums">{children}</table>
            </div>
          ),
          a: ({ children, href }) => <a href={href} target="_blank" rel="noreferrer">{children}</a>,
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
