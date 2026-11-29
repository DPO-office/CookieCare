import { useCallback, useEffect, useRef, useState } from "react";
import { cancelJob, fetchProgress, retryPreparation } from "../api/kbApi";
import { PROGRESS_POLL_MS } from "../constants";
import type { IngestionProgress } from "../types";

/** Polls pipeline progress while the version is still processing; stops on review/failure. */
export function useIngestionProgress(authToken: string, sourceId: string, versionId: string) {
  const [progress, setProgress] = useState<IngestionProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [acting, setActing] = useState(false);
  const [tick, setTick] = useState(0);
  const timer = useRef<number | null>(null);

  useEffect(() => {
    if (!authToken) return;
    const controller = new AbortController();
    const load = async () => {
      try {
        const next = await fetchProgress(authToken, sourceId, versionId, controller.signal);
        if (controller.signal.aborted) return;
        setProgress(next);
        setError(null);
        if (next.phase === "processing") timer.current = window.setTimeout(load, PROGRESS_POLL_MS);
      } catch (cause) {
        if (controller.signal.aborted) return;
        setError(cause instanceof Error ? cause.message : "Could not load progress");
        timer.current = window.setTimeout(load, PROGRESS_POLL_MS * 2);
      }
    };
    void load();
    return () => {
      controller.abort();
      if (timer.current) window.clearTimeout(timer.current);
    };
  }, [authToken, sourceId, versionId, tick]);

  const restart = useCallback(() => setTick(value => value + 1), []);

  const run = useCallback(async (action: () => Promise<unknown>) => {
    setActing(true);
    setActionError(null);
    try { await action(); restart(); }
    catch (cause) { setActionError(cause instanceof Error ? cause.message : "Action failed"); }
    finally { setActing(false); }
  }, [restart]);

  const activeJobId = progress?.prepareJobId ?? progress?.intakeJobId ?? null;
  const cancel = useCallback(() => activeJobId
    ? run(() => cancelJob(authToken, activeJobId)) : Promise.resolve(), [activeJobId, authToken, run]);
  const retry = useCallback(() => run(() => retryPreparation(authToken, sourceId, versionId)),
    [authToken, run, sourceId, versionId]);

  return { progress, error, actionError, acting, cancel, retry, refresh: restart };
}
