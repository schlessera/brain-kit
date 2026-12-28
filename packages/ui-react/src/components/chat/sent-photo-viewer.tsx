import { useState } from "react";
import { PhotoSetViewer } from "@schlessera/brain-ui-kit";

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
  const [missing, setMissing] = useState<readonly number[]>([]);
  return (
    <PhotoSetViewer
      open
      mode="sent"
      photos={numbers.map((number) => ({
        number,
        src: `${url}/${number}`,
        thumb: `${url}/${number}`,
        missing: missing.includes(number),
      }))}
      size={size}
      selected={selected}
      onSelect={setSelected}
      onClose={onClose}
      onLoadError={(number) => setMissing((now) => (now.includes(number) ? now : [...now, number]))}
      onReload={(number) => setMissing((now) => now.filter((each) => each !== number))}
    />
  );
}
