import { useEffect, useRef, useState } from "react";
import { PhotoSetViewer } from "@schlessera/brain-ui-kit";
import { photoGone } from "../../lib/photo-set.js";
import { useBrainUiRoot } from "../../root-context.js";

/** After this long without an answer about a photo, it is one that could not be loaded. */
const REASON_TIMEOUT_MS = 10_000;

/**
 * The photos of a sent set, by their own numbers (#6586). Mounted per
 * opening, so a photo that could not be shown is asked for again the next
 * time. Every picture is the stored photo itself, in the strip as well: the
 * host makes no small previews, and the kit mounts only the pictures at and
 * near the shown one, so only those are requested.
 */
export function SentPhotoViewer({
  url,
  numbers,
  size,
  onClose,
}: {
  /** Where the host lists the set's photos; one photo is at `/{number}` under it. */
  url: string;
  /** Ascending. A gap is a photo that was deleted before sending. */
  numbers: readonly number[];
  size: string;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState(numbers[0] ?? 1);
  const root = useBrainUiRoot();
  /** The photos that did not load: whether the host says it does not have them. */
  const [lost, setLost] = useState<ReadonlyMap<number, "missing" | "failed">>(new Map());
  const asking = useRef(new Set<number>());
  const closed = useRef<AbortController>(null);
  useEffect(() => {
    const controller = (closed.current = new AbortController());
    return () => controller.abort();
  }, []);
  const askWhy = async (number: number) => {
    const viewer = closed.current?.signal;
    if (!viewer || asking.current.has(number)) return;
    asking.current.add(number);
    const signal = AbortSignal.any([viewer, AbortSignal.timeout(REASON_TIMEOUT_MS)]);
    const gone = await photoGone(root, `${url}/${number}`, signal);
    asking.current.delete(number);
    if (!viewer.aborted) setLost((now) => new Map(now).set(number, gone ? "missing" : "failed"));
  };
  return (
    <PhotoSetViewer
      open
      mode="sent"
      photos={numbers.map((number) => ({
        number,
        src: `${url}/${number}`,
        thumb: `${url}/${number}`,
        missing: lost.get(number) === "missing",
        failed: lost.get(number) === "failed",
      }))}
      size={size}
      selected={selected}
      onSelect={setSelected}
      onClose={onClose}
      onLoadError={(number) => void askWhy(number)}
      onReload={(number) => setLost((now) => new Map([...now].filter(([each]) => each !== number)))}
    />
  );
}
