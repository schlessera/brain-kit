import { useEffect, useRef, useState } from "react";
import { Button, RecordingRow } from "@schlessera/brain-ui-kit";
import { recordingTime, type Recording, type RecordingStore } from "../../lib/recordings.js";
import { recordingClock, recordingDuration } from "./recording-labels.js";

/**
 * Offline-only recording row used by `LocalCaptureScreen` so the offline
 * capture shell stays eager without pulling server transcription/discovery
 * code from `RecordingsTray` into the initial bundle.
 */
export function LocalRecordingItem({
  row,
  store,
  onDiscard,
}: {
  row: Recording;
  store: RecordingStore;
  onDiscard: () => Promise<void>;
}) {
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef(false);
  const mounted = useRef(true);
  const keep = useRef<HTMLDivElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  const playback = useRef<{ url: string; revoke(): void } | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (confirm) keep.current?.querySelector<HTMLElement>("button, [role=button]")?.focus();
  }, [confirm]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      playback.current?.revoke();
    };
  }, []);
  const name = `recording from ${recordingClock(row)}, ${recordingDuration(row)}`;
  const run = async (fn: () => Promise<void>) => {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : "The recording is kept.");
    } finally {
      active.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const play = () =>
    void run(async () => {
      playback.current?.revoke();
      const audio = await store.playback(row.partition, row.id);
      if (!mounted.current) {
        audio.revoke();
        return;
      }
      playback.current = audio;
      setUrl(audio.url);
    });
  const working = busy || row.state === "transcribing";
  return (
    <div tabIndex={-1} data-recording-focus={row.id} aria-label={name}>
      <RecordingRow
        time={recordingClock(row)}
        length={recordingTime(row.durationMs)}
        durationLabel={recordingDuration(row)}
        state={row.state}
        savedThrough={recordingTime(row.savedThroughMs)}
        interrupted={row.interruptedAt !== undefined}
        offline
      >
        {row.state === "transcribing" && (
          <p role="status" className="mt-2 text-xs">
            Transcribing…
          </p>
        )}
        {row.transcriptionMessage && (
          <p role="status" className="mt-2 text-xs">
            {row.transcriptionMessage}
          </p>
        )}
        <div ref={actions} className="mt-2 flex flex-wrap gap-2 any-pointer-coarse:gap-y-4">
          <Button
            label="Play"
            ariaLabel={`Play ${name}`}
            tone="ghost"
            block={false}
            reach
            disabled={working || row.chunkCount === 0}
            onClick={play}
          />
          <Button
            label="Discard…"
            ariaLabel={`Discard ${name}`}
            tone="quiet"
            block={false}
            reach
            disabled={working}
            onClick={() => setConfirm(true)}
          />
        </div>
        {row.chunkCount === 0 && (
          <p className="mt-2 text-xs text-muted-foreground">
            Audio is no longer available on this device. Your transcript is kept.
          </p>
        )}
        {url && (
          <audio
            controls
            autoPlay
            src={url}
            aria-label={`Playback of ${name}`}
            className="mt-2 w-full"
          />
        )}
        {confirm && (
          <div role="group" aria-label={`Delete ${name}`} className="mt-2">
            <p className="text-xs">Delete the recording and its transcript from this device?</p>
            <div className="mt-2 flex flex-wrap gap-2 any-pointer-coarse:gap-y-4">
              <Button
                label="Delete"
                ariaLabel={`Delete ${name}`}
                tone="danger"
                block={false}
                reach
                disabled={busy}
                onClick={() => void run(onDiscard)}
              />
              <div ref={keep}>
                <Button
                  label="Keep"
                  tone="ghost"
                  block={false}
                  reach
                  disabled={busy}
                  onClick={() => {
                    setConfirm(false);
                    setTimeout(
                      () =>
                        actions.current
                          ?.querySelector<HTMLElement>('[aria-label^="Discard recording"]')
                          ?.focus(),
                      0,
                    );
                  }}
                />
              </div>
            </div>
          </div>
        )}
        {error && (
          <p role="alert" className="mt-2 text-xs text-destructive">
            {error}
          </p>
        )}
      </RecordingRow>
    </div>
  );
}
