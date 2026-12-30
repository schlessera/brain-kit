import type {
  AttachmentFile,
  ClientMessage,
  Draft,
  DraftSnapshot,
  DraftSnapshotWrite,
  ServerMessage,
} from "@schlessera/brain-ui-sdk/protocol";

/**
 * A fixture host for outgoing snapshots (#3155), shared by the unit and the
 * browser tests. It keeps, in memory, the rules ui-server's draft store
 * enforces (#3153, #3588), restated here rather than imported:
 *
 * - `PUT /api/drafts/:id` under `If-Match`; a tombstone answers 410.
 * - The whole snapshot list on every save. A new `snapshotId` creates a held
 *   or dispatched snapshot and is refused with `409 DRAFT_OUTGOING_FULL`
 *   when the chat (every live draft of the same session) would exceed the
 *   limit. Allowed moves: held to returned or dispatched, dispatched to
 *   returned; a held one may change its files; only a returned one may be
 *   left out.
 * - Originals: one per upload, minted for one draft (lineage), the same
 *   `fileId` for a repeated `Idempotency-Key`. PNG and JPEG signatures make
 *   an `image` (the bytes decide, as the host's detection), as do BMP and SVG
 *   ones, and `drawSvg` answers an SVG's `/preview`; and
 *   `GET /api/attachments/:fileId` serves a referenced original's exact bytes. References are kept per file
 *   (`draft`, `outgoing`, `message`), and a file whose last reference goes
 *   is stamped `unreferencedSince`; nothing here ever unlinks a file.
 * - A save repeated under its `Idempotency-Key` gets the first answer
 *   again, and stores nothing twice (#3153). `loseSaveAnswers` stores each
 *   save and then drops its answer, as a connection lost on the way back.
 * - `draft_save_and_send` (#6281) is that same save, answered by a receipt
 *   frame, and leave to send its message once: the same command again is
 *   `repeated`, a changed one or a key a `PUT` used is `DRAFT_KEY_REUSED`.
 * - Acceptance releases only the accepted request's snapshot. A draft whose
 *   named revision is current is tombstoned, or kept at the next revision
 *   with an empty composer when other snapshots remain; any other keeps its
 *   composer, and moves to the next revision when it released one (#3733).
 * - `POST /api/drafts/:id/bind` moves an unbound draft to a chat only on the
 *   proof of a message of that draft which started it.
 *
 * Odysseus fixtures only. No key, no network.
 */
export const SESSION = "odysseus-ithaca";

type Row = Draft & { deleted?: boolean };
type Ref = `draft:${string}` | `outgoing:${string}` | `message:${string}`;

export function snapshotHost(options: { limit?: number } = {}) {
  const limit = options.limit ?? 10;
  const rows = new Map<string, Row>();
  const files = new Map<string, AttachmentFile & { draftId: string }>();
  const keys = new Map<string, string>();
  const refs = new Map<string, Set<Ref>>();
  const unreferencedSince = new Map<string, number>();
  /** Files that ever had a reference: the host's 1-hour versus 7-day choice reads this. */
  const everReferenced = new Set<string>();
  const saveAnswers = new Map<string, { revision: number; updatedAt: number }>();
  /** The combined sends the host took, by draft and request. */
  const commands = new Map<
    string,
    { asked: string; saved: { revision: number; updatedAt: number } }
  >();
  /** The chats the draft's accepted messages went to, by draft and request. */
  const accepted = new Map<string, string>();
  let loseSaves = false;
  /** Files the host removed from disk: never, before the 7-day sweep this fixture does not run. */
  const unlinked = new Set<string>();
  const calls: string[] = [];
  const saves: {
    draftId: string;
    status: number;
    body: { text: string; fileIds?: string[]; snapshots?: DraftSnapshotWrite[] };
  }[] = [];
  const uploads: { draftId: string; key: string; name: string }[] = [];
  const recoveryReads: string[] = [];
  let recovery: { revision: number; latestRequestId: string | null } = {
    revision: 1,
    latestRequestId: null,
  };
  let seq = 0;
  let clock = Date.UTC(2026, 6, 12, 9, 0, 0);
  const now = () => ++clock;
  let uploadGate: Promise<void> | null = null;
  let saveGate: Promise<void> | null = null;
  /** The host's picture of an SVG, or null for one it can't draw (#3986). */
  let svgPreview: Blob | null = null;
  let failNext: "refuse" | "fail" | null = null;
  /** Each stored original's exact bytes, as `GET /api/attachments/:fileId` serves them. */
  const stored = new Map<string, Uint8Array>();
  const isImage = (b: Uint8Array) =>
    b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
      ? "image/png"
      : b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff
        ? "image/jpeg"
        : b[0] === 0x42 && b[1] === 0x4d
          ? "image/bmp"
          : new TextDecoder().decode(b.subarray(0, 4)) === "<svg"
            ? "image/svg+xml"
            : null;
  const json = (body: unknown, status = 200) => Response.json(body, { status });

  function setRefs(kind: "draft" | "outgoing", draftId: string, ids: readonly string[]) {
    const ref = `${kind}:${draftId}` as Ref;
    for (const [fileId, set] of refs)
      if (set.delete(ref) && set.size === 0 && !ids.includes(fileId))
        unreferencedSince.set(fileId, now());
    for (const id of ids) {
      let set = refs.get(id);
      if (!set) {
        set = new Set();
        refs.set(id, set);
      }
      set.add(ref);
      unreferencedSince.delete(id);
      everReferenced.add(id);
    }
  }
  const snapshotFiles = (list: readonly DraftSnapshot[]) => [
    ...new Set(list.flatMap((s) => s.fileIds)),
  ];
  const chatSnapshots = (sessionId: string | null, except: string) =>
    sessionId === null
      ? 0
      : [...rows.values()]
          .filter((r) => !r.deleted && r.sessionId === sessionId && r.draftId !== except)
          .reduce((n, r) => n + (r.snapshots?.length ?? 0), 0);

  function invalid(message: string) {
    return json({ error: "DRAFT_INVALID", message }, 400);
  }

  function nextSnapshots(
    stored: readonly DraftSnapshot[],
    writes: readonly DraftSnapshotWrite[],
  ): { list: DraftSnapshot[]; created: number } | Response {
    const byId = new Map(stored.map((s) => [s.snapshotId, s]));
    const seen = new Set<string>();
    const list: DraftSnapshot[] = [];
    let created = 0;
    for (const w of writes) {
      if (seen.has(w.snapshotId)) return invalid("A snapshot is listed twice.");
      seen.add(w.snapshotId);
      const prior = byId.get(w.snapshotId);
      if (!prior) {
        if (w.state === "returned") return invalid("A new snapshot is held or dispatched.");
        list.push({ ...w, fileIds: [...w.fileIds], createdAt: now() });
        created++;
        continue;
      }
      if (w.requestId !== prior.requestId || w.text !== prior.text)
        return invalid("A snapshot's text and requestId do not change.");
      const same =
        w.fileIds.length === prior.fileIds.length &&
        w.fileIds.every((id, i) => id === prior.fileIds[i]);
      if (!same && prior.state !== "held") return invalid("Only a held snapshot's files change.");
      const allowed =
        w.state === prior.state ||
        (prior.state === "held" && (w.state === "returned" || w.state === "dispatched")) ||
        (prior.state === "dispatched" && w.state === "returned");
      if (!allowed) return invalid(`A ${prior.state} snapshot cannot become ${w.state}.`);
      list.push({ ...prior, fileIds: [...w.fileIds], state: w.state });
    }
    for (const prior of stored)
      if (!seen.has(prior.snapshotId) && prior.state !== "returned")
        return invalid(`A ${prior.state} snapshot is not deleted; return it first.`);
    return { list, created };
  }

  const view = (row: Row): Draft => {
    const { deleted: _d, ...draft } = row;
    return {
      ...draft,
      ...(row.snapshots?.length
        ? {
            snapshots: row.snapshots.map((s) => ({
              ...s,
              fileIds: [...s.fileIds],
              // The host's records of its originals; one that is gone has none (#3987).
              ...(s.fileIds.length
                ? { files: s.fileIds.filter((id) => files.has(id)).map(fileView) }
                : {}),
            })),
          }
        : { snapshots: undefined }),
    };
  };
  const fileView = (id: string): AttachmentFile => {
    const { draftId: _l, ...f } = files.get(id)!;
    return f;
  };

  async function request(url: string, init: RequestInit = {}): Promise<Response> {
    const path = new URL(url, "http://fixture.invalid").pathname;
    const method = init.method ?? "GET";
    calls.push(`${method} ${path}`);
    const headers = new Headers(init.headers);
    const recoveryPath = /\/sessions\/([^/]+)\/recovery$/.exec(path);
    if (recoveryPath) {
      const sessionId = decodeURIComponent(recoveryPath[1]!);
      recoveryReads.push(sessionId);
      return json({
        sessionId,
        backendId: "claude",
        revision: recovery.revision,
        latest: {
          requestId: recovery.latestRequestId,
          turnId: recovery.latestRequestId ? "turn-ithaca" : null,
          state: recovery.latestRequestId ? "running" : "unknown",
          outcome: null,
          startedAt: null,
          endedAt: null,
        },
        pending: [],
      });
    }
    const drawn = /\/attachments\/([^/]+)\/preview$/.exec(path);
    if (drawn && method === "GET") {
      // An upload its draft's save has not bound yet is readable here.
      if (!stored.has(decodeURIComponent(drawn[1]!)))
        return json({ error: "ATTACHMENT_NOT_FOUND", message: "" }, 404);
      return svgPreview
        ? new Response(svgPreview, { status: 200, headers: { "Content-Type": "image/png" } })
        : json({ error: "ATTACHMENT_NO_PREVIEW", message: "" }, 422);
    }
    const original = /\/attachments\/([^/]+)$/.exec(path);
    if (original && method === "GET") {
      const fileId = decodeURIComponent(original[1]!);
      const bytes = stored.get(fileId);
      // Any live reference authorizes a read; an unreferenced file reads as absent.
      if (!bytes || !refs.get(fileId)?.size)
        return json({ error: "ATTACHMENT_NOT_FOUND", message: "" }, 404);
      return new Response(bytes as Uint8Array<ArrayBuffer>, {
        status: 200,
        headers: { "Content-Type": files.get(fileId)!.mediaType },
      });
    }
    const upload = /\/drafts\/([^/]+)\/files$/.exec(path);
    if (upload) {
      const draftId = decodeURIComponent(upload[1]!);
      const key = headers.get("idempotency-key")!;
      const name = decodeURIComponent(headers.get("x-file-name") ?? "file");
      const bytes = new Uint8Array(await new Response(init.body as BodyInit).arrayBuffer());
      uploads.push({ draftId, key, name });
      if (uploadGate) await uploadGate;
      if (failNext === "refuse") {
        failNext = null;
        return json({ error: "ATTACHMENT_CAPACITY", message: "", limit: 1, bound: "pool" }, 507);
      }
      if (failNext === "fail") {
        failNext = null;
        return json({ error: "INTERNAL", message: "" }, 500);
      }
      let fileId = keys.get(`${draftId}:${key}`);
      if (!fileId) {
        fileId = `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
        keys.set(`${draftId}:${key}`, fileId);
        const sha256 = fileId.replace(/-/g, "").padEnd(64, "0");
        const p = `.brain-ui/attachments/${fileId}/${name}`;
        const image = isImage(bytes);
        files.set(
          fileId,
          image
            ? {
                fileId,
                name,
                path: p,
                bytes: bytes.byteLength,
                sha256,
                draftId,
                mediaType: image,
                kind: "image",
                reader: "image",
              }
            : name.endsWith(".pdf")
              ? {
                  fileId,
                  name,
                  path: p,
                  bytes: bytes.byteLength,
                  sha256,
                  draftId,
                  mediaType: "application/pdf",
                  kind: "pdf",
                  reader: "pdf",
                }
              : {
                  fileId,
                  name,
                  path: p,
                  bytes: bytes.byteLength,
                  sha256,
                  draftId,
                  mediaType: "text/plain",
                  kind: "text",
                  reader: "text",
                },
        );
        stored.set(fileId, bytes);
        // An upload not yet bound: the 1-hour clock, from the host's own refs.
        unreferencedSince.set(fileId, now());
      }
      return json(fileView(fileId), 201);
    }
    const bind = /\/drafts\/([^/]+)\/bind$/.exec(path);
    if (bind) {
      const id = decodeURIComponent(bind[1]!);
      const { sessionId, requestId } = JSON.parse(String(init.body)) as {
        sessionId: string;
        requestId: string;
      };
      if (accepted.get(`${id}:${requestId}`) !== sessionId)
        return json({ error: "DRAFT_NOT_ACCEPTED", message: "" }, 409);
      const row = rows.get(id)!;
      if (row.deleted)
        return json({ error: "DRAFT_DELETED", message: "", tombstoneRevision: row.revision }, 410);
      if (row.sessionId !== sessionId) {
        if (row.sessionId !== null)
          return json({ error: "DRAFT_CONFLICT", message: "", current: view(row) }, 409);
        row.sessionId = sessionId;
        row.revision++;
      }
      return json({ revision: row.revision, updatedAt: now() });
    }
    const draft = /\/drafts(?:\/([^/]+))?$/.exec(path);
    if (draft) {
      const id = draft[1] && decodeURIComponent(draft[1]);
      if (!id)
        return json({
          drafts: [...rows.values()]
            .filter((r) => !r.deleted)
            .map((r) => ({
              draftId: r.draftId,
              sessionId: r.sessionId,
              revision: r.revision,
              updatedAt: r.updatedAt,
              preview: r.text.split("\n")[0] ?? "",
              attachmentCount: 0,
              fileCount: r.files?.length ?? 0,
            })),
        });
      const row = rows.get(id);
      if (method === "GET")
        return row && !row.deleted
          ? json(view(row))
          : json({ error: "DRAFT_NOT_FOUND", message: "" }, 404);
      const saveKey = `${id}:${headers.get("idempotency-key")}`;
      // First, as the store's `save` reads it: whatever became of the draft since.
      const replay = method === "PUT" ? saveAnswers.get(saveKey) : undefined;
      if (replay) {
        if (saveGate) await saveGate;
        if (loseSaves) throw new TypeError("Failed to fetch");
        return json(replay);
      }
      if (row?.deleted)
        return json({ error: "DRAFT_DELETED", message: "", tombstoneRevision: row.revision }, 410);
      if ((row?.revision ?? 0) !== Number(headers.get("if-match")))
        return json({ error: "DRAFT_CONFLICT", message: "", current: row ? view(row) : null }, 409);
      if (method === "DELETE") {
        if (row?.snapshots?.some((s) => s.state !== "returned"))
          return json({ error: "DRAFT_OUTGOING_PENDING", message: "", current: view(row) }, 409);
        if (row) {
          row.deleted = true;
          setRefs("draft", id, []);
          setRefs("outgoing", id, []);
        }
        return new Response(null, { status: 204 });
      }
      if (saveGate) await saveGate;
      const body = JSON.parse(String(init.body)) as {
        sessionId: string | null;
        text: string;
        attachmentIds: string[];
        fileIds?: string[];
        snapshots?: DraftSnapshotWrite[];
      };
      const record = (status: number) =>
        saves.push({
          draftId: id,
          status,
          body: {
            text: body.text,
            ...(body.fileIds ? { fileIds: body.fileIds } : {}),
            ...(body.snapshots ? { snapshots: body.snapshots } : {}),
          },
        });
      const ownFile = (fileId: string) => files.get(fileId)?.draftId === id;
      for (const fileId of [
        ...(body.fileIds ?? []),
        // As on the host, a snapshot whose files stay as they are is not checked again.
        ...(body.snapshots ?? []).flatMap((s) => {
          const prior = row?.snapshots?.find((p) => p.snapshotId === s.snapshotId);
          return prior?.fileIds.join() === s.fileIds.join() ? [] : s.fileIds;
        }),
      ]) {
        if (!ownFile(fileId)) {
          record(400);
          return json(
            {
              error: "ATTACHMENT_INVALID",
              message: "A file is not stored for this draft; upload it again.",
            },
            400,
          );
        }
      }
      let snapshots = row?.snapshots ?? [];
      if (body.snapshots !== undefined) {
        const next = nextSnapshots(snapshots, body.snapshots);
        if (next instanceof Response) {
          record(400);
          return next;
        }
        // The reservation: the chat's live snapshots, every draft of it, in this same step.
        if (next.created > 0 && chatSnapshots(body.sessionId, id) + next.list.length > limit) {
          record(409);
          return json({ error: "DRAFT_OUTGOING_FULL", message: "", limit }, 409);
        }
        snapshots = next.list;
      }
      record(200);
      const revision = (row?.revision ?? 0) + 1;
      rows.set(id, {
        draftId: id,
        sessionId: body.sessionId,
        revision,
        updatedAt: now(),
        text: body.text,
        attachments: [],
        files: (body.fileIds ?? []).map(fileView),
        ...(snapshots.length ? { snapshots } : {}),
      });
      setRefs("draft", id, body.fileIds ?? []);
      setRefs("outgoing", id, snapshotFiles(snapshots));
      saveAnswers.set(saveKey, { revision, updatedAt: clock });
      // Stored, and the answer lost on the way back.
      if (loseSaves) throw new TypeError("Failed to fetch");
      return json({ revision, updatedAt: clock });
    }
    return json({ providers: [], backends: {} });
  }

  /**
   * The host takes a combined send: its save's receipt, and the message it may
   * now send, naming the stored revision. Null for one it must not send.
   */
  async function command(frame: Extract<ClientMessage, { type: "draft_save_and_send" }>): Promise<{
    receipt: Extract<ServerMessage, { type: "draft_save_receipt" }>;
    message: Extract<ClientMessage, { type: "chat_message" }> | null;
  }> {
    const { draftId, message } = frame;
    const answer = { type: "draft_save_receipt" as const, draftId, requestId: message.requestId };
    const asked = JSON.stringify(frame);
    if ((message.sessionId ?? null) !== frame.save.sessionId)
      return {
        receipt: {
          ...answer,
          status: 400,
          error: {
            error: "DRAFT_INVALID",
            message: "The message and the draft are of different chats.",
          },
        },
        message: null,
      };
    const earlier = commands.get(`${draftId}:${message.requestId}`);
    if (earlier?.asked === asked)
      return {
        receipt: { ...answer, status: 200, saved: earlier.saved, repeated: true },
        message: null,
      };
    if (earlier || saveAnswers.has(`${draftId}:${frame.idempotencyKey}`))
      return {
        receipt: { ...answer, status: 409, error: { error: "DRAFT_KEY_REUSED", message: "" } },
        message: null,
      };
    const response = await request(`/drafts/${draftId}`, {
      method: "PUT",
      headers: {
        "if-match": String(frame.ifMatch),
        "idempotency-key": frame.idempotencyKey,
      },
      body: JSON.stringify(frame.save),
    });
    calls[calls.lastIndexOf(`PUT /drafts/${draftId}`)] = `WS /drafts/${draftId}`;
    const body = await response.json();
    if (response.status !== 200)
      return { receipt: { ...answer, status: response.status, error: body }, message: null };
    commands.set(`${draftId}:${message.requestId}`, { asked, saved: body });
    return {
      receipt: { ...answer, status: 200, saved: body },
      message: { ...message, draftRef: { draftId, revision: body.revision } },
    };
  }

  /** The host accepts a chat_message, as ui-server's `accept` does. */
  function accept(
    frame: Extract<ClientMessage, { type: "chat_message" }>,
    sessionId = SESSION,
  ): "kept" | "consumed" {
    const ref = frame.draftRef;
    for (const r of frame.attachmentRefs ?? []) {
      let set = refs.get(r.fileId);
      if (!set) {
        set = new Set();
        refs.set(r.fileId, set);
      }
      set.add(`message:${sessionId}`);
      unreferencedSince.delete(r.fileId);
      everReferenced.add(r.fileId);
    }
    if (!ref) return "kept";
    if (frame.requestId) accepted.set(`${ref.draftId}:${frame.requestId}`, sessionId);
    const row = rows.get(ref.draftId);
    if (!row || row.deleted) return "kept";
    const kept = (row.snapshots ?? []).filter((s) => s.requestId !== frame.requestId);
    const released = kept.length !== (row.snapshots?.length ?? 0);
    if (released) {
      row.snapshots = kept.length ? kept : undefined;
      setRefs("outgoing", row.draftId, snapshotFiles(kept));
    }
    if (row.revision !== ref.revision) {
      if (released) row.revision++;
      return "kept";
    }
    if (kept.length > 0) {
      rows.set(row.draftId, {
        ...row,
        revision: row.revision + 1,
        text: "",
        files: [],
        updatedAt: now(),
      });
      setRefs("draft", row.draftId, []);
      return "consumed";
    }
    row.deleted = true;
    setRefs("draft", row.draftId, []);
    return "consumed";
  }

  /** Another device's draft of the chat, already holding these snapshots. */
  function seed(
    draftId: string,
    snapshots: Array<Omit<DraftSnapshot, "createdAt" | "fileIds"> & { fileIds?: string[] }>,
    sessionId: string | null = SESSION,
    text = "",
  ) {
    const list = snapshots.map((s) => ({ ...s, fileIds: s.fileIds ?? [], createdAt: now() }));
    rows.set(draftId, {
      draftId,
      sessionId,
      revision: 1,
      updatedAt: now(),
      text,
      attachments: [],
      files: [],
      ...(list.length ? { snapshots: list } : {}),
    });
    setRefs("outgoing", draftId, snapshotFiles(list));
  }

  /** A stored original minted for a draft, as if uploaded earlier. */
  function storeFile(draftId: string, name: string): string {
    const fileId = `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
    files.set(fileId, {
      fileId,
      name,
      path: `.brain-ui/attachments/${fileId}/${name}`,
      bytes: 64,
      sha256: fileId.replace(/-/g, "").padEnd(64, "0"),
      draftId,
      mediaType: "text/plain",
      kind: "text",
      reader: "text",
    });
    return fileId;
  }

  return {
    request,
    rows,
    files,
    refs,
    unreferencedSince,
    unlinked,
    calls,
    saves,
    uploads,
    recoveryReads,
    accept,
    command,
    seed,
    storeFile,
    /** Live snapshots of the chat, across its drafts. */
    count: (sessionId = SESSION) => chatSnapshots(sessionId, ""),
    /** A deleted draft holds none: deleting it deletes its returned snapshots, as the host does. */
    snapshotsOf: (draftId: string) =>
      rows.get(draftId)?.deleted ? [] : (rows.get(draftId)?.snapshots ?? []),
    setRecovery(next: { revision: number; latestRequestId: string | null }) {
      recovery = next;
    },
    /** Hold every upload's answer until released. */
    holdUploads(): () => void {
      let release!: () => void;
      uploadGate = new Promise<void>((resolve) => {
        release = () => {
          uploadGate = null;
          resolve();
        };
      });
      return release;
    },
    /** What the host draws of every SVG from now on. */
    drawSvg(picture: Blob | null) {
      svgPreview = picture;
    },
    refuseNextUpload() {
      failNext = "refuse";
    },
    /** The next upload is answered 500: not stored, and retrying is safe. */
    failNextUpload() {
      failNext = "fail";
    },
    /** The exact bytes stored for an original. */
    storedBytes: (fileId: string) => stored.get(fileId),
    /** Store every save, then drop its answer, until set back. */
    loseSaveAnswers(value = true) {
      loseSaves = value;
    },
    /**
     * The cleanup rule the host's own references put a stored file under
     * (#3151 §6.7): `kept` while referenced, `1 hour` when it was never
     * bound, `7 days` from its last reference otherwise.
     */
    cleanupRule(fileId: string): "kept" | "1 hour" | "7 days" {
      if ((refs.get(fileId)?.size ?? 0) > 0) return "kept";
      return everReferenced.has(fileId) ? "7 days" : "1 hour";
    },
    /** Hold every draft save's answer until released. */
    holdSaves(): () => void {
      let release!: () => void;
      saveGate = new Promise<void>((resolve) => {
        release = () => {
          saveGate = null;
          resolve();
        };
      });
      return release;
    },
  };
}

export type SnapshotHost = ReturnType<typeof snapshotHost>;
