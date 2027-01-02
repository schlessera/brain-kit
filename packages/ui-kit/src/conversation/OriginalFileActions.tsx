import { Button } from "../primitives/Button.js";

/**
 * The original behind a picture, for the head of the viewer that shows it
 * (#4015): its name and facts, with the ways to it that the caller gives.
 *
 * A viewer often shows a smaller copy, so this says which file it is of. An
 * action is drawn only when its callback is given. Leave both out when the
 * reader has no access, and say why in `note`: nothing here holds an address.
 */
export interface OriginalFileActionsProps {
  /** The original's own name. It wraps and is never cut. */
  name: string;
  /** Its known facts, such as "Image · 2.4 MB · 3024 × 4032". */
  meta?: string;
  /** Why the original can't be reached, or what went wrong. Read out when it changes. */
  note?: string;
  onOpen?: () => void;
  onDownload?: () => void;
}

export function OriginalFileActions(p: OriginalFileActionsProps) {
  return (
    <div className="bk-original" role="group" aria-label="Original file">
      <div className="bk-original-text">
        <b>{p.name}</b>
        {p.meta ? <span className="bk-original-meta">{p.meta}</span> : null}
        <span role="status" className="bk-original-note">
          {p.note}
        </span>
      </div>
      {p.onOpen || p.onDownload ? (
        <div className="bk-original-acts">
          {p.onOpen ? (
            <Button
              tone="ghost"
              block={false}
              icon="link"
              label="Open original"
              onClick={p.onOpen}
              style={{ minHeight: 44 }}
            />
          ) : null}
          {p.onDownload ? (
            <Button
              tone="ghost"
              block={false}
              icon="install"
              label="Download original"
              onClick={p.onDownload}
              style={{ minHeight: 44 }}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
