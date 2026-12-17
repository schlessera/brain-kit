/**
 * Deterministic WebM/Opus cluster extractor and 2,400-chunk (10-minute)
 * builder for the tiered endurance proof. Reuses the real EBML/Segment/Tracks
 * header and real Chromium-encoded Opus packets captured during the 2.5-minute
 * native MediaRecorder soak so packet accounting, 2,400-chunk IndexedDB
 * commits, concatenation, SHA-256 and `AudioContext.decodeAudioData` all run
 * against real Opus audio at full 10-minute scale.
 */

export interface ExtractedWebmOpus {
  /** Exact EBML + Segment(unknown) + Info + Tracks prefix up to the first Cluster. */
  header: Uint8Array<ArrayBuffer>;
  /** Track number read from `Tracks` (typically 1). */
  trackNumber: number;
  /** Samples at 48 kHz carried by each extracted Opus packet (e.g. 960 or 2880). */
  packetSamples: number;
  /** Raw Opus packets extracted from real MediaRecorder SimpleBlocks. */
  packets: Uint8Array<ArrayBuffer>[];
}

const MASTERS = new Set([0x18538067, 0x1f43b675, 0xa0, 0x1654ae6b, 0xae]);

function readVint(
  bytes: Uint8Array,
  offset: number,
  isId = false,
): { value: number; width: number; unknown: boolean } | null {
  const first = bytes[offset];
  if (first === undefined || first === 0) return null;
  let width = 1;
  while (!(first & (0x80 >> (width - 1)))) width++;
  if (width > (isId ? 4 : 8) || offset + width > bytes.length) return null;
  let value = isId ? first : first & (0xff >> width);
  let unknown = !isId && value === 0xff >> width;
  for (let i = 1; i < width; i++) {
    const byte = bytes[offset + i]!;
    value = value * 256 + byte;
    unknown &&= byte === 255;
  }
  return { value, width, unknown };
}

/** RFC 6716 §3.1–3.2 Opus packet sample count @ 48 kHz (codes 0–3), or null. */
function opusPacketSamples(packet: Uint8Array): number | null {
  if (packet.length < 2) return null;
  const toc = packet[0]!;
  const code = toc & 3;
  const config = toc >> 3;
  const frameSamples =
    config < 12
      ? [480, 960, 1920, 2880][config % 4]!
      : config < 16
        ? [480, 960][config % 2]!
        : [120, 240, 480, 960][config % 4]!;
  let count: number;
  if (code === 0) count = 1;
  else if (code === 1 || code === 2) count = 2;
  else {
    const control = packet[1];
    if (control === undefined) return null;
    count = control & 63;
    if (!count) return null;
  }
  const total = frameSamples * count;
  return total > 0 && total <= 5760 ? total : null;
}

/** Extract the Segment header prefix and real Opus packets from a Chromium WebM recording. */
export function extractWebmOpus(bytes: Uint8Array, maxPackets = 256): ExtractedWebmOpus {
  let pos = 0;
  let firstClusterOffset = -1;
  let trackNumber = 1;
  const bySamples = new Map<number, Uint8Array<ArrayBuffer>[]>();

  while (pos < bytes.length) {
    const start = pos;
    const id = readVint(bytes, pos, true);
    if (!id) break;
    pos += id.width;
    const size = readVint(bytes, pos, false);
    if (!size) break;
    pos += size.width;

    if (id.value === 0x1f43b675 && firstClusterOffset < 0) {
      firstClusterOffset = start;
    }

    if (MASTERS.has(id.value)) {
      // Descend into Segment, Cluster, Tracks, TrackEntry, BlockGroup.
      continue;
    }
    if (size.unknown || pos + size.value > bytes.length) break;
    const payload = bytes.subarray(pos, pos + size.value);
    pos += size.value;

    if (id.value === 0xd7) {
      let n = 0;
      for (const byte of payload) n = n * 256 + byte;
      if (n > 0) trackNumber = n;
    } else if (id.value === 0xa3 || id.value === 0xa1) {
      const t = readVint(payload, 0, false);
      if (!t || t.unknown || t.value !== trackNumber || payload.length < t.width + 4) continue;
      if (payload[t.width + 2]! & 6) continue; // skip laced blocks
      const packet = new Uint8Array(payload.subarray(t.width + 3));
      const samples = opusPacketSamples(packet);
      if (samples === null) continue;
      let bucket = bySamples.get(samples);
      if (!bucket) {
        bucket = [];
        bySamples.set(samples, bucket);
      }
      if (bucket.length < maxPackets) bucket.push(packet);
    }
  }

  if (firstClusterOffset <= 0) throw new Error("Missing WebM Cluster boundary in native recording");
  let bestSamples = 0;
  let bestPackets: Uint8Array<ArrayBuffer>[] = [];
  for (const [samples, bucket] of bySamples) {
    if (bucket.length > bestPackets.length) {
      bestSamples = samples;
      bestPackets = bucket;
    }
  }
  if (!bestPackets.length) {
    throw new Error("No Opus packets extracted from native recording");
  }
  return {
    header: new Uint8Array(bytes.subarray(0, firstClusterOffset)),
    trackNumber,
    packetSamples: bestSamples,
    packets: bestPackets,
  };
}

function encodeVintSize(length: number): Uint8Array {
  if (length < 0x7f) return new Uint8Array([0x80 | length]);
  if (length < 0x3fff) return new Uint8Array([0x40 | (length >> 8), length & 0xff]);
  if (length < 0x1fffff)
    return new Uint8Array([0x20 | (length >> 16), (length >> 8) & 0xff, length & 0xff]);
  throw new RangeError(`Oversized EBML element: ${length}`);
}

function encodeUintBytes(value: number): Uint8Array {
  if (value === 0) return new Uint8Array([0]);
  const out: number[] = [];
  let n = value;
  while (n > 0) {
    out.unshift(n & 0xff);
    n = Math.floor(n / 256);
  }
  return new Uint8Array(out);
}

const UNKNOWN_CLUSTER_HEADER = new Uint8Array([
  0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
]);

function buildClusterChunk(
  prefix: Uint8Array | null,
  clusterStartMs: number,
  trackNumber: number,
  packetSamples: number,
  packets: readonly Uint8Array[],
): Uint8Array<ArrayBuffer> {
  if (trackNumber < 1 || trackNumber >= 0x7f) throw new RangeError("Unsupported track number");
  const tcBytes = encodeUintBytes(clusterStartMs);
  const blocks: Uint8Array[] = [];
  let blocksBytes = 0;
  for (let i = 0; i < packets.length; i++) {
    const packet = packets[i]!;
    const relMs = Math.round((i * packetSamples) / 48);
    const payloadLen = 4 + packet.length;
    const sizeVint = encodeVintSize(payloadLen);
    const block = new Uint8Array(1 + sizeVint.length + payloadLen);
    let offset = 0;
    block[offset++] = 0xa3; // SimpleBlock
    block.set(sizeVint, offset);
    offset += sizeVint.length;
    block[offset++] = 0x80 | trackNumber;
    block[offset++] = (relMs >> 8) & 0xff;
    block[offset++] = relMs & 0xff;
    block[offset++] = 0x80; // keyframe
    block.set(packet, offset);
    blocks.push(block);
    blocksBytes += block.length;
  }
  const total =
    (prefix?.length ?? 0) + UNKNOWN_CLUSTER_HEADER.length + 2 + tcBytes.length + blocksBytes;
  const out = new Uint8Array(total);
  let cursor = 0;
  if (prefix) {
    out.set(prefix, cursor);
    cursor += prefix.length;
  }
  out.set(UNKNOWN_CLUSTER_HEADER, cursor);
  cursor += UNKNOWN_CLUSTER_HEADER.length;
  out[cursor++] = 0xe7; // Cluster Timecode
  out[cursor++] = 0x80 | tcBytes.length;
  out.set(tcBytes, cursor);
  cursor += tcBytes.length;
  for (const block of blocks) {
    out.set(block, cursor);
    cursor += block.length;
  }
  return out;
}

/**
 * Build `chunkCount` WebM/Opus chunks spanning exactly `targetMs` (default 600,000 ms
 * = 28,800,000 samples @ 48 kHz) by distributing real Chromium Opus packets evenly
 * across clusters via exact integer steps, plus one overflow chunk past `targetMs`.
 */
export function buildSyntheticWebmChunks(
  source: ExtractedWebmOpus,
  chunkCount = 2400,
  targetMs = 600_000,
): { chunks: Uint8Array<ArrayBuffer>[]; overflowChunk: Uint8Array<ArrayBuffer> } {
  const targetSamples = targetMs * 48;
  if (targetSamples % source.packetSamples !== 0) {
    throw new Error(
      `Opus packet size ${source.packetSamples} does not divide ${targetSamples} samples evenly`,
    );
  }
  const totalPackets = targetSamples / source.packetSamples;
  if (totalPackets < chunkCount) {
    throw new Error(`Not enough packets (${totalPackets}) to populate ${chunkCount} chunks`);
  }

  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let emittedPackets = 0;
  let packetIndex = 0;
  const take = (n: number): Uint8Array[] => {
    const out: Uint8Array[] = [];
    for (let i = 0; i < n; i++) {
      out.push(source.packets[packetIndex % source.packets.length]!);
      packetIndex++;
    }
    return out;
  };
  for (let i = 0; i < chunkCount; i++) {
    const nextTotal = Math.floor(((i + 1) * totalPackets) / chunkCount);
    const frames = nextTotal - emittedPackets;
    const clusterStartMs = Math.round((emittedPackets * source.packetSamples) / 48);
    const bytes = buildClusterChunk(
      i === 0 ? source.header : null,
      clusterStartMs,
      source.trackNumber,
      source.packetSamples,
      take(frames),
    );
    chunks.push(bytes);
    emittedPackets = nextTotal;
  }
  const overflowFrames = Math.max(1, Math.round(totalPackets / chunkCount));
  const overflowStartMs = Math.round((emittedPackets * source.packetSamples) / 48);
  const overflowChunk = buildClusterChunk(
    null,
    overflowStartMs,
    source.trackNumber,
    source.packetSamples,
    take(overflowFrames),
  );
  return { chunks, overflowChunk };
}
