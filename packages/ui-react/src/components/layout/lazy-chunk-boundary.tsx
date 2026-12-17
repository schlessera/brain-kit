import { useEffect, useState, type ReactNode } from "react";
import { Button, Callout } from "@schlessera/brain-ui-kit";
import { ErrorBoundary } from "./error-boundary.js";

/**
 * Fail-closed error boundary for code-split UI loaded through `eagerLazyChunk`.
 *
 * Pairing `eagerLazyChunk` (which never caches rejected imports) with this
 * boundary ensures transient or offline chunk failures:
 * 1. Never silently hide safety, integrity, or recovery surfaces (`message`
 *    renders in an inline `role="alert"` callout with an explicit `Retry`
 *    button unless `silent` is explicitly set for non-critical shell chrome).
 * 2. Automatically retry when the browser fires `online` or any `resetKeys`
 *    value changes, without needing a full page reload.
 */
export function LazyChunkBoundary({
  label,
  message,
  resetKeys,
  silent = false,
  onDismiss,
  children,
}: {
  /** Short log tag for console error reporting and `data-lazy-chunk-error`. */
  label: string;
  /** Visible fail-closed notice rendered when the chunk fails to load. */
  message?: string;
  /** Additional keys whose change resets the boundary and retries the chunk. */
  resetKeys?: readonly unknown[];
  /** Suppress visible fallback UI (non-critical shell chrome only); still retries on `online`. */
  silent?: boolean;
  /** Optional dismiss handler for modal error states. */
  onDismiss?: () => void;
  children: ReactNode;
}) {
  const [onlineRetry, setOnlineRetry] = useState(0);
  const [hasError, setHasError] = useState(false);

  useEffect(() => {
    if (!hasError || typeof window === "undefined") return;
    const onOnline = () => {
      setHasError(false);
      setOnlineRetry((n) => n + 1);
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [hasError]);

  const combinedResetKeys = resetKeys ? [onlineRetry, ...resetKeys] : [onlineRetry];

  return (
    <ErrorBoundary
      resetKeys={combinedResetKeys}
      onError={(error) => {
        setHasError(true);
        console.error(`[${label}] Failed to load component.`, error);
      }}
      fallback={({ reset }) => {
        if (silent) return null;
        return (
          <div role="alert" className="my-2 space-y-2" data-lazy-chunk-error={label}>
            <Callout
              tone="gold"
              icon="failed"
              text={message ?? "Couldn’t load this section. Retry when back online."}
            />
            <div className="flex flex-wrap gap-2">
              <Button
                label="Retry"
                tone="quiet"
                size="sm"
                block={false}
                reach
                onClick={() => {
                  setHasError(false);
                  reset();
                }}
              />
              {onDismiss ? (
                <Button
                  label="Close"
                  tone="ghost"
                  size="sm"
                  block={false}
                  reach
                  onClick={() => {
                    setHasError(false);
                    onDismiss();
                    reset();
                  }}
                />
              ) : null}
            </div>
          </div>
        );
      }}
    >
      {children}
    </ErrorBoundary>
  );
}
