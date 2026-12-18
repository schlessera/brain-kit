import { Fragment } from "react";

import { Callout } from "../primitives/Callout.js";
import { color, font } from "../tokens.js";

/** One folder the server skipped: its brain-relative path and the error that hid it. */
export interface UnreadableFolder {
  path: string;
  code: string;
}

export interface UnreadableFoldersNoticeProps {
  /** The folders to name, in the order the server found them. */
  paths: readonly UnreadableFolder[];
  /** How many more the server skipped without naming them. */
  more?: number;
}

/**
 * The standing notice while the server's latest maintenance run skipped
 * folders in the brain that its user cannot read (#5700). Maintenance still
 * runs; Git attributes set inside those folders do not apply. There is
 * nothing to re-check: the next run replaces it, and one that skips nothing
 * removes it.
 */
export function UnreadableFoldersNotice({ paths, more = 0 }: UnreadableFoldersNoticeProps) {
  const total = paths.length + more;
  const them = total === 1 ? "it" : "them";
  return (
    <div role="status" data-unreadable-folders-notice="" style={{ width: "100%" }}>
      <Callout tone="amber" variant="boxed" icon="attention">
        <strong style={{ fontWeight: 600, color: color.ink }}>
          {total === 1
            ? "The server can't read a folder in the brain."
            : `The server can't read ${total} folders in the brain.`}
        </strong>{" "}
        Maintenance skips {them}, so Git attributes set inside {them} don't apply. Make {them}{" "}
        readable by the server's user:{" "}
        {paths.map(({ path, code }, i) => (
          <Fragment key={path}>
            {i > 0 ? ", " : null}
            <code
              data-unreadable-path=""
              style={{
                font: `500 10.5px/1.55 ${font.mono}`,
                color: color.ink,
                overflowWrap: "anywhere",
              }}
            >
              {path}
            </code>{" "}
            <span data-unreadable-code="">({code})</span>
          </Fragment>
        ))}
        {more > 0 ? <span data-unreadable-more="">{`, and ${more} more`}</span> : null}.
      </Callout>
    </div>
  );
}
