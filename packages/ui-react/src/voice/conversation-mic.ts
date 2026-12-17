import { openPcmMicrophone, pcm16Bytes } from "./pcm-capture.js";

/**
 * A 0–1 meter reading from a block's RMS amplitude. Display only: it never
 * gates capture, endpointing or playback evidence.
 */
function meterLevel(rms: number) {
  return Math.max(0, Math.min(1, rms / 0.25));
}

/** Concrete browser PCM transport. No recorder codec or independent speech service. */
export function openConversationMicrophone(
  rate: number,
  receive: (pcm: Uint8Array, speaking: boolean, level: number) => void,
  opened: () => void,
  interrupted: () => void,
) {
  return openPcmMicrophone(
    rate,
    (pcm, rms) => receive(pcm16Bytes(pcm), rms > 0.015, meterLevel(rms)),
    opened,
    interrupted,
  );
}
