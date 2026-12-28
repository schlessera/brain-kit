import { JsonCopier } from "./json-copier.js";

const HEAD = 48;

interface ValidatedEvidence {
  readonly bytes: number;
  readonly sha256: string;
}

/**
 * Re-reads the finished file before it may be published: every line is one
 * JSON value, the records are numbered without a gap, the header comes first
 * and the coverage last. Streams, so its memory does not grow with the file.
 */
export async function validateEvidence(
  chunks: AsyncIterable<Uint8Array>,
  expected: { readonly bytes: number; readonly records: number },
): Promise<ValidatedEvidence> {
  const hash = new Bun.CryptoHasher("sha256");
  let bytes = 0,
    seq = 0,
    lines = 0,
    covered = false;
  let syntax = new JsonCopier(null);
  let head = "";
  for await (const chunk of chunks) {
    hash.update(chunk);
    bytes += chunk.length;
    for (let from = 0; from < chunk.length;) {
      const newline = chunk.indexOf(0x0a, from),
        to = newline < 0 ? chunk.length : newline;
      if (head.length < HEAD)
        head += Buffer.from(chunk.subarray(from, Math.min(to, from + HEAD - head.length))).toString(
          "latin1",
        );
      if (!syntax.push(chunk, from, to)) throw new Error("evidence file has a malformed line");
      if (newline < 0) break;
      if (!syntax.complete || covered) throw new Error("evidence file is not complete lines");
      if (head.startsWith(`{"seq":${seq + 1},`)) seq++;
      else if (head.startsWith('{"type":"coverage",')) covered = true;
      else if (
        lines === 0 ? !head.startsWith('{"format":') : !head.startsWith('{"type":"branches",')
      )
        throw new Error("evidence file has an unexpected line");
      lines++;
      head = "";
      syntax = new JsonCopier(null);
      from = to + 1;
    }
  }
  if (!covered || head !== "" || seq !== expected.records || bytes !== expected.bytes)
    throw new Error("evidence file does not match what was written");
  return { bytes, sha256: hash.digest("hex") };
}
