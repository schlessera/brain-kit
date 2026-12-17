import { useState } from "react";
import { eagerLazyChunk } from "../../lib/lazy-chunk.js";
import { LazyChunkBoundary } from "./lazy-chunk-boundary.js";

const SettingsPanel = eagerLazyChunk(() =>
  import("../settings/settings-panel.js").then((m) => ({ default: m.SettingsPanel })),
);
const FilePanel = eagerLazyChunk(() =>
  import("../files/file-panel.js").then((m) => ({ default: m.FilePanel })),
);

/**
 * Mount-once-opened lazy wrapper for SettingsPanel: zero chunk bytes or hooks
 * until first open, then stays mounted across close so Overlay focus restoration
 * behaves identically. Offline/stale chunk failures stay contained in a dialog
 * instead of unmounting the active page.
 */
export function LazySettingsPanel(props: { open: boolean; onClose: () => void }) {
  const [mounted, setMounted] = useState(props.open);
  const [failed, setFailed] = useState(false);
  if (props.open && !mounted) {
    setMounted(true);
    if (failed) setFailed(false);
  } else if (!props.open && failed) {
    setFailed(false);
    setMounted(false);
  }
  if (!mounted) return null;
  return (
    <LazyChunkBoundary
      label="settings-panel"
      variant="dialog"
      title="Settings"
      message="Couldn’t load Settings. Retry when back online."
      resetKeys={[props.open]}
      onError={() => setFailed(true)}
      onReset={() => setFailed(false)}
      onDismiss={() => {
        setFailed(false);
        setMounted(false);
        props.onClose();
      }}
    >
      <SettingsPanel {...props} />
    </LazyChunkBoundary>
  );
}

/**
 * Mount-once-opened lazy wrapper for FilePanel: zero chunk bytes or hooks
 * until first open, then stays mounted across close so close/focus effects
 * behave identically. Offline/stale chunk failures stay contained in a dialog
 * instead of unmounting the active page.
 */
export function LazyFilePanel(props: { open: boolean; onClose: () => void }) {
  const [mounted, setMounted] = useState(props.open);
  const [failed, setFailed] = useState(false);
  if (props.open && !mounted) {
    setMounted(true);
    if (failed) setFailed(false);
  } else if (!props.open && failed) {
    setFailed(false);
    setMounted(false);
  }
  if (!mounted) return null;
  return (
    <LazyChunkBoundary
      label="file-panel"
      variant="dialog"
      title="Files"
      message="Couldn’t load Files. Retry when back online."
      resetKeys={[props.open]}
      onError={() => setFailed(true)}
      onReset={() => setFailed(false)}
      onDismiss={() => {
        setFailed(false);
        setMounted(false);
        props.onClose();
      }}
    >
      <FilePanel {...props} />
    </LazyChunkBoundary>
  );
}
