/**
 * router/index.tsx — Application route tree.
 *
 * Structure:
 *   /login                  → AuthPage  (public, no layout)
 *   /                       → ProtectedRoute
 *     /                     → AppLayout  (persistent shell — sidebar never remounts)
 *       /dashboard          → DashboardHome
 *       /analyze            → InteractAnalyze
 *       /drafting           → DraftAgreement
 *       /ask-lawyer         → AskAILawyer
 *       /negotiate          → NegotiateHub
 *       /compare            → LORAAI (compare mode)
 *       /vault              → LibraryManager
 *       /queue              → QueueManager
 *       /workspace          → LORAAI (workspace mode)
 *       /cookie-scanner     → CookieScanner
 *       /dpa-reviewer       → DPAReviewer
 *       /vendor-review      → VendorReview
 *       /vulnerability-scanner → VulnerabilityScannerView
 *       /ai-ethics          → AIEthicsScore
 *       /ai-tools-inventory → AIToolsInventory
 *       /settings           → SettingsView
 *       /admin              → AdminRoute
 *         /admin            → AdminPanel
 *         /knowledge-base   → IngestionHome (upload + sources)
 *         /knowledge-base/:sourceId/:versionId → VersionPage (progress → review)
 *   *                       → redirect to /dashboard
 */

import { lazy, Suspense, type ReactNode } from "react";
import { createBrowserRouter, Navigate } from "react-router-dom";

import ProtectedRoute from "./ProtectedRoute";
import AdminRoute from "./AdminRoute";
import AppLayout from "./AppLayout";

const AuthPage = lazy(() => import("../features/auth/AuthPage"));
const DashboardHome = lazy(() => import("../features/dashboard/DashboardHome"));
const CookieScanner = lazy(() => import("../features/cookieScanner"));
const InteractAnalyze = lazy(() => import("../features/analyze"));
const DraftAgreement = lazy(() => import("../features/drafting"));
const AskAILawyer = lazy(() => import("../features/askAILawyer"));
const NegotiateHub = lazy(() => import("../features/negotiate"));
const QueueManager = lazy(() => import("../features/queue"));
const LibraryManager = lazy(() => import("../features/vault"));
const SkillsPage = lazy(() => import("../features/skills/SkillsPage"));
const VulnerabilityScannerView = lazy(() => import("../features/vulnerabilityScanner"));
const DPAReviewer = lazy(() => import("../features/dpaReviewer"));
const VendorReview = lazy(() => import("../features/vendorReview"));
const AIEthicsScore = lazy(() => import("../features/aiEthics"));
const AIToolsInventory = lazy(() => import("../features/aiToolsInventory"));
const LORAAI = lazy(() => import("../features/loraAI"));
const SettingsView = lazy(() => import("../features/settings"));
const AdminPanel = lazy(() => import("../features/admin"));
const IngestionHome = lazy(() => import("../features/knowledgeBase/IngestionHome"));
const VersionPage = lazy(() => import("../features/knowledgeBase/VersionPage"));
const LegacyReviewRedirect = lazy(() =>
  import("../features/knowledgeBase/VersionPage").then((m) => ({ default: m.LegacyReviewRedirect }))
);

function RouteFallback() {
  return (
    <div className="dpa-results-bg flex flex-1 min-h-0 items-center justify-center">
      <div className="h-5 w-5 animate-spin rounded-full border-2 border-[#C7D2FE] border-t-[#4F5BD9]" />
    </div>
  );
}

function withSuspense(node: ReactNode) {
  return <Suspense fallback={<RouteFallback />}>{node}</Suspense>;
}

export const router = createBrowserRouter([
  // ── Public ────────────────────────────────────────────────────────────────
  {
    path: "/login",
    element: withSuspense(<AuthPage />),
  },

  // ── Protected (persistent layout) ─────────────────────────────────────────
  {
    element: <ProtectedRoute />,
    children: [
      {
        element: <AppLayout />,
        children: [
          // Index → dashboard
          { index: true, element: <Navigate to="/dashboard" replace /> },

          { path: "dashboard",    element: withSuspense(<DashboardHome />) },
          { path: "analyze",      element: withSuspense(<InteractAnalyze />) },
          { path: "drafting",     element: withSuspense(<DraftAgreement />) },
          { path: "ask-lawyer",   element: withSuspense(<AskAILawyer />) },
          { path: "negotiate",    element: withSuspense(<NegotiateHub />) },
          { path: "compare",      element: withSuspense(<LORAAI mode="compare" />) },
          { path: "vault",        element: withSuspense(<LibraryManager />) },
          { path: "skills",       element: withSuspense(<SkillsPage />) },
          { path: "queue",        element: withSuspense(<QueueManager />) },
          { path: "workspace",    element: withSuspense(<LORAAI mode="workspace" />) },
          { path: "cookie-scanner",         element: withSuspense(<CookieScanner />) },
          { path: "dpa-reviewer",           element: withSuspense(<DPAReviewer />) },
          { path: "vendor-review",          element: withSuspense(<VendorReview />) },
          { path: "vulnerability-scanner",  element: withSuspense(<VulnerabilityScannerView />) },
          { path: "ai-ethics",              element: withSuspense(<AIEthicsScore />) },
          { path: "ai-tools-inventory",     element: withSuspense(<AIToolsInventory />) },
          { path: "settings",               element: withSuspense(<SettingsView />) },
          { path: "knowledge-base/review/:sourceId/:versionId", element: withSuspense(<LegacyReviewRedirect />) },

          // Admin — second role guard, nested so AppLayout still renders
          {
            element: <AdminRoute />,
            children: [
              { path: "admin", element: withSuspense(<AdminPanel />) },
              { path: "knowledge-base", element: withSuspense(<IngestionHome />) },
              { path: "knowledge-base/:sourceId/:versionId", element: withSuspense(<VersionPage />) },
            ],
          },

          // Catch-all for authenticated users
          { path: "*", element: <Navigate to="/dashboard" replace /> },
        ],
      },
    ],
  },

  // ── Public catch-all — redirect to login (router handles auth redirect) ───
  { path: "*", element: <Navigate to="/login" replace /> },
]);
