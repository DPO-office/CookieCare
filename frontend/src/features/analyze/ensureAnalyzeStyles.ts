import { ANALYZE_STYLES } from "./styles/analyzeStyles";
import { ensureStyleSheet } from "../../shared/styles/ensureStyleSheet";

/** Inject analyze CSS once — avoids re-parsing a large style block on every render. */
export function ensureAnalyzeStyles(): void {
  ensureStyleSheet("analyze-styles", ANALYZE_STYLES);
}
