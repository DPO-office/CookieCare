/**
 * Google Picker: Google's own file chooser, shown over the app. Files the user picks here are granted to this app
 * under the drive.file scope, which is the only Drive access the app has. The access token comes from a short-lived
 * picker session (never a refresh token).
 */
import type { GooglePickerConfig } from "./api";

declare global {
  interface Window {
    gapi?: { load: (name: string, options: { callback: () => void; onerror: () => void; timeout: number; ontimeout: () => void }) => void };
    google?: { picker?: any };
  }
}

const GAPI_SRC = "https://apis.google.com/js/api.js";

/** Types the import accepts: Google Docs (exported to .docx), PDF, Word and plain text. */
const PICKABLE_MIME_TYPES = [
  "application/vnd.google-apps.document",
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/msword",
  "text/plain",
  "text/markdown",
];

export interface PickedFile {
  id: string;
  name: string;
  mimeType: string;
}

let loading: Promise<void> | null = null;

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${src}"]`);
    if (existing?.dataset.loaded === "true") return resolve();
    const script = existing ?? document.createElement("script");
    script.addEventListener("load", () => { script.dataset.loaded = "true"; resolve(); }, { once: true });
    script.addEventListener("error", () => reject(new Error("Could not load Google Drive. Check your connection and try again.")), { once: true });
    if (!existing) {
      script.src = src;
      script.async = true;
      document.head.appendChild(script);
    }
  });
}

/** Loads Google's picker script ahead of time (safe to call repeatedly), so opening the picker does not wait on it. */
export function preloadGooglePicker(): Promise<void> {
  return loadGooglePicker();
}

function loadGooglePicker(): Promise<void> {
  if (window.google?.picker) return Promise.resolve();
  loading ??= (async () => {
    await loadScript(GAPI_SRC);
    await new Promise<void>((resolve, reject) => {
      const fail = () => reject(new Error("Could not load the Google Drive picker. Please try again."));
      window.gapi!.load("picker", { callback: resolve, onerror: fail, timeout: 15_000, ontimeout: fail });
    });
  })();
  loading.catch(() => { loading = null; });
  return loading;
}

/**
 * Shows the picker; resolves with the chosen files, or null if the user cancelled. `query` pre-fills the search
 * (used when the agent could not find a file the user named).
 */
export async function pickGoogleDriveFiles(config: GooglePickerConfig,
  options: { maxItems: number; title?: string; query?: string }): Promise<PickedFile[] | null> {
  await loadGooglePicker();
  const picker = window.google!.picker;
  const mimeTypes = PICKABLE_MIME_TYPES.join(",");
  // Optional view settings are applied only when this Picker version has them, so one missing method cannot break it.
  const call = (view: any, method: string, ...args: unknown[]) => (typeof view?.[method] === "function" ? view[method](...args) ?? view : view);
  // List mode shows full names and modified dates (the grid cuts names off).
  const docsView = (label: string) => {
    const view = new picker.DocsView(picker.ViewId.DOCS).setMimeTypes(mimeTypes);
    call(view, "setMode", picker.DocsViewMode?.LIST);
    call(view, "setLabel", label);
    return view;
  };
  const myDrive = docsView("My Drive").setIncludeFolders(true).setSelectFolderEnabled(false);
  if (options.query) call(myDrive, "setQuery", options.query);
  const starred = call(docsView("Starred"), "setStarred", true);
  const sharedDrives = docsView("Shared drives").setEnableDrives(true).setIncludeFolders(true).setSelectFolderEnabled(false);
  const recent = picker.ViewId.RECENTLY_PICKED ? call(new picker.View(picker.ViewId.RECENTLY_PICKED), "setMimeTypes", mimeTypes) : null;

  return new Promise((resolve) => {
    const builder = new picker.PickerBuilder()
      .addView(myDrive)
      .enableFeature(picker.Feature.MULTISELECT_ENABLED)
      .enableFeature(picker.Feature.SUPPORT_DRIVES)
      .setMaxItems(options.maxItems)
      .setOAuthToken(config.accessToken)
      .setDeveloperKey(config.developerKey)
      // The project number: what makes Google grant the picked files to this app under drive.file.
      .setAppId(config.appId)
      .setOrigin(window.location.origin)
      .setTitle(options.title ?? "Choose files")
      .setCallback((data: any) => {
        const action = data?.[picker.Response.ACTION];
        if (action === picker.Action.PICKED) {
          const docs: any[] = data[picker.Response.DOCUMENTS] ?? [];
          resolve(docs.map((doc) => ({
            id: String(doc[picker.Document.ID]),
            name: String(doc[picker.Document.NAME] ?? ""),
            mimeType: String(doc[picker.Document.MIME_TYPE] ?? ""),
          })));
        } else if (action === picker.Action.CANCEL) {
          resolve(null);
        }
      });
    if (recent) builder.addView(recent);
    builder.addView(starred).addView(sharedDrives);
    builder.build().setVisible(true);
  });
}
