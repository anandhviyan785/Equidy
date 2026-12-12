import { useSyncExternalStore } from "react";
import { CloudOff } from "lucide-react";
import { onSyncState, syncError } from "@/lib/sync";
import { useStorageHealth } from "@/store";

const STORAGE_FULL = "This browser's storage is full, so your latest changes may be lost on reload. Delete old chats to free space.";

/** Tells the user when their portfolio and chats are not being saved. */
export function SyncNotice() {
  const syncMessage = useSyncExternalStore(onSyncState, syncError, () => "");
  const storageFull = useStorageHealth((s) => s.full);
  const message = syncMessage || (storageFull ? STORAGE_FULL : "");
  // The live region stays mounted so screen readers announce the message when it appears.
  return (
    <div role="status">
      {message && (
        <p className="flex items-center gap-2 border-b border-line bg-elevated px-4 py-2 text-xs text-down">
          <CloudOff className="h-3.5 w-3.5 shrink-0" aria-hidden />
          {message}
        </p>
      )}
    </div>
  );
}
