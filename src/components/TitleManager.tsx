import { useEffect } from "react";
import { Outlet, useMatches } from "react-router-dom";
import { useThemeSync } from "@/hooks";

const SITE = "Equidy";

/** Root of every route: sets document.title from the deepest `handle.title` and applies the theme on every page. */
export function TitleManager() {
  useThemeSync();
  const matches = useMatches();
  const title = [...matches].reverse().map((m) => (m.handle as { title?: string } | undefined)?.title).find(Boolean);
  useEffect(() => {
    document.title = title ? `${title} · ${SITE}` : SITE;
  }, [title]);
  return <Outlet />;
}
