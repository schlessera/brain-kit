import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { VoicePreviewState } from "@schlessera/brain-ui-kit";
import type { VoicePreviewRequest } from "@schlessera/brain-ui-sdk/protocol";
import { ApiRequestError } from "../lib/api-client.js";
import type { BrainUiRoot } from "../root.js";

const reasons: Record<string, string> = {
  PREVIEW_CHANGED: "Persona changed. Reload before previewing.",
  PREVIEW_VOICE: "That voice is no longer available.",
  PREVIEW_LIMIT: "Check the phrase and instruction byte limits.",
  PREVIEW_LIVE: "End the live conversation to preview.",
  PREVIEW_UNAVAILABLE: "This preview service is unavailable.",
  PREVIEW_STOPPED: "Preview stopped before audio was ready.",
};

/** One short, output-only reading. Release audio and the pending HTTP request together. */
export function useVoicePreview(
  root: BrainUiRoot,
  surface: string,
  service: string | null,
  enabled: boolean,
) {
  const current = useRef<AbortController | null>(null);
  const [reading, setReading] = useState<{ key: string; state: VoicePreviewState } | null>(null);
  const [retry, setRetry] = useState(0);
  const cancel = useCallback(() => {
    current.current?.abort();
    current.current = null;
  }, []);
  const [scope, setScope] = useState({ root, surface, service, enabled });
  if (
    scope.root !== root ||
    scope.surface !== surface ||
    scope.service !== service ||
    scope.enabled !== enabled
  ) {
    setScope({ root, surface, service, enabled });
    setReading(null);
  }
  useLayoutEffect(() => cancel, [cancel, scope]);
  useEffect(() => {
    if (!retry) return;
    const timer = setTimeout(() => setRetry(retry - 1), 1000);
    return () => clearTimeout(timer);
  }, [retry]);
  const stop = () => {
    cancel();
    setReading((prev) => prev && { ...prev, state: { kind: "stopped" } });
  };
  const play = async (key: string, request: VoicePreviewRequest) => {
    if (!enabled || retry || request.providerId !== service) return;
    cancel();
    const controller = new AbortController();
    current.current = controller;
    const signal = controller.signal;
    const update = (state: VoicePreviewState) => {
      if (!signal.aborted) setReading({ key, state });
    };
    update({ kind: "loading" });
    try {
      const ctx = new AudioContext();
      signal.addEventListener("abort", () => void ctx.close().catch(() => {}), { once: true });
      await ctx.resume();
      if (signal.aborted) return;
      const response = await root.api.previewVoice(request, signal);
      if (signal.aborted) return;
      const binary = atob(response.audio);
      if (!binary.length || binary.length % 2 || binary.length > 30 * 24000 * 2) throw new Error();
      const buffer = ctx.createBuffer(1, binary.length / 2, 24000);
      const samples = buffer.getChannelData(0);
      const pcm = new DataView(Uint8Array.from(binary, (char) => char.charCodeAt(0)).buffer);
      for (let i = 0; i < samples.length; i++) samples[i] = pcm.getInt16(i * 2, true) / 32768;
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      const start = ctx.currentTime;
      const timer = setInterval(
        () => update({ kind: "playing", seconds: ctx.currentTime - start }),
        250,
      );
      signal.addEventListener("abort", () => clearInterval(timer), { once: true });
      source.onended = () => {
        update({ kind: response.truncated ? "truncated" : "ended" });
        controller.abort();
      };
      source.start();
      update({ kind: "playing", seconds: 0 });
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiRequestError && error.status === 429) {
        const body = error.body;
        const seconds =
          body && typeof body === "object" && "retrySeconds" in body ? body.retrySeconds : null;
        setRetry(typeof seconds === "number" && seconds > 0 ? seconds : 60);
        setReading(null);
      } else {
        update({
          kind: "error",
          text:
            (error instanceof ApiRequestError &&
              (error.status === 403 ? "Only the owner can preview." : reasons[error.message])) ||
            "Couldn't play this preview. Check the selected service and try again.",
        });
      }
      controller.abort();
    }
  };
  return {
    play,
    stop,
    state: (key: string): VoicePreviewState | undefined =>
      retry
        ? { kind: "rate-limited", retrySeconds: retry }
        : reading?.key === key
          ? reading.state
          : undefined,
  };
}
