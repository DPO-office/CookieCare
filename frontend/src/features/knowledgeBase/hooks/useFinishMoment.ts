import { useCallback, useEffect, useRef, useState } from "react";
import type { IngestionPhase } from "../types";

const supported = () => typeof window !== "undefined" && "Notification" in window;

/**
 * Watches one version's phase. When processing finishes while this page is open, it marks the moment (so the
 * page can show a "ready" card before the review) and, if the person asked, sends a browser notification.
 */
export function useFinishMoment(phase: IngestionPhase | undefined, title: string) {
  const previous = useRef<IngestionPhase | undefined>(undefined);
  const [justFinished, setJustFinished] = useState(false);
  const [enabled, setEnabled] = useState(() => supported() && Notification.permission === "granted");
  const [wanted, setWanted] = useState(false);

  useEffect(() => {
    const before = previous.current;
    previous.current = phase;
    if (before !== "processing" || !phase || phase === "processing") return;
    if (phase === "review") setJustFinished(true);
    if (wanted && enabled && document.hidden) {
      const body = phase === "review" ? "Ready for review." : phase === "failed" ? "Processing stopped; open it to see why." : null;
      if (body) {
        try { new Notification(title, { body, tag: `kb-${title}` }); } catch { /* the page still shows it */ }
      }
    }
  }, [phase, title, wanted, enabled]);

  const request = useCallback(() => {
    if (!supported()) return;
    setWanted(true);
    if (Notification.permission === "granted") { setEnabled(true); return; }
    void Notification.requestPermission().then(permission => setEnabled(permission === "granted"));
  }, []);

  return { justFinished, dismiss: useCallback(() => setJustFinished(false), []),
    notify: { supported: supported(), enabled: enabled && wanted, request } };
}
