import { useCallback, useEffect, useRef, useState } from 'react';
import { bridge } from '../bridge';

/** Current time, re-rendered every `ms`. */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

/** copy(text) puts text on the clipboard; `copied` holds the last copied key for ~1.4 s. */
export function useCopy() {
  const [copied, setCopied] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const copy = useCallback(async (text: string, key = text) => {
    await bridge.copy(text);
    setCopied(key);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(null), 1400);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  return { copied, copy };
}
