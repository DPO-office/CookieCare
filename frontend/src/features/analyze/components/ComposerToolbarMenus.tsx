import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronRight,
  FolderLock,
  FolderUp,
  Lock,
  ShieldCheck,
  Upload,
  X,
} from "lucide-react";
import { ConnectorIcon, GoogleDriveIcon } from "../../connectors/ConnectorIcons";
import type { ConnectorId } from "../../connectors/api";

/** An app an administrator added (MCP), with whether this user connected it. */
export interface ComposerConnectorApp {
  id: ConnectorId;
  name: string;
  description: string;
  connected: boolean;
  /** Call from the click itself (a sign-in popup must open synchronously). */
  onConnect: () => void;
}

/* ── Custom crisp toolbar icons ─────────────────────────────────────────── */

function AddPlusIcon({ open }: { open: boolean }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      className={`analyze-add-icon${open ? " is-open" : ""}`}
      aria-hidden="true"
    >
      <path
        d="M8 3.25V12.75M3.25 8H12.75"
        stroke="currentColor"
        strokeWidth="1.85"
        strokeLinecap="round"
      />
    </svg>
  );
}

function ConnectorsLogoIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <rect x="2.5" y="2.5" width="6" height="6" rx="1.75" stroke="currentColor" strokeWidth="1.6" />
      <rect x="11.5" y="11.5" width="6" height="6" rx="1.75" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="14.5" cy="5.5" r="2.75" stroke="currentColor" strokeWidth="1.6" />
      <path
        d="M8.5 5.5H11.5M5.5 8.5V12.5C5.5 13.6046 6.39543 14.5 7.5 14.5H11.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}

function SkillsLogoIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path
        d="M10 2.5L16.75 6.25L10 10L3.25 6.25L10 2.5Z"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      <path
        d="M3.25 10.25L10 14L16.75 10.25"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M3.25 13.75L10 17.5L16.75 13.75"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** The circular loading ring used around the LORA mark, sized to a toolbar button. */
function ButtonLoadingRing() {
  return (
    <svg className="pointer-events-none absolute -inset-[3px] h-[calc(100%+6px)] w-[calc(100%+6px)] animate-spin text-[#4F5BD9]"
      viewBox="0 0 42 42" fill="none" aria-hidden="true">
      <circle cx="21" cy="21" r="19.5" stroke="currentColor" strokeOpacity="0.16" strokeWidth="2" />
      <path d="M 21 1.5 A 19.5 19.5 0 0 1 40.5 21" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  );
}

/* ── Connector brand SVG icons ──────────────────────────────────────────── */

function OneDriveIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M10.2 8.2C11.3 6.8 13 6 14.9 6C17.8 6 20.2 8.1 20.7 10.9C22 11.4 23 12.7 23 14.2C23 16.3 21.3 18 19.2 18H6.5C3.5 18 1 15.6 1 12.6C1 9.9 3 7.6 5.6 7.3C6.8 6.4 8.6 6.8 10.2 8.2Z"
        fill="#0364B8"
      />
      <path
        d="M14.9 6C13 6 11.3 6.8 10.2 8.2L14.8 12.5L20.7 10.9C20.2 8.1 17.8 6 14.9 6Z"
        fill="#0078D4"
      />
      <path
        d="M6.5 18H19.2C20.9 18 22.3 16.9 22.8 15.4L14.8 12.5L6.5 18Z"
        fill="#28A8EA"
      />
    </svg>
  );
}

function DocuSignIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="2.5" y="2.5" width="19" height="19" rx="4.5" fill="#4C00FF" />
      <path
        d="M7.5 12.5L10.5 15.5L16.5 9"
        stroke="#FFFFFF"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function GmailIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="2.5" y="4.5" width="19" height="15" rx="2.5" fill="#FFFFFF" stroke="#E4E7EC" strokeWidth="1.2" />
      <path d="M3.5 6.5L12 13L20.5 6.5" stroke="#EA4335" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M3.5 6.5V17.5" stroke="#4285F4" strokeWidth="2.1" strokeLinecap="round" />
      <path d="M20.5 6.5V17.5" stroke="#34A853" strokeWidth="2.1" strokeLinecap="round" />
    </svg>
  );
}

function SlackIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M6.5 14.5A1.75 1.75 0 1 1 4.75 12.75H6.5V14.5ZM7.4 14.5A1.75 1.75 0 1 1 10.9 14.5V19A1.75 1.75 0 1 1 7.4 19V14.5Z" fill="#E01E5A" />
      <path d="M9.5 6.5A1.75 1.75 0 1 1 11.25 4.75V6.5H9.5ZM9.5 7.4A1.75 1.75 0 1 1 9.5 10.9H5A1.75 1.75 0 1 1 5 7.4H9.5Z" fill="#36C5F0" />
      <path d="M17.5 9.5A1.75 1.75 0 1 1 19.25 11.25H17.5V9.5ZM16.6 9.5A1.75 1.75 0 1 1 13.1 9.5V5A1.75 1.75 0 1 1 16.6 5V9.5Z" fill="#2EB67D" />
      <path d="M14.5 17.5A1.75 1.75 0 1 1 12.75 19.25V17.5H14.5ZM14.5 16.6A1.75 1.75 0 1 1 14.5 13.1H19A1.75 1.75 0 1 1 19 16.6H14.5Z" fill="#ECB22E" />
    </svg>
  );
}

/* ── Connector catalog ──────────────────────────────────────────────────── */

interface ConnectorApp {
  id: string;
  name: string;
  subtitle: string;
  category: string;
  scopes: string[];
  icon: React.ReactNode;
}

const CONNECTOR_APPS: ConnectorApp[] = [
  {
    id: "google-drive",
    name: "Google Drive",
    subtitle: "Import contracts, Docs & PDFs",
    category: "Cloud Storage",
    scopes: ["Read-only access to files you explicitly select", "Export redlined Google Docs back to Drive"],
    icon: <GoogleDriveIcon />,
  },
  {
    id: "onedrive",
    name: "OneDrive & SharePoint",
    subtitle: "Microsoft 365 documents & libraries",
    category: "Cloud Storage",
    scopes: ["Browse and attach files from SharePoint sites", "Read Word (.docx) and PDF documents"],
    icon: <OneDriveIcon />,
  },
  {
    id: "docusign",
    name: "DocuSign",
    subtitle: "Pull envelopes & executed agreements",
    category: "CLM & eSign",
    scopes: ["List completed and in-flight envelopes", "Import agreement PDFs for compliance review"],
    icon: <DocuSignIcon />,
  },
  {
    id: "gmail",
    name: "Gmail",
    subtitle: "Import contract attachments from threads",
    category: "Email",
    scopes: ["Search threads for contract attachments", "Read-only access to selected messages"],
    icon: <GmailIcon />,
  },
  {
    id: "slack",
    name: "Slack",
    subtitle: "Share review summaries & alerts",
    category: "Messaging",
    scopes: ["Post redline review summaries to chosen channels", "Import shared contract files"],
    icon: <SlackIcon />,
  },
];

/* ── Connector Auth Modal ───────────────────────────────────────────────── */

function ConnectorAuthModal({
  connector,
  onClose,
}: {
  connector: ConnectorApp;
  onClose: () => void;
}) {
  const [clickedConnect, setClickedConnect] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return createPortal(
    <div
      className="analyze-connector-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="connector-modal-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="analyze-connector-modal">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#EAECF0] bg-[#F9FAFB]">
              {connector.icon}
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 id="connector-modal-title" className="text-[15px] font-semibold text-[#101828]">
                  Connect {connector.name}
                </h3>
                <span className="rounded-full bg-[#EEF2FF] px-2 py-0.5 text-[10.5px] font-semibold text-[#4F5BD9]">
                  Coming soon
                </span>
              </div>
              <p className="mt-0.5 text-[12.5px] text-[#667085]">{connector.subtitle}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[#98A2B3] transition-colors hover:bg-[#F2F4F7] hover:text-[#344054]"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-4 rounded-xl border border-[#EAECF0] bg-[#F9FAFB] p-3.5">
          <div className="mb-2 flex items-center gap-1.5 text-[11.5px] font-semibold uppercase tracking-[0.04em] text-[#475467]">
            <ShieldCheck className="h-3.5 w-3.5 text-[#4F5BD9]" />
            <span>Requested permissions</span>
          </div>
          <ul className="space-y-1.5">
            {connector.scopes.map((scope) => (
              <li key={scope} className="flex items-start gap-2 text-[12.5px] text-[#344054]">
                <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#4F5BD9]" />
                <span>{scope}</span>
              </li>
            ))}
          </ul>
        </div>

        {clickedConnect && (
          <div className="mt-3 flex items-start gap-2 rounded-xl border border-[#E0E7FF] bg-[#EEF2FF]/70 px-3 py-2.5 text-[12px] text-[#3730A3]">
            <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              OAuth authorization for <strong>{connector.name}</strong> is not enabled in this workspace yet. Once your
              admin configures OAuth credentials, you will be redirected here to sign in and authorize access.
            </span>
          </div>
        )}

        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-[#E4E7EC] bg-white px-3.5 py-2 text-[12.5px] font-medium text-[#344054] transition-colors hover:bg-[#F9FAFB]"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => setClickedConnect(true)}
            className="primary-gradient inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-[12.5px] font-semibold text-white shadow-xs transition-opacity hover:opacity-90"
          >
            <span>Authorize {connector.name}</span>
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

/* ── Main Toolbar Menus Component ───────────────────────────────────────── */

type OpenMenu = "add" | "connectors" | "skills" | null;

export interface ComposerToolbarMenusProps {
  onAttachFiles: () => void;
  onOpenVault?: () => void;
  skillOptions?: { value: string; label: string }[];
  skillId?: string;
  draftSkillCount?: number;
  onSetSkill?: (skillId: string) => void;
  onOpenSkills?: () => void;
  disabled?: boolean;
  isUploading?: boolean;
  /** Open dropdowns upward when anchored near the bottom of the screen (follow-up bar). */
  openUpward?: boolean;
  /**
   * Real Google Drive import (connect if needed → Google Picker → import). Must be invoked synchronously from the
   * click so the sign-in popup is not blocked. When absent (connector not configured), Drive shows "Coming soon".
   */
  onAddFromDrive?: () => void;
  /** True while a Drive sign-in, pick or import is running. */
  driveBusy?: boolean;
  /** Drive is connected: no "Connect" pill, show the account instead. */
  driveConnected?: boolean;
  driveAccount?: string | null;
  /** Opens Settings → Connections. */
  onManageConnections?: () => void;
  connectorApps?: ComposerConnectorApp[];
}

export function ComposerToolbarMenus({
  onAttachFiles,
  onOpenVault,
  skillOptions = [],
  skillId = "",
  draftSkillCount = 0,
  onSetSkill,
  onOpenSkills,
  disabled = false,
  isUploading = false,
  openUpward = false,
  onAddFromDrive,
  driveBusy = false,
  driveConnected = false,
  driveAccount = null,
  onManageConnections,
  connectorApps = [],
}: ComposerToolbarMenusProps) {
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);
  const [activeConnector, setActiveConnector] = useState<ConnectorApp | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenMenu(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenu]);

  const menuDirectionClass = openUpward ? "is-upward" : "is-downward";
  const toggle = (menu: Exclude<OpenMenu, null>) =>
    setOpenMenu((prev) => (prev === menu ? null : menu));

  const openConnector = (id: string) => {
    setOpenMenu(null);
    if (id === "google-drive" && onAddFromDrive) {
      onAddFromDrive();
      return;
    }
    const found = CONNECTOR_APPS.find((c) => c.id === id) ?? CONNECTOR_APPS[0]!;
    setActiveConnector(found);
  };

  return (
    <>
      <div ref={rootRef} className="flex items-center gap-1.5">
        {/* 1. Add Sources (+) */}
        <div className="relative">
          <button
            type="button"
            disabled={disabled || isUploading || driveBusy}
            onClick={() => toggle("add")}
            className={`analyze-toolbar-btn${openMenu === "add" ? " is-open" : ""}`}
            aria-haspopup="menu"
            aria-expanded={openMenu === "add"}
            aria-busy={driveBusy}
            aria-label={driveBusy ? "Opening Google Drive" : "Add files, Vault items, or Drive documents"}
            title={driveBusy ? "Opening Google Drive" : "Add files & sources"}
          >
            <AddPlusIcon open={openMenu === "add"} />
          </button>
          {driveBusy && <ButtonLoadingRing />}

          {openMenu === "add" && (
            <div className={`analyze-popover-menu analyze-popover-menu--sources ${menuDirectionClass}`} role="menu" aria-label="Add files and sources">
              <div className="analyze-popover-header">
                <span className="analyze-popover-title">Add files &amp; sources</span>
              </div>

              <button
                type="button"
                role="menuitem"
                className="analyze-popover-item"
                onClick={() => {
                  setOpenMenu(null);
                  onAttachFiles();
                }}
              >
                <span className="analyze-popover-item-icon is-indigo">
                  <Upload className="h-[15px] w-[15px]" strokeWidth={1.9} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[12.5px] font-semibold text-[#101828]">Upload file</span>
                  <span className="block text-[11px] text-[#667085]">PDF, DOCX, or TXT from device</span>
                </span>
              </button>

              {onOpenVault && (
                <button
                  type="button"
                  role="menuitem"
                  className="analyze-popover-item"
                  onClick={() => {
                    setOpenMenu(null);
                    onOpenVault();
                  }}
                >
                  <span className="analyze-popover-item-icon is-indigo">
                    <FolderLock className="h-[15px] w-[15px]" strokeWidth={1.9} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[12.5px] font-semibold text-[#101828]">Add from Vault</span>
                    <span className="block text-[11px] text-[#667085]">Saved contracts, drafts &amp; folders</span>
                  </span>
                </button>
              )}

              <div className="my-1 h-px bg-[#F2F4F7]" />

              <button
                type="button"
                role="menuitem"
                className="analyze-popover-item"
                disabled={driveBusy}
                onClick={() => openConnector("google-drive")}
              >
                <span className="analyze-popover-item-icon">
                  <GoogleDriveIcon />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[12.5px] font-semibold text-[#101828]">Add from Google Drive</span>
                  <span className="block truncate text-[11px] text-[#667085]">
                    {driveConnected
                      ? driveAccount ? `Connected as ${driveAccount}` : "Pick Google Docs, PDFs or Word files"
                      : "Connect Drive to pick files"}
                  </span>
                </span>
                {!driveConnected && <span className="analyze-popover-connect-pill">Connect</span>}
              </button>

              <button
                type="button"
                role="menuitem"
                className="analyze-popover-item"
                onClick={() => openConnector("onedrive")}
              >
                <span className="analyze-popover-item-icon">
                  <OneDriveIcon />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[12.5px] font-semibold text-[#101828]">Add from OneDrive</span>
                  <span className="block text-[11px] text-[#667085]">SharePoint &amp; Microsoft 365</span>
                </span>
                <span className="analyze-popover-connect-pill">Connect</span>
              </button>
            </div>
          )}
        </div>

        {/* 2. Connectors */}
        <div className="relative">
          <button
            type="button"
            disabled={disabled}
            onClick={() => toggle("connectors")}
            className={`analyze-toolbar-btn${openMenu === "connectors" ? " is-open" : ""}`}
            aria-haspopup="menu"
            aria-expanded={openMenu === "connectors"}
            aria-label="Connectors"
            title="Connectors & apps"
          >
            <ConnectorsLogoIcon />
          </button>

          {openMenu === "connectors" && (
            <div
              className={`analyze-popover-menu analyze-popover-menu--wide ${menuDirectionClass}`}
              role="menu"
              aria-label="Connectors"
            >
              <div className="analyze-popover-header">
                <span className="analyze-popover-title">Connectors</span>
                <span className="analyze-popover-subtitle">Authorize apps to import &amp; sync</span>
              </div>

              <div className="space-y-0.5">
                {connectorApps.map((app) => (
                  <button
                    key={app.id}
                    type="button"
                    role="menuitem"
                    className="analyze-popover-item"
                    disabled={app.connected}
                    onClick={() => {
                      setOpenMenu(null);
                      app.onConnect();
                    }}
                  >
                    <span className="analyze-popover-item-icon"><ConnectorIcon connectorId={app.id} /></span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-[12.5px] font-semibold text-[#101828]">{app.name}</span>
                      <span className="block truncate text-[11px] text-[#667085]">
                        {app.connected ? "Connected · the assistant can use it" : app.description}
                      </span>
                    </span>
                    <span className="analyze-popover-connect-pill">{app.connected ? "Connected" : "Connect"}</span>
                  </button>
                ))}
                {CONNECTOR_APPS.map((app) => (
                  <button
                    key={app.id}
                    type="button"
                    role="menuitem"
                    className="analyze-popover-item"
                    onClick={() => openConnector(app.id)}
                  >
                    <span className="analyze-popover-item-icon">{app.icon}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-[12.5px] font-semibold text-[#101828]">{app.name}</span>
                      <span className="block truncate text-[11px] text-[#667085]">{app.subtitle}</span>
                    </span>
                    <span className="analyze-popover-connect-pill">
                      {app.id === "google-drive" && driveConnected ? "Add files" : "Connect"}
                    </span>
                  </button>
                ))}
              </div>

              {onManageConnections && (
                <>
                  <div className="my-1.5 h-px bg-[#F2F4F7]" />
                  <button
                    type="button"
                    role="menuitem"
                    className="analyze-popover-footer-btn"
                    onClick={() => {
                      setOpenMenu(null);
                      onManageConnections();
                    }}
                  >
                    <span className="flex-1 text-left">Manage connections…</span>
                    <ChevronRight className="h-3.5 w-3.5 opacity-60" />
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        {/* 3. Skills */}
        {(onOpenSkills || onSetSkill) && (
          <div className="relative">
            <button
              type="button"
              disabled={disabled}
              onClick={() => toggle("skills")}
              className={`analyze-toolbar-btn relative${openMenu === "skills" ? " is-open" : ""}${skillId ? " is-active" : ""}`}
              aria-haspopup="menu"
              aria-expanded={openMenu === "skills"}
              aria-label="Attach or manage skills"
              title={skillId ? "Skill attached — click to change" : "Attach skill"}
            >
              <SkillsLogoIcon />
              {(skillId || draftSkillCount > 0) && (
                <span
                  className="pointer-events-none absolute top-1 right-1 h-1.5 w-1.5 rounded-full ring-2 ring-white"
                  style={{ background: skillId ? "#4F5BD9" : "#D97706" }}
                />
              )}
            </button>

            {openMenu === "skills" && (
              <div
                className={`analyze-popover-menu analyze-popover-menu--wide ${menuDirectionClass}`}
                role="menu"
                aria-label="Skills"
              >
                <div className="analyze-popover-header">
                  <span className="analyze-popover-title">Skills</span>
                  <span className="analyze-popover-subtitle">Attach a review workflow or playbook</span>
                </div>

                <div className="max-h-56 space-y-0.5 overflow-y-auto">
                  {skillOptions.length === 0 ? (
                    <p className="px-2.5 py-3 text-center text-[12px] text-[#667085]">
                      No approved skills yet. Upload a skill package to get started.
                    </p>
                  ) : (
                    <>
                      {skillId && onSetSkill && (
                        <button
                          type="button"
                          role="menuitem"
                          className="analyze-popover-item"
                          onClick={() => {
                            onSetSkill("");
                            setOpenMenu(null);
                          }}
                        >
                          <span className="min-w-0 flex-1 text-[12.5px] font-medium text-[#667085]">
                            No skill (default analysis)
                          </span>
                        </button>
                      )}
                      {skillOptions.map((opt) => {
                        const isSelected = opt.value === skillId;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            role="menuitem"
                            className={`analyze-popover-item${isSelected ? " is-active" : ""}`}
                            onClick={() => {
                              onSetSkill?.(isSelected ? "" : opt.value);
                              setOpenMenu(null);
                            }}
                          >
                            <span className="analyze-popover-item-icon is-indigo">
                              <SkillsLogoIcon />
                            </span>
                            <span className="min-w-0 flex-1 truncate text-[12.5px] font-semibold text-[#101828]">
                              {opt.label}
                            </span>
                            {isSelected && <Check className="h-3.5 w-3.5 shrink-0 text-[#4F5BD9]" strokeWidth={2.4} />}
                          </button>
                        );
                      })}
                    </>
                  )}
                </div>

                {onOpenSkills && (
                  <>
                    <div className="my-1.5 h-px bg-[#F2F4F7]" />
                    <button
                      type="button"
                      role="menuitem"
                      className="analyze-popover-footer-btn"
                      onClick={() => {
                        setOpenMenu(null);
                        onOpenSkills();
                      }}
                    >
                      <FolderUp className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                      <span className="flex-1 text-left">
                        {draftSkillCount > 0
                          ? `Upload / approve skills (${draftSkillCount} draft)`
                          : "Upload or manage skills…"}
                      </span>
                      <ChevronRight className="h-3.5 w-3.5 opacity-60" />
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {activeConnector && (
        <ConnectorAuthModal connector={activeConnector} onClose={() => setActiveConnector(null)} />
      )}
    </>
  );
}
