import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from 'react';
import type { GwEvent, Status, Traffic } from './api';

type Listener<T> = (v: T) => void;

interface LiveCtx {
  status: Status;
  connected: boolean;
  onTraffic(f: Listener<Traffic>): () => void;
  onEvent(f: Listener<GwEvent>): () => void;
}

const Ctx = createContext<LiveCtx | null>(null);

export function LiveProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>({ connections: [], sessions: [] });
  const [connected, setConnected] = useState(false);
  const traffic = useRef(new Set<Listener<Traffic>>());
  const events = useRef(new Set<Listener<GwEvent>>());

  useEffect(() => {
    let es: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout>;
    const open = () => {
      es = new EventSource('/api/live');
      es.onopen = () => setConnected(true);
      es.onerror = () => {
        setConnected(false);
        es?.close();
        retry = setTimeout(open, 3000);
      };
      es.addEventListener('status', (e) => setStatus(JSON.parse((e as MessageEvent).data)));
      es.addEventListener('traffic', (e) => {
        const t = JSON.parse((e as MessageEvent).data) as Traffic;
        traffic.current.forEach((f) => f(t));
      });
      es.addEventListener('event', (e) => {
        const ev = JSON.parse((e as MessageEvent).data) as GwEvent;
        events.current.forEach((f) => f(ev));
      });
    };
    open();
    return () => {
      clearTimeout(retry);
      es?.close();
    };
  }, []);

  const value: LiveCtx = {
    status,
    connected,
    onTraffic: (f) => {
      traffic.current.add(f);
      return () => traffic.current.delete(f);
    },
    onEvent: (f) => {
      events.current.add(f);
      return () => events.current.delete(f);
    },
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useLive(): LiveCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error('LiveProvider missing');
  return c;
}
