import { useEffect, useRef, useState } from "react";
import { bridgeRequest } from "./api";
import { diagnosticCache } from "./diagnosticCache";
import type { FrameStats } from "./types";

export function framesPerSecond(previous: FrameStats | undefined, current: FrameStats) {
  if (!previous || current.timestamp_ms <= previous.timestamp_ms) return undefined;
  const elapsed = current.timestamp_ms - previous.timestamp_ms;
  const rate = (before: number, after: number) => after >= before ? Math.round((after - before) * 1000 / elapsed) : undefined;
  return { cyclic: rate(previous.cyclic_sent, current.cyclic_sent), acyclic: rate(previous.acyclic_sent, current.acyclic_sent) };
}

export function useFrameStats(enabled: boolean) {
  const [samples, setSamples] = useState<FrameStats[]>([]);
  const [error, setError] = useState<string>();
  const reading = useRef(false);
  const revision = useRef(0);
  const reset = (stats: FrameStats) => {
    revision.current++;
    setSamples([stats]);
    setError(undefined);
  };

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const poll = async () => {
      if (document.hidden || reading.current) return;
      reading.current = true;
      const requestRevision = revision.current;
      try {
        const result = await bridgeRequest<FrameStats>("frame_stats", {}, { history: false });
        if (cancelled || requestRevision !== revision.current) return;
        diagnosticCache.frames = { at: Date.now(), value: result };
        setSamples(previous => [...previous.slice(-1), result]);
        setError(undefined);
      } catch (error) {
        if (!cancelled && requestRevision === revision.current) {
          setSamples([]);
          setError(error instanceof Error ? error.message : String(error));
        }
      } finally {
        reading.current = false;
      }
    };
    void poll();
    const timer = window.setInterval(poll, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [enabled]);

  const stats = samples.at(-1);
  return { stats, rates: stats ? framesPerSecond(samples.at(-2), stats) : undefined, error, reset };
}
