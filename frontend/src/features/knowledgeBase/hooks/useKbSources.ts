import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listSources } from "../api/kbApi";
import { LIST_POLL_MS } from "../constants";
import type { KbSourceSummary, SourceTab } from "../types";

function matchesTab(source: KbSourceSummary, tab: SourceTab): boolean {
  if (tab === "all") return true;
  if (tab === "attention") return source.phase === "failed" || source.phase === "unsupported";
  return source.phase === tab;
}

export function useKbSources(authToken: string) {
  const [sources, setSources] = useState<KbSourceSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<SourceTab>("all");
  const controller = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    if (!authToken) return;
    controller.current?.abort();
    const next = new AbortController();
    controller.current = next;
    try {
      setSources(await listSources(authToken, next.signal));
      setError(null);
    } catch (cause) {
      if (!next.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not load sources");
    } finally {
      if (!next.signal.aborted) setLoading(false);
    }
  }, [authToken]);

  useEffect(() => {
    void refresh();
    return () => controller.current?.abort();
  }, [refresh]);

  // Keep processing rows moving without a manual refresh.
  const anyProcessing = sources.some(source => source.phase === "processing");
  useEffect(() => {
    if (!anyProcessing) return;
    const timer = window.setInterval(() => void refresh(), LIST_POLL_MS);
    return () => window.clearInterval(timer);
  }, [anyProcessing, refresh]);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return sources.filter(source => matchesTab(source, tab) && (!needle ||
      [source.title, source.instrumentId, source.fileName, source.jurisdiction ?? "", source.issuer ?? ""]
        .some(value => value.toLowerCase().includes(needle))));
  }, [sources, query, tab]);

  const tabCounts = useMemo(() => ({
    all: sources.length,
    processing: sources.filter(source => matchesTab(source, "processing")).length,
    review: sources.filter(source => matchesTab(source, "review")).length,
    locked: sources.filter(source => matchesTab(source, "locked")).length,
    attention: sources.filter(source => matchesTab(source, "attention")).length,
  }), [sources]);

  return { sources, visible, loading, error, query, setQuery, tab, setTab, tabCounts, refresh };
}
