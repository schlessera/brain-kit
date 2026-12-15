/** Host-only, bounded inspection of the provider's initial Messages SSE usage. */
export interface InferenceUsage {
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}
const MAX_INITIAL_USAGE_BYTES = 64 * 1024;

/** No parsing or await occurs on a chunk's forwarding path. Unknown data is absent. */
export function inferenceUsageObserver(record: (usage: InferenceUsage) => void) {
  const decoder = new TextDecoder();
  let retained = 0,
    done = false,
    skipLF = false,
    event: string | undefined;
  let lineParts: string[] = [],
    data: string[] = [];
  const frame = () => {
    const label = event,
      fields = data;
    event = undefined;
    data = [];
    if (!fields.length) return;
    let value: any;
    try {
      value = JSON.parse(fields.join("\n"));
    } catch {
      done = true;
      return;
    }
    if (value?.type === "ping" && (!label || label === "ping")) return;
    done = true;
    if (value?.type !== "message_start" || (label && label !== "message_start")) return;
    const usage = value?.message?.usage;
    if (!usage || typeof usage !== "object" || Array.isArray(usage)) return;
    const result: InferenceUsage = {};
    for (const [source, target] of [
      ["input_tokens", "inputTokens"],
      ["cache_read_input_tokens", "cacheReadTokens"],
      ["cache_creation_input_tokens", "cacheCreationTokens"],
    ] as const) {
      const count = usage[source];
      if (count === undefined || count === null) continue;
      if (!Number.isSafeInteger(count) || count < 0) return;
      result[target] = count;
    }
    if (Object.keys(result).length) record(result);
  };
  const processLine = (text: string) => {
    if (!text) {
      frame();
      return;
    }
    if (text.charCodeAt(0) === 58 /* ':' */) return;
    const colon = text.indexOf(":"),
      field = colon < 0 ? text : text.slice(0, colon);
    let value = colon < 0 ? "" : text.slice(colon + 1);
    if (value.charCodeAt(0) === 32 /* ' ' */) value = value.slice(1);
    if (field === "event") event = value; // SSE: the last event field wins.
    else if (field === "data") data.push(value);
  };
  const parse = (chunk: Uint8Array) => {
    if (done) return;
    try {
      // Slice between delimiters directly; each delimiter is scanned at most once per chunk.
      const decoded = decoder.decode(chunk, { stream: true });
      const len = decoded.length;
      if (len === 0) return;
      let start = 0;
      if (skipLF) {
        skipLF = false;
        if (decoded.charCodeAt(0) === 10 /* '\n' */) start = 1;
      }
      let nextLF = decoded.indexOf("\n", start);
      let nextCR = decoded.indexOf("\r", start);
      while (start < len && !done) {
        const delim = nextLF < 0 ? nextCR : nextCR < 0 ? nextLF : nextLF < nextCR ? nextLF : nextCR;
        if (delim < 0) {
          lineParts.push(start === 0 ? decoded : decoded.slice(start));
          return;
        }
        const segment = decoded.slice(start, delim);
        let fullLine: string;
        if (lineParts.length) {
          lineParts.push(segment);
          fullLine = lineParts.join("");
          lineParts = [];
        } else {
          fullLine = segment;
        }
        if (delim === nextCR) {
          if (delim + 1 < len) {
            start = decoded.charCodeAt(delim + 1) === 10 ? delim + 2 : delim + 1;
          } else {
            skipLF = true;
            start = len;
          }
        } else {
          start = delim + 1;
        }
        processLine(fullLine);
        if (done) break;
        if (nextLF >= 0 && nextLF < start) nextLF = decoded.indexOf("\n", start);
        if (nextCR >= 0 && nextCR < start) nextCR = decoded.indexOf("\r", start);
      }
    } catch {
      done = true; /* Diagnostics never break the response. */
    }
  };
  return (chunk: Uint8Array) => {
    if (done || retained >= MAX_INITIAL_USAGE_BYTES) return;
    const observed = chunk.subarray(0, MAX_INITIAL_USAGE_BYTES - retained);
    retained += observed.byteLength;
    queueMicrotask(() => parse(observed));
  };
}
