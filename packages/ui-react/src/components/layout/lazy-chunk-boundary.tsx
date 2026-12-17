import { useEffect, useState, type ReactNode } from "react";
import { Button, Callout, Overlay } from "@schlessera/brain-ui-kit";
import { ErrorBoundary } from "./error-boundary.js";

/**
 * Fail-closed error boundary for code-split UI loaded through `eagerLazyChunk`.
 *
 * Pairing `eagerLazyChunk` (which never caches rejected imports) with this
 * boundary ensures transient or offline chunk failures:
 * 1. Never silently hide safety, integrity, or recovery surfaces (`message`
 *    renders in an inline `role="alert"` callout or a centered modal `Overlay`
 *    when `variant="dialog"`, with an explicit `Retry` button unless `silent`
 *    is explicitly set for non-critical shell chrome).
 * 2. Automatically retry when the browser fires `online` or any `resetKeys`
 *    value changes, without needing a full page reload.
 */
export function LazyChunkBoundary({
  label,
  title,
  message,
  variant = "inline",
  resetKeys,
  silent = false,
  onError,
  onDismiss,
  children,
}: {
  /** Short log tag for console error reporting and `data-lazy-chunk-error`. */
  label: string;
  /** Dialog title used when `variant="dialog"`. */
  title?: string;
  /** Visible fail-closed notice rendered when the chunk fails to load. */
  message?: string;
  /** Render inline (default) or inside a modal `Overlay` dialog above full-viewport layouts. */
  variant?: "inline" | "dialog";
  /** Additional keys whose change resets the boundary and retries the chunk. */
  resetKeys?: readonly unknown[];
  /** Suppress visible fallback UI (non-critical shell chrome only); still retries on `online`. */
  silent?: boolean;
  /** Optional notification when the boundary catches an error. */
  onError?: (error: unknown) => void;
  /** Optional dismiss handler for modal/panel error states. */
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
        onError?.(error);
        console.error(`[${label}] Failed to load component.`, error);
      }}
      fallback={({ reset }) => {
        if (silent) return null;
        const notice = message ?? "Couldn’t load this section. Retry when back online.";
        const retry = () => {
          setHasError(false);
          reset();
        };
        const dismiss = () => {
          setHasError(false);
          onDismiss?.();
          reset();
        };
        if (variant === "dialog") {
          return (
            <Overlay
              open
              variant="dialog"
              size="sm"
              title={title ?? "Couldn’t open view"}
              onClose={dismiss}
            >
              <div role="alert" className="space-y-3" data-lazy-chunk-error={label}>
                <p className="text-sm text-muted-foreground">{notice}</p>
                <div className="flex flex-wrap justify-end gap-2">
                  <Button
                    label="Retry"
                    tone="primary"
                    size="md"
                    block={false}
                    reach
                    onClick={retry}
                  />
                  {onDismiss ? (
                    <Button
                      label="Close"
                      tone="ghost"
                      size="md"
                      block={false}
                      reach
                      onClick={dismiss}
                    />
                  ) : null}
                </div>
              </div>
            </Overlay>
          );
        }
        return (
          <div role="alert" className="my-2 space-y-2" data-lazy-chunk-error={label}>
            <Callout tone="gold" icon="failed" text={notice} />
            <div className="flex flex-wrap gap-2">
              <Button label="Retry" tone="quiet" size="sm" block={false} reach onClick={retry} />
              {onDismiss ? (
                <Button
                  label="Close"
                  tone="ghost"
                  size="sm"
                  block={false}
                  reach
                  onClick={dismiss}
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
