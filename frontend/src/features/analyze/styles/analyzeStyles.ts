/** Analyze landing + report — aligned with DPA / dashboard surfaces. */
export const ANALYZE_STYLES = `
.analyze-landing .pcl-heading {
  font-size: clamp(1.75rem, 4vw, 2.125rem);
  font-weight: 600;
  letter-spacing: -0.03em;
  line-height: 1.15;
  color: #1a1a1a;
}

.analyze-landing .pcl-composer,
.analyze-report-surface .pcl-composer {
  border-radius: 24px;
  border: none;
  background: #fff;
  box-shadow: 0 1px 2px rgba(16,24,40,0.04), 0 0 0 1px rgba(16,24,40,0.06);
  transition: box-shadow 180ms ease;
}
.analyze-landing .pcl-composer:focus-within,
.analyze-report-surface .pcl-composer:focus-within {
  box-shadow:
    0 0 0 3px rgba(79, 91, 217, 0.14),
    0 0 0 1px rgba(79, 91, 217, 0.32),
    0 1px 2px rgba(16,24,40,0.04),
    0 12px 32px rgba(15,23,42,0.08);
}

.analyze-landing .pcl-input {
  color: #1a1a1a;
  font-weight: 400;
  min-height: 72px;
  max-height: 168px;
  line-height: 1.55;
  overflow-y: auto;
  resize: none;
  field-sizing: fixed;
  scrollbar-width: thin;
}
.analyze-landing .pcl-input::-webkit-resizer {
  display: none;
}
.analyze-landing .pcl-input::placeholder {
  color: #98A2B3;
}

.analyze-icon-btn {
  width: 2.125rem;
  height: 2.125rem;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 9999px;
  background: #EEF2FF;
  color: #4F5BD9;
  flex-shrink: 0;
  cursor: pointer;
  border: none;
  transition: background 150ms ease, color 150ms ease, opacity 150ms ease;
}
.analyze-icon-btn:hover:not(:disabled) {
  background: #e4e9ff;
}
.analyze-icon-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

/* ── Upgraded Composer Toolbar Buttons & Animated Popover Menus ───────── */
.analyze-toolbar-btn {
  width: 2.125rem;
  height: 2.125rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 9999px;
  background: #F4F6FB;
  color: #475467;
  flex-shrink: 0;
  cursor: pointer;
  border: 1px solid rgba(16, 24, 40, 0.06);
  transition: background 160ms ease, color 160ms ease, border-color 160ms ease, transform 140ms ease, box-shadow 160ms ease;
}
.analyze-toolbar-btn:hover:not(:disabled) {
  background: #EEF2FF;
  color: #4F5BD9;
  border-color: rgba(79, 91, 217, 0.22);
  box-shadow: 0 1px 3px rgba(79, 91, 217, 0.12);
}
.analyze-toolbar-btn:active:not(:disabled) {
  transform: scale(0.94);
}
.analyze-toolbar-btn.is-open,
.analyze-toolbar-btn.is-active {
  background: #EEF2FF;
  color: #4F5BD9;
  border-color: rgba(79, 91, 217, 0.28);
  box-shadow: 0 0 0 3px rgba(79, 91, 217, 0.08);
}
.analyze-toolbar-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.analyze-add-icon {
  transition: transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
}
.analyze-add-icon.is-open {
  transform: rotate(45deg);
}

.analyze-popover-menu {
  position: absolute;
  left: 0;
  width: 264px;
  background: #ffffff;
  border-radius: 16px;
  padding: 6px;
  box-shadow:
    0 1px 2px rgba(16, 24, 40, 0.04),
    0 0 0 1px rgba(16, 24, 40, 0.07),
    0 16px 36px -4px rgba(16, 24, 40, 0.14);
  z-index: 9999;
}
.analyze-popover-menu--wide {
  width: 292px;
}
.analyze-popover-menu--sources {
  width: 340px;
}
.analyze-popover-menu.is-downward {
  top: calc(100% + 8px);
  transform-origin: top left;
  animation: analyze-popover-down 190ms cubic-bezier(0.16, 1, 0.3, 1);
}
.analyze-popover-menu.is-upward {
  bottom: calc(100% + 8px);
  transform-origin: bottom left;
  animation: analyze-popover-up 190ms cubic-bezier(0.16, 1, 0.3, 1);
}

@keyframes analyze-popover-down {
  from { opacity: 0; transform: translateY(-6px) scale(0.96); }
  to   { opacity: 1; transform: translateY(0) scale(1); }
}
@keyframes analyze-popover-up {
  from { opacity: 0; transform: translateY(6px) scale(0.96); }
  to   { opacity: 1; transform: translateY(0) scale(1); }
}

.analyze-popover-header {
  padding: 6px 9px 7px;
  border-bottom: 1px solid #F2F4F7;
  margin-bottom: 4px;
}
.analyze-popover-title {
  display: block;
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.01em;
  color: #344054;
}
.analyze-popover-subtitle {
  display: block;
  margin-top: 1px;
  font-size: 11px;
  color: #98A2B3;
}

.analyze-popover-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 8px 9px;
  border: none;
  border-radius: 10px;
  background: transparent;
  cursor: pointer;
  text-align: left;
  transition: background 130ms ease, transform 120ms ease;
}
.analyze-popover-item:hover {
  background: #F7F8FC;
}
.analyze-popover-item.is-active {
  background: #EEF2FF;
}
.analyze-popover-item-icon {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  background: #F9FAFB;
  border: 1px solid #EAECF0;
  color: #475467;
}
.analyze-popover-item-icon.is-indigo {
  background: #EEF2FF;
  border-color: rgba(79, 91, 217, 0.14);
  color: #4F5BD9;
}

.analyze-popover-badge {
  font-size: 10.5px;
  font-weight: 600;
  color: #4F5BD9;
  background: #EEF2FF;
  padding: 2px 7px;
  border-radius: 9999px;
  flex-shrink: 0;
}

.analyze-popover-connect-pill {
  font-size: 11px;
  font-weight: 600;
  color: #344054;
  background: #FFFFFF;
  border: 1px solid #D0D5DD;
  padding: 3px 9px;
  border-radius: 9999px;
  flex-shrink: 0;
  transition: background 130ms ease, border-color 130ms ease, color 130ms ease;
}
.analyze-popover-item:hover .analyze-popover-connect-pill {
  background: #4F5BD9;
  border-color: #4F5BD9;
  color: #FFFFFF;
}

.analyze-popover-footer-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 8px 10px;
  border: none;
  border-radius: 10px;
  background: transparent;
  color: #4F5BD9;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: background 130ms ease;
}
.analyze-popover-footer-btn:hover {
  background: #EEF2FF;
}

/* ── Connector Auth Modal ──────────────────────────────────────────────── */
.analyze-connector-backdrop {
  position: fixed;
  inset: 0;
  z-index: 10000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: rgba(16, 24, 40, 0.42);
  backdrop-filter: blur(3px);
  animation: analyze-fade-in 150ms ease;
}
.analyze-connector-modal {
  width: 100%;
  max-width: 440px;
  border-radius: 20px;
  background: #ffffff;
  padding: 20px;
  box-shadow:
    0 0 0 1px rgba(16, 24, 40, 0.06),
    0 24px 48px -12px rgba(16, 24, 40, 0.22);
  animation: analyze-modal-in 190ms cubic-bezier(0.16, 1, 0.3, 1);
}
@keyframes analyze-fade-in {
  from { opacity: 0; }
  to   { opacity: 1; }
}
@keyframes analyze-modal-in {
  from { opacity: 0; transform: translateY(8px) scale(0.96); }
  to   { opacity: 1; transform: translateY(0) scale(1); }
}
/* Active state — shown when a library resource (template/clause/rulebook) is selected */
.analyze-enter-btn {
  width: 2.375rem;
  height: 2.375rem;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 9999px;
  flex-shrink: 0;
  cursor: pointer;
  border: none;
  color: #fff;
  transition: opacity 150ms ease, transform 120ms ease;
}
.analyze-enter-btn:not(:disabled):hover {
  opacity: 0.9;
}
.analyze-enter-btn:not(:disabled):active {
  transform: scale(0.96);
}
.analyze-enter-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.analyze-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.5rem 0.95rem;
  border-radius: 9999px;
  font-size: 13px;
  font-weight: 500;
  color: #344054;
  background: #fff;
  border: 1px solid #e5e7eb;
  cursor: pointer;
  white-space: nowrap;
  transition: background 150ms ease, border-color 150ms ease, color 150ms ease;
}
.analyze-chip:hover {
  background: #f0f4ff;
  border-color: #d0d5dd;
  color: #1a1a1a;
}
.analyze-chip svg {
  color: #4F5BD9;
  flex-shrink: 0;
}

.analyze-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: #4F5BD9;
  background: #EEF2FF;
  border: 1.5px solid #C7D2FE;
  border-radius: 999px;
  padding: 6px 16px;
  cursor: pointer;
  transition: background 150ms ease, color 150ms ease, border-color 150ms ease;
}
.analyze-link:hover {
  background: #E0E7FF;
  color: #3730A3;
  border-color: #A5B4FC;
}

.analyze-options-panel {
  background: #fff;
  border-radius: 22px;
  padding: 8px;
  box-shadow: 0 1px 2px rgba(16,24,40,0.04), 0 0 0 1px rgba(16,24,40,0.06), 0 16px 40px rgba(16,24,40,0.10);
  font-family: var(--font-sans);
}

/* History button — refined minimal action pill */
.analyze-history-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 11px 6px 9px;
  border-radius: 10px;
  border: 1px solid rgba(16, 24, 40, 0.08);
  background: #ffffff;
  color: #475467;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background 150ms ease, color 150ms ease, border-color 150ms ease, box-shadow 150ms ease;
  box-shadow: 0 1px 2px rgba(16, 24, 40, 0.04);
  white-space: nowrap;
}
.analyze-history-btn:hover {
  background: #F9FAFB;
  color: #101828;
  border-color: rgba(16, 24, 40, 0.14);
  box-shadow: 0 1px 3px rgba(16, 24, 40, 0.06);
}
.analyze-history-btn svg {
  color: #667085;
  transition: color 150ms ease;
}
.analyze-history-btn:hover svg {
  color: #4F5BD9;
}
.analyze-depth-toggle {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  background: rgba(255,255,255,0.94);
  border: 1px solid rgba(16,24,40,0.08);
  border-radius: 9999px;
  padding: 3px;
  box-shadow: 0 1px 2px rgba(16,24,40,0.04);
}

.analyze-depth-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 11px;
  border-radius: 9999px;
  border: none;
  background: transparent;
  color: #98A2B3;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background 150ms ease, color 150ms ease, box-shadow 150ms ease;
  white-space: nowrap;
  line-height: 1;
}
.analyze-depth-btn:hover:not(:disabled):not(.is-active) {
  color: #3F3F46;
}
.analyze-depth-btn.is-active {
  background: #ffffff;
  color: #1a1a1a;
  font-weight: 600;
  box-shadow: 0 1px 3px rgba(16,24,40,0.10), 0 0 0 1px rgba(16,24,40,0.06);
}
.analyze-depth-btn.is-active svg {
  color: #4F5BD9;
}
.analyze-depth-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

/* Analysis options panel scrollbar — hidden but functional */
.analyze-options-panel::-webkit-scrollbar {
  display: none;
}

/* ── Depth dropdown (Gemini-style inline picker) ─────────────────────── */
.analyze-depth-dropdown-root {
  position: relative;
  display: inline-flex;
  align-items: center;
}

.analyze-depth-dropdown-trigger {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 9px 5px 10px;
  border-radius: 9999px;
  border: 1px solid rgba(16,24,40,0.10);
  background: rgba(255,255,255,0.94);
  color: #344054;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  box-shadow: 0 1px 2px rgba(16,24,40,0.04);
  transition: background 150ms ease, border-color 150ms ease, box-shadow 150ms ease, color 150ms ease;
  line-height: 1;
}
.analyze-depth-dropdown-trigger:hover:not(:disabled) {
  background: #ffffff;
  border-color: rgba(16,24,40,0.18);
  box-shadow: 0 1px 3px rgba(16,24,40,0.08);
  color: #1a1a1a;
}
.analyze-depth-dropdown-trigger:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.analyze-depth-dropdown-icon {
  display: inline-flex;
  align-items: center;
  color: #4F5BD9;
}

.analyze-depth-dropdown-label {
  font-size: 12px;
  font-weight: 500;
  color: inherit;
}

.analyze-depth-dropdown-chevron {
  width: 11px;
  height: 11px;
  color: #98A2B3;
  transition: transform 180ms ease;
  flex-shrink: 0;
}
.analyze-depth-dropdown-chevron.is-open {
  transform: rotate(180deg);
}

.analyze-depth-dropdown-menu {
  position: absolute;
  top: calc(100% + 8px);
  left: 50%;
  transform: translateX(-50%);
  min-width: 160px;
  background: #ffffff;
  border-radius: 16px;
  padding: 6px;
  box-shadow:
    0 1px 2px rgba(16,24,40,0.04),
    0 0 0 1px rgba(16,24,40,0.06),
    0 12px 32px rgba(16,24,40,0.12);
  z-index: 9999;
  animation: analyze-dropdown-in 140ms ease;
}
@keyframes analyze-dropdown-in {
  from { opacity: 0; transform: translateX(-50%) translateY(-4px) scale(0.97); }
  to   { opacity: 1; transform: translateX(-50%) translateY(0)    scale(1);    }
}

.analyze-depth-dropdown-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 8px 10px;
  border: none;
  border-radius: 10px;
  background: transparent;
  cursor: pointer;
  text-align: left;
  transition: background 120ms ease;
}
.analyze-depth-dropdown-item:hover {
  background: #F7F8FB;
}
.analyze-depth-dropdown-item.is-active {
  background: #EEF2FF;
}

.analyze-depth-dropdown-item-icon {
  display: inline-flex;
  align-items: center;
  color: #4F5BD9;
  flex-shrink: 0;
}

.analyze-depth-dropdown-item-label {
  font-size: 12.5px;
  font-weight: 600;
  color: #1a1a1a;
  line-height: 1.3;
  flex: 1;
  min-width: 0;
}

.analyze-depth-dropdown-item-check {
  font-size: 11px;
  color: #4F5BD9;
  font-weight: 700;
  flex-shrink: 0;
  margin-left: auto;
}

/* References side panel */
.analyze-refs-panel {
  width: 280px;
  min-width: 280px;
  max-width: 280px;
  flex-shrink: 0;
  background: #FAFAFA;
  border-left: 1px solid rgba(16,24,40,0.06);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.analyze-refs-item {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 16px;
  border-radius: 12px;
  text-decoration: none;
  transition: background 130ms ease;
}
.analyze-refs-item:hover {
  background: #EEF2FF;
}
.analyze-refs-item:hover .analyze-refs-title {
  color: #4F5BD9;
}

.analyze-refs-citation {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 20px;
  border-radius: 6px;
  background: #EEF2FF;
  color: #4F5BD9;
  font-size: 10px;
  font-weight: 700;
  flex-shrink: 0;
  margin-top: 1px;
}

.analyze-refs-title {
  font-size: 12.5px;
  font-weight: 500;
  color: #344054;
  line-height: 1.45;
  word-break: break-word;
  transition: color 130ms ease;
}

.lib-modal-cat-label {
  flex: 1 1 auto;
  min-width: 0;
  line-height: 1.4;
  overflow-wrap: break-word;
}

.lib-modal-list-title {
  font-size: 14px;
  font-weight: 600;
  letter-spacing: -0.02em;
  line-height: 1.45;
  color: #1a1a1a;
  overflow-wrap: break-word;
  white-space: normal;
}

.lib-modal-list-desc {
  margin-top: 6px;
  font-size: 12px;
  line-height: 1.55;
  color: #667085;
  overflow-wrap: break-word;
  white-space: normal;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.lib-modal-preview-text {
  font-size: 14px;
  line-height: 1.7;
  color: #667085;
  white-space: pre-wrap;
  overflow-wrap: break-word;
}

.analyze-report-surface {
  background: #FFFFFF;
  font-family: "Inter", "Mona Sans", ui-sans-serif, system-ui, sans-serif;
  color: #111827;
}

.analyze-report-card {
  background: #ffffff;
  border-radius: 24px;
  box-shadow: 0 1px 2px rgba(16,24,40,0.04), 0 0 0 1px rgba(16,24,40,0.06);
}

/* ── Analyze report prose — Editorial Legal Document Typography ──────────── */
.analyze-report-prose .md-content {
  font-family: "Inter", "Mona Sans", ui-sans-serif, system-ui, sans-serif;
  font-size: 14.5px;
  line-height: 1.68;
  color: #1F2937;
  letter-spacing: -0.006em;
  max-width: none;
}

.analyze-report-prose .md-content h1 {
  font-size: 1.5rem;
  font-weight: 700;
  color: #0F172A;
  letter-spacing: -0.025em;
  margin-top: 1.5rem;
  margin-bottom: 0.7rem;
  line-height: 1.28;
  padding-bottom: 0;
  border-bottom: none;
}

.analyze-report-prose .md-content h2 {
  font-size: 1.125rem;
  font-weight: 650;
  color: #0F172A;
  letter-spacing: -0.018em;
  margin-top: 1.75rem;
  margin-bottom: 0.5rem;
  line-height: 1.35;
}

.analyze-report-prose .md-content h3 {
  font-size: 0.975rem;
  font-weight: 600;
  color: #111827;
  letter-spacing: -0.012em;
  margin-top: 1.35rem;
  margin-bottom: 0.4rem;
  line-height: 1.4;
  padding-top: 0;
  border-top: none;
}

.analyze-report-prose .md-content h4 {
  font-size: 0.875rem;
  font-weight: 600;
  color: #374151;
  margin-top: 1rem;
  margin-bottom: 0.3rem;
}

.analyze-report-prose .md-content h1:first-child,
.analyze-report-prose .md-content h2:first-child,
.analyze-report-prose .md-content h3:first-child,
.analyze-report-prose .md-content h4:first-child {
  margin-top: 0;
}

.analyze-report-prose .md-content p {
  margin-bottom: 0.75rem;
  color: #1F2937;
}

/* Lists */
.analyze-report-prose .md-content ul,
.analyze-report-prose .md-content ol {
  margin: 0.4rem 0 0.95rem;
  padding-left: 1.35rem;
}

.analyze-report-prose .md-content li {
  margin-bottom: 0.4rem;
  color: #1F2937;
  line-height: 1.65;
}

.analyze-report-prose .md-content li > p {
  margin-bottom: 0.25rem;
}

.analyze-report-prose .md-content strong {
  color: #0F172A;
  font-weight: 600;
}

.analyze-report-prose .md-content a {
  color: #2563EB;
  font-weight: 500;
  text-decoration: underline;
  text-decoration-color: rgba(37, 99, 235, 0.35);
  text-underline-offset: 3px;
  text-decoration-thickness: 1px;
  border-radius: 4px;
  padding: 0 2px;
  margin: 0 -2px;
  cursor: pointer;
  overflow-wrap: anywhere;
  word-break: break-word;
  transition: color 140ms ease, background-color 140ms ease, text-decoration-color 140ms ease;
}

.analyze-report-prose .md-content a:hover {
  color: #1D4ED8;
  background-color: rgba(37, 99, 235, 0.07);
  text-decoration-color: #1D4ED8;
}

.analyze-report-prose .md-content a.md-ext-link::after {
  content: "↗";
  display: inline-block;
  margin-left: 3px;
  font-size: 0.78em;
  line-height: 1;
  opacity: 0.72;
  text-decoration: none;
  transition: transform 140ms ease, opacity 140ms ease;
}

.analyze-report-prose .md-content a.md-ext-link:hover::after {
  opacity: 1;
  transform: translate(1px, -1px);
}

/* Clause quotation — clean editorial quote bar */
.analyze-report-prose .md-content blockquote {
  margin: 0.6rem 0 1rem;
  padding: 0.25rem 0 0.25rem 0.9rem;
  border: none;
  border-left: 2px solid #D1D5DB;
  background: transparent;
  border-radius: 0;
  color: #374151;
  font-size: 13.75px;
  font-style: normal;
  line-height: 1.6;
}

.analyze-report-prose .md-content blockquote p {
  margin: 0;
}

/* Horizontal rule between major sections */
.analyze-report-prose .md-content hr {
  border: none;
  border-top: 1px solid #ECEEF2;
  margin: 1.5rem 0;
}

/* Compound reports: clean editorial overview + workstream cards */
.analyze-report-prose .md-analysis-overview {
  margin: 0 0 1.4rem;
  padding: 1.35rem 1.5rem 1.25rem;
  border: 1px solid #E5E7EB;
  border-radius: 12px;
  background: #F9FAFB;
  box-shadow: none;
}

.analyze-report-prose .md-content .md-analysis-title {
  margin: 0 0 0.65rem;
  padding: 0;
  border: 0;
  font-size: 1.5rem;
  letter-spacing: -0.025em;
}

.analyze-report-prose .md-analysis-overview blockquote {
  margin: 0.45rem 0 0.9rem;
}

.analyze-report-prose .md-analysis-overview .md-table-wrap {
  margin: 0.8rem 0 0;
}

.analyze-report-prose .md-analysis-workstream {
  margin: 1.25rem 0;
  padding: 1.35rem 1.5rem 1.45rem;
  border: 1px solid #E5E7EB;
  border-radius: 12px;
  background: #FFFFFF;
  box-shadow: none;
}

.analyze-report-prose .md-analysis-workstream > h2 {
  margin: 0 0 0.3rem;
  padding: 0 0 0.65rem;
  border-bottom: 1px solid #ECEEF2;
  color: #0F172A;
  font-size: 1.125rem;
  letter-spacing: -0.018em;
}

.analyze-report-prose .md-analysis-workstream > h2 + p {
  margin: 0.45rem 0 1rem;
  color: #6B7280;
  font-size: 13px;
  line-height: 1.55;
}

.analyze-report-prose .md-analysis-workstream h3 {
  margin-top: 1.25rem;
  padding-top: 0;
  border-top: none;
  color: #111827;
  font-size: 0.975rem;
}

.analyze-report-prose .md-analysis-workstream h4 {
  color: #374151;
  font-size: 0.875rem;
}

@media (max-width: 720px) {
  .analyze-report-prose .md-analysis-overview,
  .analyze-report-prose .md-analysis-workstream {
    padding: 1rem;
    border-radius: 10px;
  }
}

/* ── Prose container: constrain text, free tables ─────────────────────────
   The outer container has no max-width so tables can use full available
   width. Message blocks (avatar + content) are constrained for readability
   but wider than before to give tables room to breathe.

   data-has-refs="true"  → refs panel visible  → 720px
   data-has-refs="false" → full report          → 900px (was 768px)
   ────────────────────────────────────────────────────────────────────── */
.analyze-prose-container {
  width: 100%;
}

/* Message blocks: locked to exact header & follow-up composer column width */
.analyze-prose-container > div {
  max-width: var(--analyze-col-max-width, 840px);
  margin-left: auto;
  margin-right: auto;
  min-width: 0;
}

/* Wide requirements table: constrain flex children so inner scroll wrapper works */
.analyze-report-prose--wide-table {
  min-width: 0;
  max-width: 100%;
}

.analyze-report-prose--wide-table .md-content {
  min-width: 0;
  max-width: 100%;
}

/* ── Tables inside analyze prose ────────────────────────────────────────── */
/* ── Tables inside Analyze prose — Clean Editorial Style ───────────────── */
.analyze-report-prose .md-content .md-table-wrap,
.analyze-report-prose .md-content .md-table-requirements-wrap,
.analyze-report-prose .md-content .md-table-compliance-wrap {
  display: block;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  margin: 1rem 0 1.4rem;
  border: 1px solid #E5E7EB;
  border-radius: 10px;
  background: #FFFFFF;
  box-shadow: none;
  overflow-x: auto;
  overflow-y: hidden;
  overscroll-behavior-x: contain;
  overscroll-behavior-y: auto;
  scrollbar-width: thin;
  scrollbar-color: #D1D5DB transparent;
  transition: -webkit-mask-image 120ms ease, mask-image 120ms ease;
}

/* Reveal horizontal overflow without placing a solid overlay over the table. */
.analyze-report-prose .md-content .md-table-wrap[data-scroll="right"] {
  -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 48px), transparent 100%);
  mask-image: linear-gradient(to right, #000 calc(100% - 48px), transparent 100%);
}

.analyze-report-prose .md-content .md-table-wrap[data-scroll="left"] {
  -webkit-mask-image: linear-gradient(to right, transparent 0, #000 40px);
  mask-image: linear-gradient(to right, transparent 0, #000 40px);
}

.analyze-report-prose .md-content .md-table-wrap[data-scroll="both"] {
  -webkit-mask-image: linear-gradient(to right, transparent 0, #000 40px, #000 calc(100% - 48px), transparent 100%);
  mask-image: linear-gradient(to right, transparent 0, #000 40px, #000 calc(100% - 48px), transparent 100%);
}

.analyze-report-prose .md-content .md-table-wrap::-webkit-scrollbar,
.analyze-report-prose .md-content .md-table-requirements-wrap::-webkit-scrollbar {
  height: 6px;
}

.analyze-report-prose .md-content .md-table-wrap::-webkit-scrollbar-track,
.analyze-report-prose .md-content .md-table-requirements-wrap::-webkit-scrollbar-track {
  background: transparent;
}

.analyze-report-prose .md-content .md-table-wrap::-webkit-scrollbar-thumb,
.analyze-report-prose .md-content .md-table-requirements-wrap::-webkit-scrollbar-thumb {
  background: #D1D5DB;
  border-radius: 9999px;
}

.analyze-report-prose .md-content .md-table-wrap::-webkit-scrollbar-thumb:hover,
.analyze-report-prose .md-content .md-table-requirements-wrap::-webkit-scrollbar-thumb:hover {
  background: #9CA3AF;
}

.analyze-report-prose .md-content table,
.analyze-report-prose .md-content table.md-table-compliance,
.analyze-report-prose .md-content table.md-table-many-cols {
  display: table;
  table-layout: auto;
  width: 100%;
  min-width: 100%;
  border-collapse: collapse;
  font-size: 13.5px;
  line-height: 1.55;
}

.analyze-report-prose .md-content table.md-table-compliance-wide,
.analyze-report-prose .md-content table.md-table-requirements {
  width: 100%;
  min-width: 780px;
  table-layout: auto;
}

.analyze-report-prose .md-content table thead {
  display: table-header-group;
}

.analyze-report-prose .md-content table tbody {
  display: table-row-group;
}

.analyze-report-prose .md-content table tr {
  display: table-row;
}

.analyze-report-prose .md-content thead tr {
  position: static;
}

.analyze-report-prose .md-content thead th,
.analyze-report-prose .md-content table.md-table-requirements thead th,
.analyze-report-prose .md-content table.md-table-compliance thead th {
  position: static;
  display: table-cell;
  vertical-align: top;
  text-align: left;
  background: #F9FAFB;
  color: #111827;
  font-size: 13px;
  font-weight: 600;
  text-transform: none;
  letter-spacing: -0.005em;
  padding: 10px 14px;
  border-bottom: 1px solid #E5E7EB;
  white-space: normal;
  overflow-wrap: break-word;
  word-break: normal;
  min-width: 90px;
  max-width: none;
}

.analyze-report-prose .md-content tbody td,
.analyze-report-prose .md-content table.md-table-requirements tbody td,
.analyze-report-prose .md-content table.md-table-compliance tbody td {
  display: table-cell;
  vertical-align: top;
  text-align: left;
  padding: 12px 14px;
  border-bottom: 1px solid #ECEEF2;
  color: #1F2937;
  font-size: 13.5px;
  font-weight: 400;
  line-height: 1.55;
  white-space: normal;
  overflow-wrap: break-word;
  word-break: normal;
  min-width: 90px;
  max-width: none;
  background: #FFFFFF;
}

.analyze-report-prose .md-content tbody td:first-child,
.analyze-report-prose .md-content table.md-table-requirements tbody td:first-child,
.analyze-report-prose .md-content table.md-table-compliance tbody td:first-child {
  font-weight: 550;
  color: #111827;
}

.analyze-report-prose .md-content tbody tr:last-child td,
.analyze-report-prose .md-content table.md-table-requirements tbody tr:last-child td {
  border-bottom: none;
}

.analyze-report-prose .md-content tbody tr:hover td,
.analyze-report-prose .md-content table.md-table-requirements tbody tr:hover td {
  background: #FAFBFC;
}

.analyze-report-scroll.is-scrolling .analyze-report-prose tbody tr:hover td {
  background: #FFFFFF;
}

.analyze-report-prose .md-content table.md-table-compliance .md-col-requirement {
  min-width: 150px;
  font-weight: 550;
  color: #111827;
}

.analyze-report-prose .md-content table.md-table-compliance .md-col-status {
  width: 1%;
  min-width: 120px;
  white-space: nowrap;
}

.analyze-report-prose .md-content table.md-table-compliance .md-col-assessment {
  white-space: pre-line;
}

/* Disable hidden 3-line truncation inside Analyze reports so full findings are readable immediately */
.analyze-report-prose .md-clause-text,
.analyze-report-prose .md-clause-text.md-clause-text--roomy,
.analyze-report-prose .md-clause-text.md-clause-expanded {
  display: block !important;
  -webkit-line-clamp: unset;
  overflow: visible;
  margin: 0;
  padding: 0;
  cursor: auto;
}

/* Clean inline status text — no dot, no pastel pill badge */
.analyze-report-prose .md-status {
  display: inline;
  padding: 0;
  margin: 0;
  border-radius: 0;
  background: transparent !important;
  font-size: inherit;
  font-weight: 550;
  line-height: inherit;
  white-space: normal;
  word-break: normal;
}

.analyze-report-prose .md-status::before,
.analyze-report-prose .md-status-green::before,
.analyze-report-prose .md-status-yellow::before,
.analyze-report-prose .md-status-orange::before,
.analyze-report-prose .md-status-red::before,
.analyze-report-prose .md-status-grey::before {
  display: none !important;
  content: none !important;
  background: transparent !important;
  box-shadow: none !important;
}

.analyze-report-prose .md-status-green  { color: #166534; }
.analyze-report-prose .md-status-yellow { color: #92400E; }
.analyze-report-prose .md-status-orange { color: #9A3412; }
.analyze-report-prose .md-status-red    { color: #991B1B; }
.analyze-report-prose .md-status-grey   { color: #4B5563; }

.md-status-mark {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 13px;
  font-weight: 550;
  color: #111827;
  white-space: normal;
}

/* ── Citation Badge & Hover Popover ───────────────────────────────────── */
.md-citation-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 15px;
  height: 15px;
  padding: 0 4px;
  margin: 0 2px;
  font-size: 9.5px;
  font-weight: 700;
  line-height: 1;
  color: #4F5BD9;
  background: #EEF2FF;
  border: 1px solid #C7D2FE;
  border-radius: 4px;
  cursor: pointer;
  vertical-align: 1px;
  user-select: none;
  touch-action: manipulation;
  transition: all 120ms ease;
}

.md-citation-badge:hover,
.md-citation-badge:active {
  background: #4F5BD9;
  color: #FFFFFF;
  border-color: #4F5BD9;
  transform: translateY(-1px);
  box-shadow: 0 2px 4px rgba(79, 91, 217, 0.25);
}

/* Inline section/clause citation chip (e.g. §23, Section 19.2, 7.1 p. 4) */
.md-inline-citation {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 7px;
  margin: 0 2px;
  font-size: 0.78em;
  font-weight: 600;
  line-height: 1.45;
  color: #4F5BD9;
  background: #EEF2FF;
  border: 1px solid rgba(79, 91, 217, 0.22);
  border-radius: 7px;
  cursor: pointer;
  vertical-align: baseline;
  user-select: none;
  white-space: nowrap;
  transition: background 140ms ease, color 140ms ease, border-color 140ms ease, box-shadow 140ms ease, transform 120ms ease;
}
.md-inline-citation:hover,
.md-inline-citation:focus-visible {
  background: #4F5BD9;
  color: #FFFFFF;
  border-color: #4F5BD9;
  outline: none;
  transform: translateY(-0.5px);
  box-shadow: 0 2px 6px rgba(79, 91, 217, 0.24);
}

.analyze-citation-popover {
  animation: popoverFadeIn 140ms ease-out forwards;
}

@keyframes popoverFadeIn {
  from {
    opacity: 0;
    transform: translateY(4px) scale(0.98);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

/* Streaming caret — sits inline at the tail of the actively typed word */
.analyze-report-prose.is-streaming .md-content > :is(p, h1, h2, h3, h4):last-child::after,
.analyze-report-prose.is-streaming .md-content > blockquote:last-child > p:last-child::after,
.analyze-report-prose.is-streaming .md-content > :is(ul, ol):last-child > li:last-child:not(:has(> p))::after,
.analyze-report-prose.is-streaming .md-content > :is(ul, ol):last-child > li:last-child > p:last-child::after,
.analyze-report-prose.is-streaming .md-content--plain-stream::after {
  content: "";
  display: inline-block;
  width: 2.5px;
  height: 1.05em;
  margin-left: 3px;
  border-radius: 2px;
  vertical-align: -0.15em;
  background: #4F5BD9;
  animation: analyze-stream-caret 1s ease-in-out infinite;
}

@keyframes analyze-stream-caret {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.15; }
}

.analyze-report-composer {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 12px 10px 20px;
  background: #ffffff;
  border: 1px solid #E5E7EB;
  border-radius: 28px;
  box-shadow: 0 4px 20px rgba(15, 23, 42, 0.06);
  transition: box-shadow 150ms ease, border-color 150ms ease;
}

.analyze-report-composer:focus-within {
  border-color: rgba(79, 91, 217, 0.35);
  box-shadow:
    0 0 0 3px rgba(79, 91, 217, 0.10),
    0 4px 20px rgba(15, 23, 42, 0.08);
}

@keyframes analyze-status-shimmer {
  0% { background-position: 140% 0; }
  100% { background-position: -40% 0; }
}

.analyze-status-shimmer {
  display: inline-block;
  font-size: 16.5px;
  font-weight: 650;
  letter-spacing: -0.032em;
  line-height: 1.2;
  background: linear-gradient(
    90deg,
    #98A2B3 0%,
    #667085 32%,
    #111827 47%,
    #4F5BD9 51%,
    #111827 55%,
    #667085 70%,
    #98A2B3 100%
  );
  background-size: 220% 100%;
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  animation: analyze-status-shimmer 1.55s linear infinite;
}

@media (prefers-reduced-motion: reduce) {
  .analyze-status-shimmer {
    animation: none;
    background: none;
    -webkit-background-clip: unset;
    background-clip: unset;
    color: #111827;
  }
}

.analyze-chat-session {
  background: transparent;
  border: none;
  border-radius: 0;
  box-shadow: none;
}

.analyze-report-scroll {
  overflow-y: auto;
  overscroll-behavior-y: contain;
  touch-action: pan-y;
  scroll-behavior: auto;
  overflow-anchor: auto;
}

@media (pointer: coarse) {
  .analyze-report-scroll .md-table-wrap,
  .analyze-report-scroll .md-table-requirements-wrap {
    -webkit-overflow-scrolling: touch;
  }
}

.analyze-report-prose .md-content--plain-stream {
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 14.5px;
  line-height: 1.68;
  color: #1F2937;
}

.analyze-user-bubble {
  background: #F3F4F6;
  color: #111827;
  border: 1px solid #E5E7EB;
  border-radius: 18px 18px 4px 18px;
  font-size: 14.5px;
  line-height: 1.55;
  letter-spacing: -0.008em;
  box-shadow: none;
}

.analyze-user-bubble a.analyze-user-link {
  color: #1D4ED8;
  font-weight: 500;
  text-decoration: underline;
  text-decoration-color: rgba(29, 78, 216, 0.4);
  text-underline-offset: 2px;
  overflow-wrap: anywhere;
  word-break: break-word;
  cursor: pointer;
}

.analyze-user-bubble a.analyze-user-link:hover {
  color: #1E40AF;
  text-decoration-color: #1E40AF;
}

.analyze-composer-fade {
  background: linear-gradient(to top, #FFFFFF 60%, rgba(255, 255, 255, 0));
}

.lib-modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(16, 24, 40, 0.34);
  font-family: var(--font-sans);
}

.lib-modal-overlay--right {
  align-items: stretch;
  justify-content: flex-end;
  padding: 12px;
}

.lib-modal-shell-root {
  display: flex;
  flex-direction: column;
  width: min(94vw, 1120px);
  height: min(82dvh, 680px);
  max-height: min(82dvh, 680px);
  margin: 0 auto;
  background: #fff;
  border-radius: 24px;
  overflow: hidden;
  box-shadow: 0 1px 2px rgba(16,24,40,0.04), 0 0 0 1px rgba(16,24,40,0.06), 0 24px 48px rgba(16,24,40,0.12);
  font-family: var(--font-sans);
}

.lib-modal-cat-btn {
  width: 100%;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 12px;
  border: none;
  border-radius: 9999px;
  background: transparent;
  color: #667085;
  font-size: 13px;
  font-weight: 500;
  text-align: left;
  cursor: pointer;
  transition: background 150ms ease, color 150ms ease;
}
.lib-modal-cat-btn:hover {
  background: #F7F8FB;
  color: #1a1a1a;
}
.lib-modal-cat-btn.is-active {
  background: #111827;
  color: #fff;
  font-weight: 600;
}

.lib-modal-search {
  width: 100%;
  border-radius: 9999px;
  border: 1px solid #e5e7eb;
  background: #fff;
  padding: 10px 40px 10px 40px;
  font-size: 13px;
  color: #1a1a1a;
  outline: none;
  transition: box-shadow 150ms ease, border-color 150ms ease;
}
.lib-modal-search::placeholder { color: #98A2B3; }
.lib-modal-search:focus {
  border-color: #d0d5dd;
  box-shadow: 0 0 0 3px rgba(79, 91, 217, 0.08);
}

.lib-modal-list-item {
  padding: 16px 24px;
  cursor: pointer;
  border-bottom: 1px solid rgba(16,24,40,0.06);
  transition: background 120ms ease;
}
.lib-modal-list-item:hover { background: #F7F8FB; }
.lib-modal-list-item.is-selected { background: #F7F8FB; }

/* Thin vertical rule between the two groups */
.acb-divider {
  width: 1px;
  height: 20px;
  background: rgba(16,24,40,0.09);
  margin: 0 16px;
  flex-shrink: 0;
}

/* ── Below-composer settings row ────────────────────────────────────────
   Two compact inline dropdowns: "Output: Narrative ▾  ·  Documents: Combined ▾"
   Intentionally quiet — muted text, no backgrounds, no borders.
   ────────────────────────────────────────────────────────────────────── */
.analyze-settings-row {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  margin-top: 9px;
}

.analyze-settings-dot {
  font-size: 13px;
  color: #D0D5DD;
  line-height: 1;
  user-select: none;
  margin: 0 2px;
}

/* ── Each setting control ────────────────────────────────────────── */
.analyze-setting-root {
  position: relative;
  display: inline-flex;
  align-items: center;
}

.analyze-setting-trigger {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 6px;
  border: none;
  border-radius: 8px;
  background: transparent;
  cursor: pointer;
  transition: background 130ms ease;
  line-height: 1;
}
.analyze-setting-trigger:hover:not(:disabled) {
  background: rgba(16,24,40,0.05);
}
.analyze-setting-trigger:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.analyze-setting-label {
  font-size: 12.5px;
  font-weight: 400;
  color: #98A2B3;
  white-space: nowrap;
}

.analyze-setting-value {
  font-size: 12.5px;
  font-weight: 600;
  color: #344054;
  white-space: nowrap;
}

.analyze-setting-chevron {
  width: 11px;
  height: 11px;
  color: #98A2B3;
  flex-shrink: 0;
  transition: transform 160ms ease;
}
.analyze-setting-chevron.is-open {
  transform: rotate(180deg);
}

/* ── Dropdown menu ───────────────────────────────────────────────── */
.analyze-setting-menu {
  position: absolute;
  top: calc(100% + 6px);
  left: 50%;
  transform: translateX(-50%);
  min-width: 130px;
  background: #ffffff;
  border-radius: 14px;
  padding: 5px;
  box-shadow:
    0 1px 2px rgba(16,24,40,0.04),
    0 0 0 1px rgba(16,24,40,0.07),
    0 8px 24px rgba(16,24,40,0.10);
  z-index: 9999;
  animation: analyze-setting-in 130ms ease;
}

@keyframes analyze-setting-in {
  from { opacity: 0; transform: translateX(-50%) translateY(-3px) scale(0.98); }
  to   { opacity: 1; transform: translateX(-50%) translateY(0)    scale(1);    }
}

.analyze-setting-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  padding: 7px 10px;
  border: none;
  border-radius: 9px;
  background: transparent;
  cursor: pointer;
  font-size: 12.5px;
  font-weight: 500;
  color: #344054;
  text-align: left;
  transition: background 110ms ease;
}
.analyze-setting-item:hover {
  background: #F7F8FB;
}
.analyze-setting-item.is-active {
  background: #EEF2FF;
  color: #1a1a1a;
  font-weight: 600;
}

.analyze-setting-check {
  font-size: 11px;
  color: #4F5BD9;
  font-weight: 700;
  margin-left: 8px;
  flex-shrink: 0;
}

/* ── Collapsible Thinking / Work Steps disclosure (minimal editorial typography) ── */
.analyze-thinking {
  margin-bottom: 10px;
  border: none;
  border-radius: 0;
  background: transparent;
}

.analyze-thinking-trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  width: fit-content;
  max-width: 100%;
  padding: 2px 0;
  margin: 0;
  border: none;
  border-radius: 0;
  background: transparent;
  text-align: left;
  cursor: pointer;
  color: #6B7280;
  line-height: 18px;
  transition: color 140ms ease;
}
.analyze-thinking-trigger:disabled {
  cursor: default;
}
.analyze-thinking-trigger:not(:disabled):hover,
.analyze-thinking.is-open .analyze-thinking-trigger:not(:disabled) {
  background: transparent;
  color: #111827;
}
.analyze-thinking-trigger:not(:disabled):hover .analyze-thinking-title:not(.analyze-status-shimmer),
.analyze-thinking.is-open .analyze-thinking-trigger:not(:disabled) .analyze-thinking-title:not(.analyze-status-shimmer) {
  color: #111827;
}
.analyze-thinking-trigger:not(:disabled):hover .analyze-thinking-chevron {
  color: #4B5563;
}

.analyze-thinking-chevron {
  display: block;
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  color: #9CA3AF;
  transition: transform 200ms cubic-bezier(0.32, 0.72, 0, 1), color 140ms ease;
}
.analyze-thinking-chevron.is-open {
  transform: rotate(180deg);
}

.analyze-thinking-title {
  flex: 0 1 auto;
  min-width: 0;
  font-size: 13px;
  font-weight: 500;
  color: #6B7280;
  letter-spacing: -0.01em;
  line-height: 18px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.analyze-thinking-title.analyze-status-shimmer {
  font-size: 13px;
  font-weight: 500;
  letter-spacing: -0.01em;
  line-height: 18px;
  background: linear-gradient(
    90deg,
    #9CA3AF 0%,
    #9CA3AF 35%,
    #1F2937 50%,
    #9CA3AF 65%,
    #9CA3AF 100%
  );
  background-size: 220% 100%;
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  animation: analyze-status-shimmer 2s linear infinite;
}

.analyze-thinking-meta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  line-height: 18px;
}

.analyze-thinking-timer {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: #6B7280;
}

.analyze-thinking-collapse {
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  transition:
    grid-template-rows 240ms cubic-bezier(0.32, 0.72, 0, 1),
    opacity 200ms ease;
}
.analyze-thinking-collapse.is-open {
  grid-template-rows: 1fr;
  opacity: 1;
}
.analyze-thinking-collapse-inner {
  overflow: hidden;
}

.analyze-thinking-list {
  list-style: none;
  margin: 6px 0 4px 2px;
  padding: 2px 0 2px 12px;
  border-left: 1.5px solid #E5E7EB;
  max-height: 260px;
  overflow-y: auto;
  scrollbar-width: thin;
  background: transparent;
}

@keyframes analyze-step-in {
  from { opacity: 0; transform: translateY(4px); }
  to   { opacity: 1; transform: translateY(0); }
}

.analyze-thinking-step {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 4px 0;
  animation: analyze-step-in 220ms cubic-bezier(0.16, 1, 0.3, 1) both;
}

.analyze-thinking-step-dot {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 18px;
  flex-shrink: 0;
  margin-top: 0;
  background: transparent;
  border: none;
}
.analyze-thinking-step-dot svg {
  display: block;
  flex-shrink: 0;
}

.analyze-thinking-step-body {
  min-width: 0;
  flex: 1;
}

.analyze-thinking-step-label {
  margin: 0;
  font-size: 12.5px;
  font-weight: 450;
  line-height: 18px;
  color: #4B5563;
}
.analyze-thinking-step.is-running .analyze-thinking-step-label {
  color: #111827;
  font-weight: 500;
}

.analyze-thinking-step-detail {
  margin: 2px 0 0 0;
  font-size: 11.5px;
  line-height: 1.42;
  color: #6B7280;
}
.analyze-thinking-step-detail.is-warn {
  color: #92400E;
}

@media (prefers-reduced-motion: reduce) {
  .analyze-thinking-step,
  .analyze-report-prose.is-streaming *::after {
    animation: none;
  }
  .analyze-thinking-collapse {
    transition: none;
  }
}
`;
