import { Blocks } from "lucide-react";
import type { ConnectorId } from "./api";

export function GoogleDriveIcon({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M8.5 3.5L15.5 3.5L22 14.75L18.5 20.5L12 9.25L8.5 3.5Z" fill="#FBBC04" />
      <path d="M2 14.75L8.5 3.5L12 9.25L5.5 20.5L2 14.75Z" fill="#0F9D58" />
      <path d="M5.5 20.5L9 14.75H22L18.5 20.5H5.5Z" fill="#4285F4" />
    </svg>
  );
}

/** Built-in connectors have their brand mark; apps an administrator added share a generic app icon. */
export function ConnectorIcon({ connectorId, size = 18 }: { connectorId: ConnectorId; size?: number }) {
  if (connectorId === "google-drive") return <GoogleDriveIcon size={size} />;
  return <Blocks width={size} height={size} className="text-[#4F5BD9]" strokeWidth={1.8} aria-hidden="true" />;
}
