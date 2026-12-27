// Dictation: a browser's socket passed on to the speech service, with the token that only this server has (docs/voice.md). Nothing of it is kept here.

import { WebSocket, type RawData } from 'ws';
import type { VoiceConfig } from './config.ts';
import type { Log } from './services.ts';

export interface Voice { attach(ws: WebSocket): void }

const WAITING = 4 << 20 /* bytes, before the service has answered or while it does not take them */, OPEN_MS = 6000;
const sizeOf = (d: RawData): number => (Array.isArray(d) ? d.reduce((n, b) => n + b.length, 0) : d instanceof ArrayBuffer ? d.byteLength : d.length);

export function createVoice(c: VoiceConfig, log: Log, connect: (url: string, headers: Record<string, string>) => WebSocket = (url, headers) => new WebSocket(url, { headers, handshakeTimeout: OPEN_MS, perMessageDeflate: false, maxPayload: 1 << 20 })): Voice {
  return {
    attach(ws) {
      const up = connect(`${c.url}/ws`, { authorization: `Bearer ${c.token}` }), held: { d: RawData; bin: boolean }[] = [];
      let waiting = 0, over = false;
      const end = (message?: string): void => {
        if (over) return;
        over = true;
        if (message && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'error', message }));
        ws.close(1000);
        if (up.readyState === WebSocket.CONNECTING) up.terminate(); else up.close();
      };
      ws.on('message', (d, bin) => {
        if (over) return;
        if (up.readyState === WebSocket.OPEN) { if (up.bufferedAmount > WAITING) end('The speech service is too slow right now'); else up.send(d, { binary: bin }); return; }
        waiting += sizeOf(d);
        if (waiting > WAITING) end('The speech service can’t be reached'); else held.push({ d, bin });
      });
      ws.once('close', () => end());
      up.on('open', () => { for (const h of held.splice(0)) up.send(h.d, { binary: h.bin }); });
      up.on('message', (d, bin) => { if (!over && ws.readyState === WebSocket.OPEN) ws.send(d, { binary: bin }); });
      up.once('close', () => end());
      up.once('error', e => { log.warn(`the speech service: ${e.message}`); end(/\b401\b/.test(e.message) ? 'The speech service does not know this server' : 'The speech service can’t be reached'); });
      up.on('error', () => { /* said once */ });
    },
  };
}
