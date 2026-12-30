import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type { DraftSnapshotWrite, SessionDraftLimits } from "@schlessera/brain-ui-sdk/protocol";

import { createUiDb } from "../src/db/client";
import { createPrincipal } from "../src/db/principals";
import {
  createDraftStore,
  DRAFT_WRITE_METHODS,
  DraftError,
  draftPreview,
  hasImageSignature,
  type DraftStore,
} from "../src/drafts/store";
import { createDraftWrites } from "../src/drafts/writes";
import type { SqliteWriter } from "../src/db/write-worker";
import { queryPlan, recordStatements } from "./helpers/statement-recorder";

const dbs: Database[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function setup(limits?: Partial<SessionDraftLimits>) {
  const db = createUiDb(":memory:");
  dbs.push(db);
  let clock = 1_000_000;
  const store = createDraftStore(db, { now: () => clock, ...(limits ? { limits } : {}) });
  const owner = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus phone",
    ttlSeconds: 365 * 24 * 3600,
  }).id;
  return {
    db,
    store,
    owner,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const png = (fill: number, size = 32) => {
  const bytes = new Uint8Array(size).fill(fill);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return bytes;
};

function refusal(fn: () => unknown): DraftError {
  try {
    fn();
  } catch (error) {
    if (error instanceof DraftError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

test("total host capacity refuses an upload or a growing save without dropping stored content", () => {
  const { store, owner, db } = setup({ maxTotalBytes: 100 });
  const { attachmentId } = store.upload(owner, "draft-a", {
    idempotencyKey: "u1",
    mime: "image/png",
    name: null,
    bytes: png(1, 60),
  });
  store.save(owner, "draft-a", {
    ifMatch: 0,
    idempotencyKey: "s1",
    sessionId: null,
    text: "oar",
    attachmentIds: [attachmentId],
  });
  const upload = refusal(() =>
    store.upload(owner, "draft-b", {
      idempotencyKey: "u2",
      mime: "image/png",
      name: null,
      bytes: png(2, 60),
    }),
  );
  expect([upload.status, upload.body]).toEqual([
    507,
    expect.objectContaining({ error: "DRAFT_CAPACITY", limit: 100, bound: "total" }),
  ]);
  const grow = refusal(() =>
    store.save(owner, "draft-a", {
      ifMatch: 1,
      idempotencyKey: "s2",
      sessionId: null,
      text: "o".repeat(50),
      attachmentIds: [attachmentId],
    }),
  );
  expect(grow.status).toBe(507);
  // Shrinking is always allowed, and the refused attempts changed nothing.
  expect(store.get(owner, "draft-a")).toMatchObject({ revision: 1, text: "oar" });
  expect(
    store.save(owner, "draft-a", {
      ifMatch: 1,
      idempotencyKey: "s3",
      sessionId: null,
      text: "o",
      attachmentIds: [attachmentId],
    }),
  ).toMatchObject({ revision: 2 });
  expect(
    (db.query("SELECT COUNT(*) AS n FROM session_draft_attachments").get() as { n: number }).n,
  ).toBe(1);
});

test("a save that drops an image to make room for text is measured after the drop", () => {
  const { store, owner } = setup({ maxTotalBytes: 100 });
  const { attachmentId } = store.upload(owner, "draft-a", {
    idempotencyKey: "u1",
    mime: "image/png",
    name: null,
    bytes: png(1, 90),
  });
  store.save(owner, "draft-a", {
    ifMatch: 0,
    idempotencyKey: "s1",
    sessionId: null,
    text: "o",
    attachmentIds: [attachmentId],
  });
  expect(
    store.save(owner, "draft-a", {
      ifMatch: 1,
      idempotencyKey: "s2",
      sessionId: null,
      text: "o".repeat(20),
      attachmentIds: [],
    }),
  ).toMatchObject({ revision: 2 });
  // Growth past the limit is still refused once the image is gone.
  const error = refusal(() =>
    store.save(owner, "draft-a", {
      ifMatch: 2,
      idempotencyKey: "s3",
      sessionId: null,
      text: "o".repeat(101),
      attachmentIds: [],
    }),
  );
  expect(error.body).toMatchObject({ error: "DRAFT_CAPACITY", bound: "total" });
});

test("per-draft byte bound counts text and images together", () => {
  const { store, owner } = setup({ maxDraftBytes: 50 });
  const { attachmentId } = store.upload(owner, "draft-a", {
    idempotencyKey: "u1",
    mime: "image/png",
    name: null,
    bytes: png(1, 40),
  });
  const error = refusal(() =>
    store.save(owner, "draft-a", {
      ifMatch: 0,
      idempotencyKey: "s1",
      sessionId: null,
      text: "x".repeat(11),
      attachmentIds: [attachmentId],
    }),
  );
  expect(error.body).toMatchObject({ error: "DRAFT_TOO_LARGE", limit: 50, bound: "draft" });
  expect(
    store.save(owner, "draft-a", {
      ifMatch: 0,
      idempotencyKey: "s2",
      sessionId: null,
      text: "x".repeat(10),
      attachmentIds: [attachmentId],
    }),
  ).toMatchObject({ revision: 1 });
});

test("a dropped image is deleted with its revision; an unlisted upload waits an hour, then is swept", () => {
  const { store, owner, db, advance } = setup();
  const one = store.upload(owner, "draft-a", {
    idempotencyKey: "u1",
    mime: "image/png",
    name: "one.png",
    bytes: png(1),
  }).attachmentId;
  const two = store.upload(owner, "draft-a", {
    idempotencyKey: "u2",
    mime: "image/png",
    name: "two.png",
    bytes: png(2),
  }).attachmentId;
  store.save(owner, "draft-a", {
    ifMatch: 0,
    idempotencyKey: "s1",
    sessionId: null,
    text: "",
    attachmentIds: [one, two],
  });
  const pending = store.upload(owner, "draft-a", {
    idempotencyKey: "u3",
    mime: "image/png",
    name: null,
    bytes: png(3),
  }).attachmentId;
  store.save(owner, "draft-a", {
    ifMatch: 1,
    idempotencyKey: "s2",
    sessionId: null,
    text: "",
    attachmentIds: [two],
  });
  const ids = () =>
    (
      db
        .query(
          "SELECT attachment_id AS id FROM session_draft_attachments ORDER BY created_at, attachment_id",
        )
        .all() as Array<{ id: string }>
    )
      .map((r) => r.id)
      .sort();
  expect(ids()).toEqual([two, pending].sort());
  expect(store.get(owner, "draft-a").attachments.map((a) => a.name)).toEqual(["two.png"]);
  advance(60 * 60 * 1_000 + 1);
  store.save(owner, "draft-a", {
    ifMatch: 2,
    idempotencyKey: "s3",
    sessionId: null,
    text: "Ithaca",
    attachmentIds: [two],
  });
  expect(ids()).toEqual([two]);
});

test("an upload receipt replays its id; a different image under the same key is refused", () => {
  const { store, owner } = setup();
  const first = store.upload(owner, "draft-a", {
    idempotencyKey: "u1",
    mime: "image/png",
    name: null,
    bytes: png(1),
  });
  expect(
    store.upload(owner, "draft-a", {
      idempotencyKey: "u1",
      mime: "image/png",
      name: null,
      bytes: png(1),
    }),
  ).toEqual(first);
  expect(
    refusal(() =>
      store.upload(owner, "draft-a", {
        idempotencyKey: "u1",
        mime: "image/png",
        name: null,
        bytes: png(9),
      }),
    ).body,
  ).toMatchObject({ error: "DRAFT_KEY_REUSED" });
});

test("an upload retried after its bytes were swept stores them again under a usable id", () => {
  const { store, owner, advance } = setup();
  const first = store.upload(owner, "draft-a", {
    idempotencyKey: "u1",
    mime: "image/png",
    name: null,
    bytes: png(1),
  });
  advance(60 * 60 * 1_000 + 1);
  const retried = store.upload(owner, "draft-a", {
    idempotencyKey: "u1",
    mime: "image/png",
    name: null,
    bytes: png(1),
  });
  expect(retried.attachmentId).not.toBe(first.attachmentId);
  expect(
    store.save(owner, "draft-a", {
      ifMatch: 0,
      idempotencyKey: "s1",
      sessionId: null,
      text: "",
      attachmentIds: [retried.attachmentId],
    }),
  ).toMatchObject({ revision: 1 });
  expect(
    store.upload(owner, "draft-a", {
      idempotencyKey: "u1",
      mime: "image/png",
      name: null,
      bytes: png(1),
    }),
  ).toEqual(retried);
});

test("acceptance consumes only a matching, current, same-session revision", () => {
  const { store, owner } = setup();
  store.save(owner, "bound", {
    ifMatch: 0,
    idempotencyKey: "s",
    sessionId: "voyage-1",
    text: "Sirens",
    attachmentIds: [],
  });
  store.save(owner, "unbound", {
    ifMatch: 0,
    idempotencyKey: "s",
    sessionId: null,
    text: "Cyclops",
    attachmentIds: [],
  });
  expect(
    store.accept({
      draftRef: { draftId: "bound", revision: 1 },
      sessionId: "voyage-2",
      resumed: true,
      principalId: owner,
    }),
  ).toBe("kept");
  expect(
    store.accept({
      draftRef: { draftId: "bound", revision: 1 },
      sessionId: "voyage-1",
      resumed: false,
      principalId: owner,
    }),
  ).toBe("kept");
  expect(
    store.accept({
      draftRef: { draftId: "unbound", revision: 1 },
      sessionId: "voyage-1",
      resumed: true,
      principalId: owner,
    }),
  ).toBe("kept");
  expect(
    store.accept({
      draftRef: { draftId: "bound", revision: 2 },
      sessionId: "voyage-1",
      resumed: true,
      principalId: owner,
    }),
  ).toBe("kept");
  expect(
    store.accept({
      draftRef: { draftId: "bound", revision: 1 },
      sessionId: "voyage-1",
      resumed: true,
      principalId: owner,
    }),
  ).toBe("consumed");
  expect(
    store.accept({
      draftRef: { draftId: "bound", revision: 1 },
      sessionId: "voyage-1",
      resumed: true,
      principalId: owner,
    }),
  ).toBe("kept");
  expect(
    store.accept({
      draftRef: { draftId: "unbound", revision: 1 },
      sessionId: "voyage-3",
      resumed: false,
      requestId: "r",
      principalId: owner,
    }),
  ).toBe("consumed");
  expect(refusal(() => store.get(owner, "bound")).body).toMatchObject({
    error: "DRAFT_DELETED",
    tombstoneRevision: 2,
  });
});

test("a revoked sender's acceptance consumes nothing", () => {
  const { store, owner, db } = setup();
  store.save(owner, "draft-a", {
    ifMatch: 0,
    idempotencyKey: "s",
    sessionId: null,
    text: "Ithaca",
    attachmentIds: [],
  });
  db.query("UPDATE principals SET revoked_at = 1 WHERE id = ?").run(owner);
  expect(
    store.accept({
      draftRef: { draftId: "draft-a", revision: 1 },
      sessionId: "voyage-1",
      resumed: false,
      requestId: "r",
      principalId: owner,
    }),
  ).toBe("unauthorized");
  expect(db.query("SELECT revision, deleted_at FROM session_drafts").get()).toEqual({
    revision: 1,
    deleted_at: null,
  });
});

function copyOf(...[store, ...message]: [DraftStore, ...Parameters<DraftStore["sentCopy"]>]) {
  const copy = store.sentCopy(...message);
  if (!copy || copy === "ahead") throw new Error(`expected a copy, got ${copy}`);
  return copy;
}

/** `draft-a`, holding one sent message in a revision its login saved, as the host read it back (#6813). */
function sentMessage(sessionId: string | null = null) {
  const t = setup();
  const message = {
    draftRef: { draftId: "draft-a", revision: 1 },
    requestId: "r",
    text: "Ithaca",
    fileIds: [],
  };
  const snapshot = {
    snapshotId: "s",
    requestId: "r",
    text: "Ithaca",
    fileIds: [],
    state: "dispatched" as const,
  };
  const save = (
    revision: number,
    text: string,
    state: "dispatched" | "returned" = "dispatched",
    others: DraftSnapshotWrite[] = [],
  ) =>
    t.store.save(t.owner, "draft-a", {
      ifMatch: revision,
      idempotencyKey: `save-${revision}`,
      sessionId,
      text,
      attachmentIds: [],
      snapshots: [{ ...snapshot, state }, ...others],
    });
  save(0, "");
  const copy = copyOf(t.store, t.owner, message);
  const input = {
    draftRef: { ...message.draftRef, copy },
    sessionId: "voyage-1",
    resumed: false,
    requestId: "r",
    principalId: t.owner,
  };
  return {
    ...t,
    message,
    copy,
    input,
    save,
    end: () => t.db.query("UPDATE principals SET revoked_at = 1 WHERE id = ?").run(t.owner),
    rows: () => t.db.query("SELECT * FROM session_drafts").all(),
  };
}

test("only the exact message a login saved is recognised as its sent copy", () => {
  const { store, owner, db, message, copy, end } = sentMessage();
  expect(copy).toEqual({ principalId: owner, snapshotId: "s", createdAt: 1_000_000 });
  const other = createPrincipal(db, {
    authMethod: "password",
    label: "Penelope tablet",
    ttlSeconds: 3600,
  }).id;
  expect(store.sentCopy(other, message), "ANOTHER_LOGIN_SAVED_IT").toBeNull();
  const otherMessages = {
    text: { ...message, text: "Troy" },
    request: { ...message, requestId: "guessed" },
    file: { ...message, fileIds: ["a-file-it-never-named"] },
    draft: { ...message, draftRef: { draftId: "draft-b", revision: 1 } },
  };
  for (const [what, claimed] of Object.entries(otherMessages))
    expect(store.sentCopy(owner, claimed), what).toBeNull();
  // No copy either: the host asks again once its writes are done.
  const ahead = { ...message, draftRef: { draftId: "draft-a", revision: 2 } };
  expect(store.sentCopy(owner, ahead)).toBe("ahead");
  end();
  expect(store.sentCopy(owner, message), "LOGIN_ENDED").toBeNull();
});

const penelope = (db: Database) =>
  createPrincipal(db, { authMethod: "password", label: "Penelope tablet", ttlSeconds: 3600 }).id;

/** `draft-a` with two messages one login saved, `r` at revision 1 and `r-2` at 2. `r` was accepted since. */
function secondMessage() {
  const t = sentMessage();
  const snapshot = {
    snapshotId: "s-2",
    requestId: "r-2",
    text: "Count the crew",
    fileIds: [],
    state: "dispatched" as const,
  };
  t.advance(5);
  t.save(1, "", "dispatched", [snapshot]);
  t.advance(5);
  expect(t.store.accept(t.input)).toBe("kept");
  return {
    ...t,
    snapshot,
    at: (revision: number) => ({
      draftRef: { draftId: "draft-a", revision },
      requestId: "r-2",
      text: "Count the crew",
      fileIds: [],
    }),
    revision: () => t.store.get(t.owner, "draft-a").revision,
  };
}

test("a message is recognised at every revision the host gave its draft since its login saved it, and at no other", () => {
  const { store, owner, db, at, revision } = secondMessage();
  const other = penelope(db);
  expect(revision()).toBe(3); // the acceptance of the first message
  store.bind(owner, "draft-a", { sessionId: "voyage-1", requestId: "r" });
  expect(revision()).toBe(4);
  const { set } = store.createPhotoSet(owner, "draft-a", { sessionId: "voyage-1" });
  const photo = { number: 1, idempotencyKey: "photo", bytes: 100 };
  const { reservationId } = store.reservePhoto(owner, set.file.fileId, {
    ...photo,
    instanceId: "test",
  }) as { reservationId: string };
  store.commitPhoto(owner, set.file.fileId, {
    ...photo,
    reservationId,
    sha256: "1".repeat(64),
    width: 1200,
    height: 1600,
    capturedAt: null,
  });
  expect(revision()).toBe(5);
  const copy = { principalId: owner, snapshotId: "s-2", createdAt: 1_000_005 };
  for (const [named, known] of [
    [1, null], // before the message was in the draft
    [2, copy],
    [3, copy],
    [4, copy],
    [5, copy],
    [6, "ahead"], // not reached yet
  ] as const) {
    expect(store.sentCopy(owner, at(named)), `revision ${named}`).toEqual(known);
    if (known !== "ahead")
      expect(store.sentCopy(other, at(named)), `another login, revision ${named}`).toBeNull();
  }
  for (const [what, claimed] of Object.entries({
    text: { ...at(4), text: "Troy" },
    request: { ...at(4), requestId: "guessed" },
    file: { ...at(4), fileIds: ["a-file-it-never-named"] },
    "the message accepted before": { ...at(4), requestId: "r", text: "Ithaca" },
  }))
    expect(store.sentCopy(owner, claimed), what).toBeNull();
});

test("a login that only moved a draft on, or saved it before the message was there, has not saved the message", () => {
  for (const later of [5, 0]) {
    const { snapshot, at } = secondMessage();
    const { store, db, save, advance, input, owner } = sentMessage();
    const other = penelope(db);
    // `other` writes text, then `owner` adds the second message, perhaps in the same millisecond.
    store.save(other, "draft-a", {
      ifMatch: 1,
      idempotencyKey: "typed",
      sessionId: null,
      text: "Oars",
      attachmentIds: [],
    });
    advance(later);
    save(2, "Oars", "dispatched", [snapshot]);
    // Revision 4 is made by the other login's acceptance.
    expect(store.accept({ ...input, principalId: other })).toBe("kept");
    for (const revision of [2, 3, 4])
      expect(store.sentCopy(other, at(revision)), `${later} ms, revision ${revision}`).toBeNull();
    expect(store.sentCopy(owner, at(4))).toMatchObject({ principalId: owner, snapshotId: "s-2" });
  }
});

test("a save too old for the host to have its receipt proves nothing", () => {
  const { store, owner, db, advance, at, revision } = secondMessage();
  const other = penelope(db);
  const type = () => {
    advance(1);
    store.save(other, "draft-a", {
      ifMatch: revision(),
      idempotencyKey: `typed-${revision()}`,
      sessionId: null,
      text: `Oar ${revision()}`,
      attachmentIds: [],
    });
  };
  for (let i = 0; i < 31; i++) type();
  expect(store.sentCopy(owner, at(revision()))).not.toBeNull();
  type();
  expect(store.sentCopy(owner, at(revision()))).toBeNull();
});

test("an ended login's message at a revision the host made leaves alone, and edits made since stay", () => {
  for (const typed of [false, true]) {
    const { store, db, owner, advance, end, at, revision } = secondMessage();
    store.bind(owner, "draft-a", { sessionId: "voyage-1", requestId: "r" });
    const copy = copyOf(store, owner, at(4));
    advance(5);
    if (typed)
      store.save(owner, "draft-a", {
        ifMatch: revision(),
        idempotencyKey: "typed",
        sessionId: "voyage-1",
        text: "And the departure note.",
        attachmentIds: [],
      });
    end();
    const accept = (requestId: string) =>
      store.accept({
        draftRef: { draftId: "draft-a", revision: 4, copy },
        sessionId: "voyage-1",
        resumed: true,
        requestId,
        principalId: owner,
      });
    expect(accept("r")).toBe("unauthorized");
    expect(accept("r-2")).toBe(typed ? "kept" : "consumed");
    expect(
      db.query("SELECT session_id, text, outgoing_snapshots FROM session_drafts").get(),
    ).toEqual({
      session_id: "voyage-1",
      text: typed ? "And the departure note." : "",
      outgoing_snapshots: "[]",
    });
  }
});

test("an ended login settles nothing but the very copy the host read for it", () => {
  const { store, db, input, copy, end, rows } = sentMessage();
  const other = createPrincipal(db, {
    authMethod: "password",
    label: "Penelope tablet",
    ttlSeconds: 3600,
  }).id;
  db.query("UPDATE principals SET revoked_at = 1 WHERE id = ?").run(other);
  end();
  const before = rows();
  const { copy: _copy, ...bare } = input.draftRef;
  const others = {
    "no copy": { ...input, draftRef: bare },
    "another snapshot": {
      ...input,
      draftRef: { ...bare, copy: { ...copy, snapshotId: "guessed" } },
    },
    "an earlier snapshot of that name": {
      ...input,
      draftRef: { ...bare, copy: { ...copy, createdAt: 1 } },
    },
    "another request": { ...input, requestId: "guessed" },
    "another login": { ...input, principalId: other },
    "another draft": { ...input, draftRef: { ...input.draftRef, draftId: "draft-b" } },
  };
  for (const [what, claimed] of Object.entries(others))
    expect(store.accept(claimed), what).toBe("unauthorized");
  expect(rows()).toEqual(before);
  expect(db.query("SELECT * FROM session_draft_sends").all()).toEqual([]);

  expect(store.accept(input)).toBe("consumed");
  // Once: the copy is gone, and the proof of it settles nothing further.
  expect(store.accept(input)).toBe("unauthorized");
});

test("an ended login neither clears nor moves what else its draft holds", () => {
  const typed = { text: "And the departure note." };
  const waiting = {
    snapshotId: "s-2",
    requestId: "r-2",
    text: "Count the crew",
    fileIds: [],
    state: "held" as const,
  };
  // All of it in a provisional chat, whose newer edits an active login's acceptance takes along.
  for (const [what, more, sentAt] of [
    ["typed text saved with the message", typed, 2],
    ["typed text saved later", typed, 1],
    ["a file saved with the message", { file: true }, 2],
    ["another message saved later", { snapshots: [waiting] }, 1],
  ] as const) {
    const { store, owner, db, input, save, end } = sentMessage("dialogue:ithaca");
    if ("file" in more)
      db.query("UPDATE session_drafts SET file_ids = '[\"mast.gpx\"]', revision = 2").run();
    else
      save(1, "text" in more ? more.text : "", "dispatched", "snapshots" in more ? [waiting] : []);
    end();
    expect(
      store.accept({
        ...input,
        draftRef: { ...input.draftRef, revision: sentAt },
        sourceSessionId: "dialogue:ithaca",
      }),
      what,
    ).toBe("kept");
    db.query("UPDATE principals SET revoked_at = NULL WHERE id = ?").run(owner);
    const kept = store.get(owner, "draft-a");
    expect(kept, what).toMatchObject({
      sessionId: "dialogue:ithaca",
      text: "text" in more ? more.text : "",
      revision: 3,
    });
    expect(
      (kept.snapshots ?? []).map((s) => s.requestId),
      what,
    ).toEqual("snapshots" in more ? ["r-2"] : []);
  }
});

test("an ended login leaves a copy its owner has taken back, and a removed chat's draft otherwise as it is", () => {
  const taken = sentMessage();
  taken.save(1, "", "returned");
  taken.end();
  const before = taken.rows();
  expect(taken.store.accept(taken.input)).toBe("unauthorized");
  expect(taken.rows()).toEqual(before);

  const removed = sentMessage();
  removed.db
    .query(
      "INSERT INTO chat_lifecycles (id, kind, principal_id, backend_id, generation, operation_id, retired_at) VALUES ('removed', 'session', ?, NULL, 2, 'op', 1)",
    )
    .run(removed.owner);
  removed.db
    .query(
      "INSERT INTO chat_retired_identities (kind, id, lifecycle_id) VALUES ('session', ?, 'removed')",
    )
    .run("voyage-1");
  removed.end();
  expect(removed.store.accept(removed.input)).toBe("kept");
  expect(
    removed.db.query("SELECT session_id, deleted_at, outgoing_snapshots FROM session_drafts").get(),
  ).toEqual({ session_id: null, deleted_at: null, outgoing_snapshots: "[]" });
});

test("previews and image signatures", () => {
  expect(draftPreview("\n  \n  Odysseus\nsecond")).toBe("Odysseus");
  expect(draftPreview("𝔒".repeat(300))).toHaveLength(400);
  expect(hasImageSignature("image/png", png(1))).toBe(true);
  expect(hasImageSignature("image/jpeg", png(1))).toBe(false);
  expect(hasImageSignature("image/gif", new TextEncoder().encode("GIF89a...."))).toBe(true);
  expect(
    hasImageSignature(
      "image/webp",
      new TextEncoder().encode("RIFF\u0000\u0000\u0000\u0000WEBPVP8 "),
    ),
  ).toBe(true);
});

test("provisional dialogue adoption consumes the exact draft and moves only newer edits with its chat", () => {
  const { store, owner } = setup();
  const save = (id: string, revision: number, text: string) =>
    store.save(owner, id, {
      ifMatch: revision,
      idempotencyKey: `${id}-${revision}`,
      sessionId: "dialogue:ithaca",
      text,
      attachmentIds: [],
    });
  save("current", 0, "Find the mast.");
  save("newer", 0, "Find the sail.");
  save("newer", 1, "And the departure note.");
  expect(
    store.accept({
      draftRef: { draftId: "current", revision: 1 },
      sessionId: "voyage",
      resumed: false,
      requestId: "wrong",
      principalId: owner,
    }),
  ).toBe("kept");
  expect(
    store.accept({
      draftRef: { draftId: "current", revision: 1 },
      sessionId: "voyage",
      sourceSessionId: "dialogue:ithaca",
      resumed: false,
      requestId: "first",
      principalId: owner,
    }),
  ).toBe("consumed");
  expect(
    store.accept({
      draftRef: { draftId: "newer", revision: 1 },
      sessionId: "voyage",
      sourceSessionId: "dialogue:ithaca",
      resumed: false,
      requestId: "second",
      principalId: owner,
    }),
  ).toBe("kept");
  expect(store.get(owner, "newer")).toMatchObject({
    sessionId: "voyage",
    text: "And the departure note.",
    revision: 3,
  });
});

/**
 * Whether a statement's bytecode reads `column` from `table`'s rows (not from
 * one of its indexes), through a read cursor or, for a write, the write cursor
 * that rebuilds the row.
 */
function readsColumn(db: Database, sql: string, table: string, column: string) {
  const { rootpage } = db
    .query("SELECT rootpage FROM sqlite_schema WHERE type = 'table' AND name = ?")
    .get(table) as { rootpage: number };
  const { cid } = db
    .query("SELECT cid FROM pragma_table_info(?) WHERE name = ?")
    .get(table, column) as { cid: number };
  const program = db.prepare(`EXPLAIN ${sql}`);
  try {
    const steps = program.all() as Array<{ opcode: string; p1: number; p2: number }>;
    const cursors = new Set(
      steps
        .filter(
          (step) =>
            (step.opcode === "OpenRead" || step.opcode === "OpenWrite") && step.p2 === rootpage,
        )
        .map((step) => step.p1),
    );
    return steps.some(
      (step) => step.opcode === "Column" && cursors.has(step.p1) && step.p2 === cid,
    );
  } finally {
    program.finalize();
  }
}

test("draft byte totals read sizes from the covering index, never the rows that hold the image BLOBs (#4803)", () => {
  const { db, owner } = setup();
  const recorded = recordStatements(db),
    store = createDraftStore(recorded.db, { now: () => 1_000_000 });
  store.upload(owner, "draft-a", {
    idempotencyKey: "u1",
    mime: "image/png",
    name: null,
    bytes: png(1, 64),
  });
  const totals = [
    ...new Set(
      recorded.statements
        .map((statement) => statement.sql)
        .filter((sql) => sql.includes("SUM(size_bytes), 0) FROM session_draft_attachments")),
    ),
  ];
  expect(totals).toHaveLength(2);
  const plans = totals.map((sql) =>
    queryPlan(db, { sql, params: [] }).filter((step) => /\bsession_draft_attachments\b/.test(step)),
  );
  expect(plans).toEqual(
    totals.map(() => [
      "SCAN session_draft_attachments USING COVERING INDEX session_draft_attachments_sizes",
    ]),
  );
});

test("saving new text to a draft with two images reads no image bytes, and the images still read back (#4803)", () => {
  const { db, owner } = setup();
  const recorded = recordStatements(db),
    store = createDraftStore(recorded.db, { now: () => 1_000_000 });
  const images = [png(7, 48), png(9, 80)];
  const ids = images.map(
    (bytes, i) =>
      store.upload(owner, "draft-a", {
        idempotencyKey: `u${i}`,
        mime: "image/png",
        name: `shroud-${i}.png`,
        bytes,
      }).attachmentId,
  );
  store.save(owner, "draft-a", {
    ifMatch: 0,
    idempotencyKey: "s1",
    sessionId: null,
    text: "weave",
    attachmentIds: ids,
  });
  recorded.statements.length = 0;
  expect(
    store.save(owner, "draft-a", {
      ifMatch: 1,
      idempotencyKey: "s2",
      sessionId: null,
      text: "weave and unweave",
      attachmentIds: ids,
    }),
  ).toMatchObject({ revision: 2 });
  const selects = [
    ...new Set(
      recorded.statements
        .map((statement) => statement.sql)
        .filter((sql) => /^\s*SELECT\b/i.test(sql)),
    ),
  ];
  expect(selects.some((sql) => sql.includes("FROM session_draft_attachments"))).toBe(true);
  expect(
    selects.filter((sql) => readsColumn(db, sql, "session_draft_attachments", "bytes")),
  ).toEqual([]);
  expect(
    store.get(owner, "draft-a")?.attachments.map((a) => [a.attachmentId, a.name, a.bytes]),
  ).toEqual(
    ids.map((id, i) => [id, `shroud-${i}.png`, Buffer.from(images[i]!).toString("base64")]),
  );
});

test("a text-only save over a draft with two attached images rewrites no image row (#4898)", () => {
  const { db, owner } = setup();
  const recorded = recordStatements(db),
    store = createDraftStore(recorded.db, { now: () => 1_000_000 });
  const ids = [png(7, 48), png(9, 80)].map(
    (bytes, i) =>
      store.upload(owner, "draft-a", {
        idempotencyKey: `u${i}`,
        mime: "image/png",
        name: null,
        bytes,
      }).attachmentId,
  );
  const attached = () =>
    (
      db
        .query(
          "SELECT attachment_id, attached FROM session_draft_attachments WHERE draft_id = 'draft-a' ORDER BY attachment_id",
        )
        .all() as Array<{ attachment_id: string; attached: number }>
    ).map((row) => [row.attachment_id, row.attached]);
  // The first save that lists the fresh uploads still binds them.
  store.save(owner, "draft-a", {
    ifMatch: 0,
    idempotencyKey: "s1",
    sessionId: null,
    text: "weave",
    attachmentIds: ids,
  });
  expect(attached()).toEqual(ids.map((id) => [id, 1]).sort());
  recorded.statements.length = 0;
  store.save(owner, "draft-a", {
    ifMatch: 1,
    idempotencyKey: "s2",
    sessionId: null,
    text: "weave and unweave",
    attachmentIds: ids,
  });
  const executed = [...new Set(recorded.statements.map((statement) => statement.sql))];
  expect(
    executed.filter((sql) => /\bUPDATE\s+session_draft_attachments\b/i.test(sql)),
    "TEXT_ONLY_SAVE_UPDATES_NO_IMAGE_ROW",
  ).toEqual([]);
  expect(
    executed.filter((sql) => readsColumn(db, sql, "session_draft_attachments", "bytes")),
    "TEXT_ONLY_SAVE_READS_NO_IMAGE_BYTES",
  ).toEqual([]);
  // An image the save drops is still deleted.
  store.save(owner, "draft-a", {
    ifMatch: 2,
    idempotencyKey: "s3",
    sessionId: null,
    text: "weave",
    attachmentIds: [ids[1]!],
  });
  expect(attached()).toEqual([[ids[1]!, 1]]);
});

// Every mutating store method goes through the write channel (#4724); one
// missing from DRAFT_WRITE_METHODS would commit on the app connection.
const DRAFT_READ_METHODS = [
  "list",
  "get",
  "attachments",
  "attachmentRef",
  "attachmentReferenced",
  "attachmentUploadedBy",
  "attachmentInventory",
  "attachmentReads",
  "attachmentPoolBytes",
  "photoSet",
  "photoSetReopens",
  "photoSetsUnchanged",
  "sentCopy",
  "photos",
  "sheets",
];

test("every draft store method is either a listed write or a known read", () => {
  const { store } = setup();
  const methods = Object.keys(store).filter(
    (key) => typeof (store as unknown as Record<string, unknown>)[key] === "function",
  );
  const unlisted = methods.filter(
    (name) =>
      !(DRAFT_WRITE_METHODS as readonly string[]).includes(name) &&
      !DRAFT_READ_METHODS.includes(name),
  );
  expect(unlisted, "DRAFT_MUTATIONS_ALL_LISTED").toEqual([]);
  expect(
    DRAFT_WRITE_METHODS.filter((name) => !methods.includes(name)),
    "DRAFT_WRITE_METHODS_EXIST",
  ).toEqual([]);
});

test("the draft write channel forwards every listed write", async () => {
  const db = createUiDb(":memory:");
  dbs.push(db);
  const forwarded: unknown[] = [];
  const writer: SqliteWriter = {
    offloop: false,
    channel: () => ({
      ready: Promise.resolve(),
      call: ((_name: string, method: unknown) => {
        forwarded.push(method);
        return Promise.resolve(undefined);
      }) as never,
      close: async () => {},
    }),
    idle: async () => {},
    close: async () => {},
  };
  const drafts = createDraftWrites(db, { now: () => 1_000_000 }, writer);
  for (const method of DRAFT_WRITE_METHODS)
    await (drafts[method] as (...args: unknown[]) => Promise<unknown>)();
  expect(forwarded, "EVERY_DRAFT_WRITE_FORWARDED").toEqual([...DRAFT_WRITE_METHODS]);
});
