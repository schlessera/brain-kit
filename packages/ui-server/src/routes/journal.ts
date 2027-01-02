import { Hono, type Context } from "hono";
import { readJsonBody } from "../middleware/body-limit.js";
import type { AppEnv } from "../app-env.js";
import { isHumanOwner, type Principal } from "../db/principals.js";
import type { CodeChangeHistory } from "../brain/code-change-history.js";
import type { TurnJournal } from "../brain/turn-journal.js";
import { CapabilityUnavailableError, type RequireCapability } from "../capabilities/resolver.js";
import { overlapReader, servedOverlaps } from "../brain/journal-overlaps.js";
import type { TurnJournalDetails } from "@schlessera/brain-ui-sdk/protocol";

const INLINE_BYTES = 256 * 1024;
const INLINE_LINES = 5_000;

/**
 * Option B (#4392): owner, ambient, and the delegated principal that ran the
 * turn may read its journal details and retained versions. Every other caller
 * — including a delegated principal on an unattributed/missing turn — is refused.
 * `known: false` is another account's chat, whose turn reads as a missing one (#5939).
 */
function canReadTurnJournal(
  journal: TurnJournal,
  principal: Principal | undefined,
  sessionId: string,
  turnId: string,
  known: boolean,
): boolean {
  if (!principal) return false;
  if (isHumanOwner(principal)) return true;
  if (principal.kind !== "agent" || principal.authMethod !== "delegated") return false;
  if (!known || typeof journal.turnPrincipal !== "function") return false;
  const owner = journal.turnPrincipal(sessionId, turnId);
  return typeof owner === "string" && owner.length > 0 && owner === principal.id;
}

/**
 * Mounted behind the authenticated API boundary; per-turn reads enforce Option B (#4392). `owns` is the rule every
 * message acting on a session asks (`mayActOnSession`, #5931): another account's chat is answered exactly as one the
 * journal holds nothing of, and nothing of it is read or changed (#5939).
 */
export function createJournalRoutes({
  journal,
  codeHistory,
  owns,
  requireCapability,
}: {
  journal: TurnJournal;
  codeHistory?: CodeChangeHistory;
  owns?: (sessionId: string, principalId: string) => boolean;
  requireCapability?: RequireCapability;
}): Hono<AppEnv> {
  /** Whether the caller's account may see the named chat's journal. */
  const known = (c: Context<AppEnv>) => {
    const principal = c.get("principal");
    return !owns || !principal || owns(c.req.param("sessionId")!, principal.id);
  };
  /**
   * A journal entry as served to the caller's account (#5948, K3): each change's `overlappingTurnIds` keeps only the
   * account's turns, by the same rule over each turn's chat, and `otherAccountOverlaps` counts the rest. A journal
   * that cannot name a turn's chat leaves every overlap counted. The stored record is unchanged.
   */
  const servedTo = (c: Context<AppEnv>, details: TurnJournalDetails): TurnJournalDetails => {
    const principal = c.get("principal");
    if (!owns || !principal) return details;
    const mine = overlapReader(
      principal.id,
      (turnId) => (typeof journal.turnChat === "function" ? journal.turnChat(turnId) : null),
      owns,
    );
    return {
      ...details,
      changes: details.changes.map((change) => ({
        ...change,
        ...servedOverlaps(change.overlappingTurnIds, mine),
      })),
    };
  };
  const evidenceUnavailable = (c: Context<AppEnv>) =>
    c.json({ error: "Code change evidence is unavailable." }, 409);
  const revertUnavailable = (c: Context<AppEnv>) =>
    c.json(
      { error: "Code history is unavailable or no longer eligible; no effect was retried." },
      409,
    );
  return (
    new Hono<AppEnv>()
      // Brain-wide, not per turn: what the latest complete turn could not trace (#3257).
      .get("/journal/configuration-coverage", (c) => {
        c.header("Cache-Control", "private, no-store");
        return c.json(journal.configurationCoverage());
      })
      .get("/sessions/:sessionId/turns/:turnId/journal", (c) => {
        c.header("Cache-Control", "private, no-store");
        const session = c.req.param("sessionId"),
          turn = c.req.param("turnId"),
          seen = known(c);
        if (!canReadTurnJournal(journal, c.get("principal"), session, turn, seen))
          return c.json({ error: "Journal read authorization required." }, 403);
        const details = seen ? journal.details(session, turn) : null;
        return details
          ? c.json(servedTo(c, details))
          : c.json({ error: "No retained journal is available for this turn." }, 404);
      })
      .get("/sessions/:sessionId/turns/:turnId/journal/code/preview", async (c) => {
        c.header("Cache-Control", "private, no-store");
        const principal = c.get("principal");
        if (!principal || !isHumanOwner(principal))
          return c.json({ error: "Owner authorization required." }, 403);
        const checkout = c.req.query("checkout");
        if (!checkout) return c.json({ error: "Choose a checkout receipt." }, 400);
        if (!known(c)) return evidenceUnavailable(c);
        try {
          return c.json(
            await journal.codePreview(c.req.param("sessionId"), c.req.param("turnId"), checkout),
          );
        } catch {
          return evidenceUnavailable(c);
        }
      })
      .get("/sessions/:sessionId/turns/:turnId/journal/code/revert/:id", (c) => {
        c.header("Cache-Control", "private, no-store");
        const principal = c.get("principal");
        if (!principal || !isHumanOwner(principal))
          return c.json({ error: "Owner authorization required." }, 403);
        const result = known(c)
          ? codeHistory?.read(
              c.req.param("id"),
              principal.id,
              c.req.param("sessionId"),
              c.req.param("turnId"),
            )
          : null;
        return result ? c.json(result) : c.json({ error: "No such code history operation." }, 404);
      })
      .post("/sessions/:sessionId/turns/:turnId/journal/code/revert", async (c) => {
        c.header("Cache-Control", "private, no-store");
        const principal = c.get("principal");
        if (!principal || !isHumanOwner(principal))
          return c.json({ error: "Owner authorization required." }, 403);
        let request: unknown;
        try {
          request = await readJsonBody(c);
        } catch {
          return c.json({ error: "Invalid code history selection." }, 400);
        }
        if (request instanceof Response) return request;
        if (!request || typeof request !== "object" || Array.isArray(request))
          return c.json({ error: "Invalid code history selection." }, 400);
        const { id, checkout } = request as { id?: unknown; checkout?: unknown };
        if (
          Object.keys(request).some((key) => !["id", "checkout"].includes(key)) ||
          typeof id !== "string" ||
          !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) ||
          typeof checkout !== "string" ||
          checkout.length > 1024
        )
          return c.json({ error: "Invalid code history selection." }, 400);
        if (!codeHistory) return c.json({ error: "Code history actions are unavailable." }, 503);
        if (!known(c)) return revertUnavailable(c);
        try {
          await requireCapability?.("undo", c.req.raw.signal);
          return c.json(
            await codeHistory.revert(
              id,
              principal.id,
              c.req.param("sessionId"),
              c.req.param("turnId"),
              checkout,
            ),
          );
        } catch (error) {
          if (error instanceof CapabilityUnavailableError) return c.json(error.toRefusal(), 503);
          return revertUnavailable(c);
        }
      })
      .get("/sessions/:sessionId/turns/:turnId/journal/:sequence/preview", (c) => {
        c.header("Cache-Control", "private, no-store");
        const session = c.req.param("sessionId"),
          turn = c.req.param("turnId"),
          seen = known(c);
        if (!canReadTurnJournal(journal, c.get("principal"), session, turn, seen))
          return c.json({ error: "Journal read authorization required." }, 403);
        const sequence = Number(c.req.param("sequence"));
        if (!Number.isSafeInteger(sequence) || sequence < 1)
          return c.json({ error: "Invalid observation." }, 400);
        const details = seen ? journal.details(session, turn) : null,
          change = details?.changes.find((item) => item.sequence === sequence);
        if (!change || details?.summary.state === "expired")
          return c.json({ error: "Journal detail expired or unavailable." }, 404);
        if (change.before?.metadataOnly || change.after?.metadataOnly)
          return c.json({ inline: false, reason: "metadata_only" });
        const size = (change.before?.bytes ?? 0) + (change.after?.bytes ?? 0);
        if (size > INLINE_BYTES)
          return c.json({
            inline: false,
            reason: "size",
            beforeBytes: change.before?.bytes ?? 0,
            afterBytes: change.after?.bytes ?? 0,
          });
        try {
          const text = (side: "before" | "after") => {
            const version = change[side];
            if (!version) return "";
            if (version.kind === "symlink") return version.target ?? "";
            const retained = journal.version(session, turn, sequence, side);
            if (!retained) return null;
            const bytes = retained.bytes(INLINE_BYTES);
            if (bytes.some((byte) => byte === 0 || (byte < 32 && ![9, 10, 13].includes(byte))))
              return null;
            return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          };
          const before = text("before"),
            after = text("after");
          if (before === null || after === null)
            return c.json({ inline: false, reason: "binary_or_unavailable" });
          const lines = (text: string) => (text ? text.split("\n").length : 0);
          if (lines(before) + lines(after) > INLINE_LINES)
            return c.json({ inline: false, reason: "lines" });
          return c.json({ inline: true, before, after });
        } catch {
          return c.json({ inline: false, reason: "binary_or_unavailable" });
        }
      })
      .get("/sessions/:sessionId/turns/:turnId/journal/:sequence/:side", async (c) => {
        c.header("Cache-Control", "private, no-store");
        const session = c.req.param("sessionId"),
          turn = c.req.param("turnId"),
          seen = known(c);
        if (!canReadTurnJournal(journal, c.get("principal"), session, turn, seen))
          return c.json({ error: "Journal read authorization required." }, 403);
        const sequence = Number(c.req.param("sequence")),
          side = c.req.param("side");
        if (!Number.isSafeInteger(sequence) || sequence < 1 || !["before", "after"].includes(side))
          return c.json({ error: "Invalid retained version." }, 400);
        const version = seen
          ? journal.version(session, turn, sequence, side as "before" | "after")
          : null;
        if (!version) return c.json({ error: "Journal detail expired or unavailable." }, 404);
        try {
          const stream = await version.stream();
          return new Response(stream.body, {
            headers: {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(stream.bytes),
              "Content-Disposition": `attachment; filename="journal-${sequence}-${side}"`,
              "Cache-Control": "private, no-store",
              "X-Content-Type-Options": "nosniff",
            },
          });
        } catch {
          return c.json({ error: "Retained version is temporarily unavailable." }, 503);
        }
      })
  );
}
