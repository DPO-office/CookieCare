import { useInsertionEffect } from "react";

const mountedIds = new Set<string>();

/**
 * Injects a CSS string into <head> at most once per unique `id`.
 * Replaces inline `<style>{CSS}</style>` tags inside React components, which
 * caused the browser to re-parse thousands of CSS rules and invalidate styles
 * on every route mount or modal open/close.
 */
export function ensureStyleSheet(id: string, css: string): void {
  if (mountedIds.has(id) || typeof document === "undefined") return;
  const existing = document.querySelector(`style[data-lora-style="${id}"]`);
  if (existing) {
    mountedIds.add(id);
    return;
  }
  const el = document.createElement("style");
  el.setAttribute("data-lora-style", id);
  el.textContent = css;
  document.head.appendChild(el);
  mountedIds.add(id);
}

/**
 * React 19 `useInsertionEffect` hook that ensures a named stylesheet is present
 * in `<head>` before layout/paint, and never re-injects or tears it down.
 */
export function useStyleSheet(id: string, css: string): void {
  useInsertionEffect(() => {
    ensureStyleSheet(id, css);
  }, [id, css]);
}
