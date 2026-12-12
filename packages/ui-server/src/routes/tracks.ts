import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { Hono } from "hono";
import { ATTACHMENT_DIR } from "@schlessera/brain-ui-sdk/protocol";
import { readStagedTrack } from "../tracks/read.js";
import { readAttachmentTrack } from "../attachments/track.js";
import type { AppEnv } from "../app-env.js";
import type { AwaitableDraftStore } from "../drafts/store.js";

/**
 * Read-only, behind createApp's existing authentication guard. A composer original's track reads only for whom
 * `readable` admits, as `GET /api/attachments/:fileId` reads the original itself (#5948); anyone else is told it is
 * unavailable, as for a path no original is stored at.
 */
export function createTrackRoutes(
  brainRoot: string,
  attachments?: Pick<AwaitableDraftStore, "attachments" | "attachmentReferenced" | "settled">,
  readable?: (fileId: string, principalId: string) => boolean,
): Hono<AppEnv> {
  return new Hono<AppEnv>().get("/tracks", async (c) => {
    const path = c.req.query("path");
    if (!path || path.length > 512) return c.json({ error: "invalid_track_path" }, 400);
    try {
      // A composer original (#3153) is read through its record; a staged share as before.
      if (attachments && isWithin(ATTACHMENT_DIR, path, { includeRoot: false })) {
        await attachments.settled?.();
        const principal = c.get("principal");
        const mayRead = (fileId: string) =>
          !readable || (!!principal && readable(fileId, principal.id));
        return c.json(await readAttachmentTrack(brainRoot, attachments, path, mayRead));
      }
      return c.json(await readStagedTrack(brainRoot, path));
    } catch {
      return c.json(
        {
          error: "track_unavailable",
          message:
            "The staged file is unavailable or is not a supported track. The original may have expired.",
        },
        422,
      );
    }
  });
}
