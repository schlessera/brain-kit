import { retainRecordingProof } from "./offline/recording-proof-client.ts";
/// <reference types="@vitest/browser-playwright" />
import { expect, inject, test, vi } from "vitest";
import {
  createRecordingStore,
  RECORDING_MAX_BYTES,
  RECORDING_MAX_MS,
} from "../../src/lib/recordings.js";
import { createEncodedDurationMeter } from "../../src/voice/encoded-duration.js";
import type { LocalCaptureChunk, LocalCaptureStopReason } from "../../src/voice/local-capture.js";
import { updateHeld } from "../../src/lib/update-holds.js";
import { recordingCell } from "./offline/recording-cell.ts";
import { AUDIO_FIXTURES, generateWav } from "./offline/audio-fixtures.ts";
import { installWavMicrophone, watchMicrophone } from "./offline/fake-microphone.ts";
import { buildSyntheticWebmChunks, extractWebmOpus } from "./offline/webm-opus-stress.ts";

declare module "vitest" {
  interface ProvidedContext {
    enduranceFull?: boolean;
  }
}

const ENDURANCE_FULL = inject("enduranceFull") === true;

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

// Tiered endurance cadence (docs/decisions/browser-shards-and-endurance-cadence.md):
// - Default (main pushes and draft heavy feedback; endurance is post-merge, so PR
//   confirmation never runs it): 2.5-minute (150 s) real-time MediaRecorder soak at
//   250 ms timeslice (at least 450 native IndexedDB commits, quota, recovery, assembly,
//   decode) PLUS a fast synthetic 10-minute (600 s, 2,400-chunk) WebM/Opus packet-
//   accounting, IndexedDB commit, concatenation, SHA-256 and decode stress test built
//   from the real Chromium Opus packets captured in part 1.
// - Nightly schedule & manual BRAIN_ENDURANCE_FULL=1: full 10-minute real-time
//   `AUDIO_FIXTURES.note10m05s` soak against the unchanged 600,000 ms audio limit
//   and 660,000 ms monotonic wall backstop (#3225).
// Only the active branch registers its test so proof-case-report never sees skipped cases,
// while static AST discovery still observes both scenarios.
if (ENDURANCE_FULL) {
  test("ten-minute native endurance preserves sustained commits, full-length decode and resource cleanup", async (ctx) => {
    const c = recordingCell(ctx);
    const mic = installWavMicrophone(generateWav(AUDIO_FIXTURES.note10m05s));
    c.cleanup.push(() => mic.restore());
    const microphone = watchMicrophone();
    c.cleanup.push(() => microphone.restore());
    const started = performance.now();
    const capture = await c.store.start();
    const ended = await capture.ended;
    const stoppedAfterMs = performance.now() - started;
    const row = (await c.store.list("account:odysseus"))[0]!;
    const evidencePlay = await c.store.playback(row.partition, row.id);
    try {
      await retainRecordingProof("endurance", await (await fetch(evidencePlay.url)).arrayBuffer(), {
        row,
        ended,
        stoppedAfterMs,
      });
    } finally {
      evidencePlay.revoke();
    }
    expect(ended).toBe("limit");
    expect(stoppedAfterMs).toBeLessThan(605_000);
    expect(row.savedThroughMs, "capture reaches the ten-minute boundary").toBeGreaterThan(598_000);
    expect(row.savedThroughMs).toBeLessThanOrEqual(600_000);
    expect(c.events.filter((e) => e.kind === "warning")).toHaveLength(1);
    expect(c.events.at(-1)?.message).toBe(
      "Stopped at the 10-minute limit. Your recording is saved.",
    );
    expect(row.state).toBe("saved");
    const commits = c.events.filter((event) => event.kind === "committed");
    const chunks = (await c.partitions.open(row.partition).list(`recording:chunk:${row.id}:`))
      .map((entry) => entry.value as LocalCaptureChunk)
      .sort((a, b) => a.index - b.index);
    // Hundreds of sequential native writes and a full-size concatenation/hash
    // are the endurance obligations that the short callback proof cannot cover.
    expect(chunks.length, "sustained native commits across the full recording").toBeGreaterThan(
      500,
    );
    expect(row.chunkCount).toBe(chunks.length);
    expect(commits.map((event) => event.savedThroughMs)).toEqual(
      chunks.map((chunk) => chunk.endMs),
    );
    for (const [index, chunk] of chunks.entries()) {
      expect(chunk.index).toBe(index);
      expect(chunk.startMs).toBe(index === 0 ? 0 : chunks[index - 1]!.endMs);
      expect(chunk.endMs).toBeGreaterThan(chunk.startMs);
      expect(chunk.endMs).toBeLessThanOrEqual(600_000);
      expect(chunk.data.size).toBeGreaterThan(0);
    }
    expect(row.savedThroughMs).toBe(chunks.at(-1)!.endMs);
    expect(row.bytes).toBe(chunks.reduce((sum, chunk) => sum + chunk.data.size, 0));
    expect(row.bytes).toBeLessThanOrEqual(104_857_600);
    expect(microphone.streams).toHaveLength(1);
    expect(microphone.streams[0]!.getTracks().every((track) => track.readyState === "ended")).toBe(
      true,
    );
    expect(c.store.busy()).toBe(false);
    expect(c.store.active()).toBeNull();
    expect(updateHeld(c.root)).toBe(false);
    await navigator.locks.request("brain-ui:recording", { ifAvailable: true }, (lock) =>
      expect(lock).not.toBeNull(),
    );
    const play = await c.store.playback(row.partition, row.id);
    ctx.onTestFinished(() => play.revoke());
    const context = new AudioContext();
    ctx.onTestFinished(() => context.close());
    const bytes = await (await fetch(play.url)).arrayBuffer();
    expect(bytes.byteLength).toBe(row.bytes);
    const digest = await sha256Hex(bytes);
    expect(digest, "all retained encoded chunks participate in the final hash").toBe(
      row.contentHash,
    );
    const decoded = await context.decodeAudioData(bytes);
    console.info(
      "recording endurance (full)",
      JSON.stringify({
        elapsedMs: performance.now() - started,
        chunks: row.chunkCount,
        bytes: row.bytes,
        savedThroughMs: row.savedThroughMs,
        decodedSeconds: decoded.duration,
      }),
    );
    await retainRecordingProof("endurance", await (await fetch(play.url)).arrayBuffer(), {
      row,
      ended,
      stoppedAfterMs,
      decodedSeconds: decoded.duration,
      elapsedMs: performance.now() - started,
    });
    expect(decoded.duration).toBeGreaterThan(598);
    expect(decoded.duration).toBeLessThanOrEqual(600.1);
    expect(Math.abs(decoded.duration * 1000 - row.savedThroughMs)).toBeLessThan(150);
    play.revoke();
    await expect(fetch(play.url), "full-length playback URL is released").rejects.toThrow();
  }, 650_000);
} else {
  test("tiered native endurance (150 s real-time 250 ms capture + 10-minute 2,400-chunk WebM/Opus stress) preserves commits, recovery, decode and cleanup", async (ctx) => {
    // Part 1: 2.5-minute (150 s) real-time MediaRecorder capture at 250 ms timeslice (at least 450 chunks).
    const c = recordingCell(ctx);
    const targetRealTimeMs = 150_000;
    const budgetBefore = await c.store.budget();
    const mic = installWavMicrophone(
      generateWav({ ...AUDIO_FIXTURES.note10m05s, name: "odysseus-note-155s", seconds: 155 }),
    );
    c.cleanup.push(() => mic.restore());
    const microphone = watchMicrophone();
    c.cleanup.push(() => microphone.restore());

    const started = performance.now();
    const capture = await c.store.start({ timesliceMs: 250 });
    await new Promise<void>((resolve, reject) => {
      const unsubscribe = c.store.onEvent((event) => {
        if (event.kind === "committed" && event.savedThroughMs >= targetRealTimeMs) {
          unsubscribe();
          resolve();
        } else if (event.kind === "stopped" || event.kind === "refused") {
          unsubscribe();
          reject(new Error(`Capture ended early (${event.kind}): ${event.message ?? ""}`));
        }
      });
      c.cleanup.push(unsubscribe);
    });
    const ended = await capture.stop("user");
    const stoppedAfterMs = performance.now() - started;

    expect(ended).toBe("user");
    expect(stoppedAfterMs).toBeLessThan(170_000);
    const row = (await c.store.list("account:odysseus"))[0]!;
    expect(row.state).toBe("saved");
    expect(row.savedThroughMs, "real-time capture reaches 2.5 minutes").toBeGreaterThanOrEqual(
      targetRealTimeMs,
    );
    expect(row.savedThroughMs).toBeLessThan(targetRealTimeMs + 5_000);

    const commits = c.events.filter((event) => event.kind === "committed");
    const chunks = (await c.partitions.open(row.partition).list(`recording:chunk:${row.id}:`))
      .map((entry) => entry.value as LocalCaptureChunk)
      .sort((a, b) => a.index - b.index);
    expect(
      chunks.length,
      "250 ms timeslice sustains >= 450 native commits across 150 s",
    ).toBeGreaterThanOrEqual(450);
    expect(row.chunkCount).toBe(chunks.length);
    expect(commits.map((event) => event.savedThroughMs)).toEqual(
      chunks.map((chunk) => chunk.endMs),
    );
    for (const [index, chunk] of chunks.entries()) {
      expect(chunk.index).toBe(index);
      expect(chunk.startMs).toBe(index === 0 ? 0 : chunks[index - 1]!.endMs);
      expect(chunk.endMs).toBeGreaterThan(chunk.startMs);
      expect(chunk.data.size).toBeGreaterThan(0);
    }
    expect(row.savedThroughMs).toBe(chunks.at(-1)!.endMs);
    expect(row.bytes).toBe(chunks.reduce((sum, chunk) => sum + chunk.data.size, 0));
    expect(row.bytes).toBeLessThanOrEqual(RECORDING_MAX_BYTES);

    // IndexedDB quota accounting reflects retained bytes: the remaining budget
    // falls by at least what the recording holds.
    const budgetAfter = await c.store.budget();
    expect(budgetAfter.canRecord).toBe(true);
    expect(
      budgetBefore.bytes - budgetAfter.bytes,
      "budget falls by the retained recording",
    ).toBeGreaterThanOrEqual(row.bytes);

    expect(microphone.streams).toHaveLength(1);
    expect(microphone.streams[0]!.getTracks().every((track) => track.readyState === "ended")).toBe(
      true,
    );
    expect(c.store.busy()).toBe(false);
    expect(c.store.active()).toBeNull();
    expect(updateHeld(c.root)).toBe(false);
    await navigator.locks.request("brain-ui:recording", { ifAvailable: true }, (lock) =>
      expect(lock).not.toBeNull(),
    );

    // Fresh store recovery from IndexedDB reproduces the committed recording row.
    const reloaded = createRecordingStore({
      root: c.root,
      partitions: c.partitions,
      heldAccountKey: () => "odysseus",
    });
    ctx.onTestFinished(() => reloaded.dispose());
    expect((await reloaded.recover(row.partition)).recordings).toEqual([row]);

    const play = await reloaded.playback(row.partition, row.id);
    ctx.onTestFinished(() => play.revoke());
    const realBytes = await (await fetch(play.url)).arrayBuffer();
    expect(realBytes.byteLength).toBe(row.bytes);
    expect(await sha256Hex(realBytes), "real-time WebM hash matches store digest").toBe(
      row.contentHash,
    );

    const context = new AudioContext();
    ctx.onTestFinished(() => context.close());
    const decodedReal = await context.decodeAudioData(realBytes.slice(0));
    expect(decodedReal.duration).toBeGreaterThan(149);
    expect(Math.abs(decodedReal.duration * 1000 - row.savedThroughMs)).toBeLessThan(150);
    await retainRecordingProof("endurance", realBytes.slice(0), {
      mode: "tiered-150s",
      row,
      ended,
      stoppedAfterMs,
      decodedSeconds: decodedReal.duration,
    });
    play.revoke();
    await expect(fetch(play.url), "real-time playback URL is released").rejects.toThrow();

    // Part 2: Fast synthetic 10-minute (600 s, 2,400-chunk) WebM/Opus packet-accounting,
    // IndexedDB commit, concatenation, SHA-256, and decode stress test using real Opus packets.
    expect(RECORDING_MAX_MS, "production ten-minute limit stays untouched").toBe(600_000);
    const stressStarted = performance.now();
    const extracted = extractWebmOpus(new Uint8Array(realBytes));
    const { chunks: syntheticChunks, overflowChunk } = buildSyntheticWebmChunks(extracted, 2400);
    expect(syntheticChunks).toHaveLength(2400);

    const stressCell = recordingCell(ctx);
    const meter = createEncodedDurationMeter("audio/webm;codecs=opus");
    const stop = vi.fn(async (reason: LocalCaptureStopReason) => reason);
    const sink = stressCell.store.sink();
    await sink.begin!({ mimeType: "audio/webm;codecs=opus", stop });
    stressCell.cleanup.push(async () => {
      await sink.end!("interrupted");
    });

    let lastEndMs = 0;
    for (let i = 0; i < syntheticChunks.length; i++) {
      const chunkBytes = syntheticChunks[i]!;
      const samples = meter.push(chunkBytes);
      expect(samples, `packet accounting parses chunk ${i}`).not.toBeNull();
      const endMs = Math.floor(samples! / 48);
      expect(endMs).toBeGreaterThan(lastEndMs);
      if (endMs < RECORDING_MAX_MS - 250) {
        expect(stop, `limit stop does not fire early at ${endMs} ms`).not.toHaveBeenCalled();
      }
      await sink.chunk({
        index: i,
        startMs: lastEndMs,
        endMs,
        data: new Blob([chunkBytes], { type: "audio/webm;codecs=opus" }),
      });
      lastEndMs = endMs;
    }
    expect(lastEndMs, "2,400 synthetic chunks reach exactly 600,000 ms").toBe(600_000);

    // One chunk past 600,000 ms triggers the production limit stop without persisting past 10m.
    const overSamples = meter.push(overflowChunk)!;
    expect(Math.floor(overSamples / 48)).toBeGreaterThan(600_000);
    await sink.chunk({
      index: 2400,
      startMs: lastEndMs,
      endMs: Math.floor(overSamples / 48),
      data: new Blob([overflowChunk], { type: "audio/webm;codecs=opus" }),
    });
    expect(stop, "limit stop is invoked at the 10-minute boundary").toHaveBeenCalledWith("limit");
    expect(
      stop.mock.calls.every(([reason]) => reason === "limit"),
      "every stop invocation uses reason 'limit'",
    ).toBe(true);
    await sink.end!("limit");

    const stressRow = (await stressCell.store.list("account:odysseus"))[0]!;
    expect(stressRow).toMatchObject({
      state: "saved",
      chunkCount: 2400,
      durationMs: 600_000,
      savedThroughMs: 600_000,
    });
    expect(stressRow.bytes).toBeLessThanOrEqual(RECORDING_MAX_BYTES);

    const stressPlay = await stressCell.store.playback(stressRow.partition, stressRow.id);
    ctx.onTestFinished(() => stressPlay.revoke());
    const stressBytes = await (await fetch(stressPlay.url)).arrayBuffer();
    expect(stressBytes.byteLength).toBe(stressRow.bytes);
    expect(await sha256Hex(stressBytes), "all 2,400 chunks participate in SHA-256").toBe(
      stressRow.contentHash,
    );
    const decodedStress = await context.decodeAudioData(stressBytes);
    expect(
      decodedStress.duration,
      "concatenated 10-minute WebM/Opus decodes cleanly",
    ).toBeGreaterThan(599);
    expect(decodedStress.duration).toBeLessThanOrEqual(600.1);
    expect(Math.abs(decodedStress.duration * 1000 - stressRow.savedThroughMs)).toBeLessThan(150);
    stressPlay.revoke();
    await expect(fetch(stressPlay.url), "stress playback URL is released").rejects.toThrow();

    console.info(
      "recording endurance (tiered)",
      JSON.stringify({
        totalElapsedMs: Math.round(performance.now() - started),
        realTimeMs: Math.round(stoppedAfterMs),
        realChunks: row.chunkCount,
        realDecodedSeconds: decodedReal.duration,
        stressElapsedMs: Math.round(performance.now() - stressStarted),
        stressChunks: stressRow.chunkCount,
        stressDecodedSeconds: decodedStress.duration,
      }),
    );
    // A raw watchdog: watchdogMs lives under scripts/, which would make every
    // endurance input git-dependent, and browser_determinism never repeats this
    // spec, so its deadline factor is always 1.
  }, 240_000);
}
