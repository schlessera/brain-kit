import { useState } from "react";
import { eagerLazyChunk } from "../../lib/lazy-chunk.js";

const SettingsPanel = eagerLazyChunk(() =>
  import("../settings/settings-panel.js").then((m) => ({ default: m.SettingsPanel })),
);
const FilePanel = eagerLazyChunk(() =>
  import("../files/file-panel.js").then((m) => ({ default: m.FilePanel })),
);

/**
 * Mount-once-opened lazy wrapper for SettingsPanel: zero chunk bytes or hooks
 * until first open, then stays mounted across close so Overlay focus restoration
 * behaves identically.
 */
export function LazySettingsPanel(props: { open: boolean; onClose: () => void }) {
  const [mounted, setMounted] = useState(props.open);
  if (props.open && !mounted) setMounted(true);
  if (!mounted) return null;
  return <SettingsPanel {...props} />;
}

/**
 * Mount-once-opened lazy wrapper for FilePanel: zero chunk bytes or hooks
 * until first open, then stays mounted across close so close/focus effects
 * behave identically.
 */
export function LazyFilePanel(props: { open: boolean; onClose: () => void }) {
  const [mounted, setMounted] = useState(props.open);
  if (props.open && !mounted) setMounted(true);
  if (!mounted) return null;
  return <FilePanel {...props} />;
}
