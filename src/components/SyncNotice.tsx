import { useSyncExternalStore } from "react";
import { CloudOff } from "lucide-react";
import { onSyncState, syncError } from "@/lib/sync";

/** Tells the user when their portfolio and chats are not reaching their account. */
export function SyncNotice() {
  const message = useSyncExternalStore(onSyncState, syncError, () => "");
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
