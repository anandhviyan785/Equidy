import { useId, useMemo, useState } from "react";
import { Search } from "lucide-react";
import { SECURITIES, type Security } from "@/data/securities";
import { useMarket } from "@/store";
import { cn, price } from "@/lib/format";
import { Change } from "./ui";

const NO_SYMBOLS: string[] = []; // stable identity so the results memo isn't rebuilt every render

export function SymbolSearch({ onPick, exclude = NO_SYMBOLS, placeholder = "Search ticker or company…", autoFocus }: { onPick: (s: Security) => void; exclude?: string[]; placeholder?: string; autoFocus?: boolean }) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const prices = useMarket((s) => s.prices);
  const listId = useId();
  const results = useMemo(() => {
    const t = q.trim().toLowerCase();
    return SECURITIES.filter((s) => !exclude.includes(s.symbol))
      .filter((s) => !t || s.symbol.toLowerCase().includes(t) || s.name.toLowerCase().includes(t))
      .slice(0, 8);
  }, [q, exclude]);

  const added = exclude.find((symbol) => symbol.toLowerCase() === q.trim().toLowerCase());

  const pick = (s: Security) => {
    onPick(s);
    setQ("");
    setHi(0);
    setOpen(false);
  };

  return (
    <div
      className="relative"
      // Close only when focus leaves the whole widget.
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen(false); }}
    >
      <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
      <input
        autoFocus={autoFocus}
        className="input pl-9"
        placeholder={placeholder}
        value={q}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onChange={(e) => { setQ(e.target.value); setOpen(true); setHi(0); }}
        onKeyDown={(e) => {
          // On a closed list an arrow only opens it, so no row is skipped.
          if (e.key === "ArrowDown") { e.preventDefault(); setOpen(true); if (open) setHi((h) => Math.max(0, Math.min(h + 1, results.length - 1))); }
          if (e.key === "ArrowUp") { e.preventDefault(); setOpen(true); if (open) setHi((h) => Math.max(h - 1, 0)); }
          // After a pick the list is closed but focus stays here; Enter must not add another symbol.
          if (e.key === "Enter" && open && results[hi]) { e.preventDefault(); pick(results[hi]); }
          // Close the list first, without also closing a surrounding dialog.
          if (e.key === "Escape" && open) { e.stopPropagation(); setOpen(false); }
        }}
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open && results[hi] ? `${listId}-${hi}` : undefined}
        aria-autocomplete="list"
        aria-label={placeholder.replace("…", "")}
      />
      {open && q.trim() && results.length === 0 && (
        <div role="status" className="card glass glass-thick absolute z-30 mt-1.5 w-full px-3.5 py-3 text-sm text-muted">{added ? `${added} is already on your list.` : `No stocks match "${q.trim()}".`}</div>
      )}
      {open && results.length > 0 && (
        <ul id={listId} role="listbox" className="card glass glass-thick absolute z-30 mt-1.5 max-h-72 w-full overflow-y-auto p-1">
          {results.map((s, i) => {
            const p = prices[s.symbol];
            return (
              <li key={s.symbol} role="presentation">
                <button
                  type="button"
                  id={`${listId}-${i}`}
                  role="option"
                  // Chosen with the arrow keys from the input, which also handles Escape.
                  tabIndex={-1}
                  aria-selected={i === hi}
                  onFocus={() => setHi(i)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(s)}
                  onMouseEnter={() => setHi(i)}
                  className={cn("flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left", i === hi && "bg-elevated")}
                >
                  <span className="w-14 font-mono text-xs font-semibold">{s.symbol}</span>
                  <span className="min-w-0 flex-1 truncate text-sm">{s.name}</span>
                  <span className="num text-xs">{p ? price(p.price) : "—"}</span>
                  {p && p.prevClose > 0 && <Change value={p.price / p.prevClose - 1} className="w-16 text-right text-xs" />}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
