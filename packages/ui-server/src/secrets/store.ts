/**
 * The host secret store (#5703; docs/decisions/host-secret-relay.md): named
 * third-party API tokens the owner hands the host, each bound to exact
 * `https:` origins and one header placement, used only by the per-turn secret
 * relay (`startSecretRelay`, `packages/host-runtime/src/server/secret-relay.ts`).
 *
 * It shares the Google home's invariants and code (#4206):
 *
 * - **Home.** `BRAIN_UI_SECRETS_HOME`, checked as the Google home is
 *   (`checkGoogleHome`, `packages/ui-server/src/google/home.ts`): absolute,
 *   mode 0700, owned by the server's user, outside the brain, the database
 *   directory, every host path workers see and every temp area, and covered in
 *   every worker view as it resolved at boot. The worker shares the server's
 *   uid, so masks, not file modes, keep it out.
 * - **Encryption at rest.** One file, `secrets.enc`, sealed with the Google
 *   token file's envelope (scrypt, then AES-256-GCM; `sealGoogleEnvelope`)
 *   under `BRAIN_UI_SECRETS_KEY`, which never enters a worker.
 * - **Failure.** An unset, misplaced or unreadable home, a missing key or a
 *   file that does not open makes secrets unavailable with the cause, for the
 *   listing, the capture card and the relay. The server boots as usual.
 *
 * Values leave this module only through {@link HostSecretStore.relaySecret},
 * which only the relay calls. Nothing here logs, returns or throws a value.
 */
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  googleTokenKeyProblem,
  openGoogleEnvelope,
  sealGoogleEnvelope,
} from "@schlessera/brain-common/internal/google-token";
import {
  isExactSecretOrigin,
  isSecretName,
  SECRET_PLACEMENT_NAMES,
  type RelaySecret,
  type SecretPlacement,
} from "@schlessera/brain-host-runtime/internal";
import {
  checkGoogleHome,
  googleHomeAreas,
  type GoogleHomeLayout,
  type GoogleHomeMask,
} from "../google/home.js";

/** Not in Node's typed constants; Linux's value, as the Google token file opens with. */
const O_CLOEXEC = process.platform === "linux" ? 0o2000000 : 0;

/** The sealed file's name in the home. */
export const SECRETS_FILE = "secrets.enc";
/** A value outside these bounds, in characters, is refused at capture. */
const SECRET_VALUE_MIN = 8;
export const SECRET_VALUE_MAX = 4096;
/** Origins one secret may be bound to. */
const SECRET_MAX_ORIGINS = 8;
/** Secrets one store holds. */
const SECRET_MAX_COUNT = 64;
const SECRETS_FILE_MAX_BYTES = 2 * 1024 * 1024;

/** Why a value is refused at capture. Never names the value. */
export type SecretValueProblem =
  | "value_line_break"
  | "value_too_long"
  | "value_too_short"
  | "value_characters";

/**
 * A header value carries printable ASCII without spaces; a line break could
 * add a header of the caller's choosing, so it is refused by name.
 */
export function secretValueProblem(value: string): SecretValueProblem | null {
  if (/[\r\n]/.test(value)) return "value_line_break";
  if (value.length > SECRET_VALUE_MAX) return "value_too_long";
  if (value.length < SECRET_VALUE_MIN) return "value_too_short";
  if (/[^\x21-\x7e]/.test(value)) return "value_characters";
  return null;
}

export const SECRET_VALUE_MESSAGES: Readonly<Record<SecretValueProblem, string>> = {
  value_line_break: "The value contains a line break.",
  value_too_long: `The value is longer than ${SECRET_VALUE_MAX} characters.`,
  value_too_short: `The value is shorter than ${SECRET_VALUE_MIN} characters.`,
  value_characters: "The value may hold only printable ASCII characters, without spaces.",
};

/** A binding the owner chose: where the secret may go and in which header. */
const secretBindingSchema = z.strictObject({
  origins: z
    .array(z.string().refine(isExactSecretOrigin, "an exact https origin"))
    .min(1)
    .max(SECRET_MAX_ORIGINS),
  placement: z.enum(SECRET_PLACEMENT_NAMES as [SecretPlacement, ...SecretPlacement[]]),
});
type SecretBinding = z.infer<typeof secretBindingSchema>;

const recordSchema = z.strictObject({
  value: z.string().refine((value) => secretValueProblem(value) === null),
  origins: secretBindingSchema.shape.origins,
  placement: secretBindingSchema.shape.placement,
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
const contentsSchema = z.strictObject({
  version: z.literal(1),
  secrets: z.record(z.string().refine(isSecretName), recordSchema),
});
type Contents = z.infer<typeof contentsSchema>;

/** What the listing shows of one secret: never its value. */
interface SecretListing {
  name: string;
  origins: string[];
  placement: SecretPlacement;
  createdAt: string;
  updatedAt: string;
}

type SecretStoreReason =
  | "home_unset"
  | "home_refused"
  | "key_unset"
  | "key_short"
  | "store_unreadable"
  | "store_key_mismatch";

type SecretStoreStatus =
  | { available: true }
  | { available: false; reason: SecretStoreReason; detail: string };

/** Why a write is refused. */
export type SecretWriteRefusal =
  | { ok: false; reason: "unavailable"; status: SecretStoreStatus & { available: false } }
  | { ok: false; reason: "name_invalid" }
  | { ok: false; reason: SecretValueProblem }
  | { ok: false; reason: "binding_invalid" }
  | { ok: false; reason: "value_required" }
  | { ok: false; reason: "store_full" }
  | { ok: false; reason: "not_found" };

export interface HostSecretStore {
  /** Configuration, home and key as they are now; the file is read only by the calls below. */
  status(): SecretStoreStatus;
  /** Names, bindings and timestamps. Never values. */
  list(): Promise<{ status: SecretStoreStatus; secrets: SecretListing[] }>;
  /**
   * Creates or replaces a secret. Without `value`, only an existing secret's
   * binding changes, and only to the same placement and a subset of its
   * origins: widening where a secret may go needs the value entered again.
   */
  put(
    name: string,
    input: { value?: string; binding: SecretBinding },
  ): Promise<{ ok: true; created: boolean; listing: SecretListing } | SecretWriteRefusal>;
  remove(name: string): Promise<{ ok: true } | SecretWriteRefusal>;
  /** The relay's lookup; throws when the store cannot be read. */
  relaySecret(name: string): Promise<RelaySecret | undefined>;
}

interface HostSecretStoreOptions {
  /** `BRAIN_UI_SECRETS_HOME`, trimmed. */
  home: string | undefined;
  /** `BRAIN_UI_SECRETS_KEY`, verbatim. */
  key: string | undefined;
  layout: GoogleHomeLayout;
  /** What boot laid for the home, held open (`googleHomeMask(..., { hold: true })`). */
  mask: GoogleHomeMask;
  hostUid?: number;
  now?: () => Date;
}

const SETTING = "BRAIN_UI_SECRETS_HOME";

export function createHostSecretStore(options: HostSecretStoreOptions): HostSecretStore {
  const now = options.now ?? (() => new Date());
  const hostUid = options.hostUid ?? process.getuid?.() ?? 0;
  let cache: { identity: string; contents: Contents } | undefined;
  let writes: Promise<unknown> = Promise.resolve();

  function place():
    | { ok: true; home: string }
    | { ok: false; status: SecretStoreStatus & { available: false } } {
    const unavailable = (reason: SecretStoreReason, detail: string) => ({
      ok: false as const,
      status: { available: false as const, reason, detail },
    });
    if (!options.home) return unavailable("home_unset", `${SETTING} is not set.`);
    let checked;
    try {
      checked = checkGoogleHome(options.home, googleHomeAreas(options.layout), {
        hostUid,
        mask: options.mask,
        setting: SETTING,
      });
    } catch {
      return unavailable(
        "home_refused",
        `A directory ${SETTING} is checked against cannot be resolved.`,
      );
    }
    // The check is the Google home's; its words name Google's remedy, so the store gives its own.
    if (!checked.ok)
      return unavailable(
        "home_refused",
        `${SETTING} fails the host-only home check (${checked.reason}): it must be an existing directory with mode 0700, owned by the server's user, outside the brain, the database directory, every host path workers see and every temp area. Host secrets stay unavailable until it passes; a home created, replaced or moved after the server started needs a restart, and a home a worker could see means every secret stored there is exposed and must be rotated.`,
      );
    const problem = googleTokenKeyProblem(options.key);
    if (problem === "token_key_unset")
      return unavailable("key_unset", "BRAIN_UI_SECRETS_KEY is not set.");
    if (problem === "token_key_short")
      return unavailable("key_short", "BRAIN_UI_SECRETS_KEY is shorter than 32 characters.");
    return { ok: true, home: checked.path };
  }

  /** The file's identity, so a cached open is reused only for the same bytes. */
  function readFile(path: string): { identity: string; text: string } | null {
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | O_CLOEXEC);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new StoreUnreadable();
    }
    try {
      const stats = fstatSync(fd);
      if (
        !stats.isFile() ||
        stats.uid !== hostUid ||
        (stats.mode & 0o077) !== 0 ||
        stats.size > SECRETS_FILE_MAX_BYTES
      )
        throw new StoreUnreadable();
      return {
        identity: `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`,
        text: readFileSync(fd, "utf8"),
      };
    } finally {
      closeSync(fd);
    }
  }

  async function load(home: string): Promise<Contents> {
    const found = readFile(join(home, SECRETS_FILE));
    if (!found) return { version: 1, secrets: {} };
    if (cache?.identity === found.identity) return cache.contents;
    const opened = await openGoogleEnvelope(found.text, options.key!);
    if (!opened.ok)
      throw opened.reason === "token_key_mismatch" ? new StoreKeyMismatch() : new StoreUnreadable();
    const parsed = contentsSchema.safeParse(opened.value);
    if (!parsed.success) throw new StoreUnreadable();
    cache = { identity: found.identity, contents: parsed.data };
    return parsed.data;
  }

  async function save(home: string, contents: Contents): Promise<void> {
    const sealed = await sealGoogleEnvelope(contents, options.key!);
    const temporary = join(home, `.${SECRETS_FILE}.${crypto.randomUUID()}.tmp`);
    const fd = openSync(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | O_CLOEXEC,
      0o600,
    );
    try {
      writeSync(fd, sealed);
      fsyncSync(fd);
    } catch (error) {
      closeSync(fd);
      rmSync(temporary, { force: true });
      throw error;
    }
    closeSync(fd);
    try {
      renameSync(temporary, join(home, SECRETS_FILE));
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
    try {
      const dir = openSync(home, constants.O_RDONLY | constants.O_DIRECTORY | O_CLOEXEC);
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
    } catch {
      /* The rename is in place; a directory fsync this filesystem refuses changes nothing. */
    }
    cache = undefined;
  }

  /** The store's contents, or why they cannot be read, as a status. */
  async function read(): Promise<
    | { ok: true; home: string; contents: Contents }
    | { ok: false; status: SecretStoreStatus & { available: false } }
  > {
    const placed = place();
    if (!placed.ok) return placed;
    try {
      return { ok: true, home: placed.home, contents: await load(placed.home) };
    } catch (error) {
      return {
        ok: false,
        status:
          error instanceof StoreKeyMismatch
            ? {
                available: false,
                reason: "store_key_mismatch",
                detail: `${SECRETS_FILE} does not open with BRAIN_UI_SECRETS_KEY: the key differs from the one it was written with, or the file was changed.`,
              }
            : {
                available: false,
                reason: "store_unreadable",
                detail: `${SECRETS_FILE} in ${SETTING} cannot be read as a sealed secret store.`,
              },
      };
    }
  }

  const listing = (name: string, record: Contents["secrets"][string]): SecretListing => ({
    name,
    origins: [...record.origins],
    placement: record.placement,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  });

  /** Writes run one at a time, each on the contents as they are when it starts. */
  function serialized<T>(work: () => Promise<T>): Promise<T> {
    const run = writes.then(work, work);
    writes = run.catch(() => {});
    return run;
  }

  return {
    status() {
      const placed = place();
      return placed.ok ? { available: true } : placed.status;
    },
    async list() {
      const state = await read();
      if (!state.ok) return { status: state.status, secrets: [] };
      return {
        status: { available: true },
        secrets: Object.entries(state.contents.secrets)
          .map(([name, record]) => listing(name, record))
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
    },
    put(name, input) {
      return serialized(async () => {
        if (!isSecretName(name)) return { ok: false, reason: "name_invalid" } as const;
        const binding = secretBindingSchema.safeParse(input.binding);
        if (!binding.success) return { ok: false, reason: "binding_invalid" } as const;
        if (input.value !== undefined) {
          const problem = secretValueProblem(input.value);
          if (problem) return { ok: false, reason: problem } as const;
        }
        const state = await read();
        if (!state.ok) return { ok: false, reason: "unavailable", status: state.status } as const;
        const existing = state.contents.secrets[name];
        const origins = [...new Set(binding.data.origins)];
        if (input.value === undefined) {
          // Only narrowing an existing binding keeps its value.
          if (
            !existing ||
            existing.placement !== binding.data.placement ||
            !origins.every((origin) => existing.origins.includes(origin))
          )
            return { ok: false, reason: "value_required" } as const;
        }
        if (!existing && Object.keys(state.contents.secrets).length >= SECRET_MAX_COUNT)
          return { ok: false, reason: "store_full" } as const;
        const at = now().toISOString();
        const record = {
          value: input.value ?? existing!.value,
          origins,
          placement: binding.data.placement,
          createdAt: existing?.createdAt ?? at,
          updatedAt: at,
        };
        await save(state.home, {
          version: 1,
          secrets: { ...state.contents.secrets, [name]: record },
        });
        return { ok: true, created: !existing, listing: listing(name, record) } as const;
      });
    },
    remove(name) {
      return serialized(async () => {
        if (!isSecretName(name)) return { ok: false, reason: "name_invalid" } as const;
        const state = await read();
        if (!state.ok) return { ok: false, reason: "unavailable", status: state.status } as const;
        if (!state.contents.secrets[name]) return { ok: false, reason: "not_found" } as const;
        const secrets = { ...state.contents.secrets };
        delete secrets[name];
        await save(state.home, { version: 1, secrets });
        return { ok: true } as const;
      });
    },
    async relaySecret(name) {
      const state = await read();
      if (!state.ok) throw new Error(state.status.detail);
      const record = state.contents.secrets[name];
      return record
        ? { value: record.value, origins: record.origins, placement: record.placement }
        : undefined;
    },
  };
}

class StoreUnreadable extends Error {
  override name = "StoreUnreadable";
}
class StoreKeyMismatch extends Error {
  override name = "StoreKeyMismatch";
}
