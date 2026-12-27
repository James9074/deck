// Wire protocol between the server and ptyd, the process that owns the shells, plus the few rules both sides must agree on.
//
// A frame is [u8 type][u32 length, big endian][payload]. The first frame in each direction is a hello.
//
// Two connection kinds share the socket. A control connection watches the list and creates, kills and shuts down. An attachment is
// a connection of its own per viewer, so the kernel does the flow control: a viewer that stops reading fills only its own socket.
//
// Stable forever, whatever the version: the frame layout, hello, watch, shells, kill, shutdown, ok and err, and the ShellRecord
// fields below. They let a newer server show, close and replace an older ptyd. Everything else may change with PTYD_PROTOCOL.

import { lstatSync, mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

/** Bump on an incompatible change to anything that is not in the stable set above. */
export const PTYD_PROTOCOL = 2;
/** The oldest protocol this build still speaks. */
export const PTYD_MIN = 1;
export const PTYD_MAGIC = 'deck-ptyd';

/** Exit codes of the ptyd process. */
export const PTYD_EXIT = { ok: 0, failed: 1, alreadyRunning: 3 } as const;

export const MAX_FRAME = 1 << 20;
export const CHUNK = 64 * 1024;
export const HEADER = 5;

export const COLS = { min: 20, max: 400 } as const;
export const ROWS = { min: 5, max: 200 } as const;
export const SCROLLBACK = 5000;
/** Most bytes of a snapshot, however colorful. A browser starts over when it is 4 MB behind (BEHIND in client/src/terminal/link.ts). */
export const SNAPSHOT_BYTES = 1 << 20;

export const FRAME = { ctrl: 1, data: 2, snap: 3 } as const;
export type FrameType = (typeof FRAME)[keyof typeof FRAME];
export interface Frame { type: FrameType; payload: Buffer }

export class ProtocolError extends Error {
  constructor(message: string) { super(message); this.name = 'ProtocolError'; }
}

/* --------------------------------------------------------------- messages */

export interface ShellRecord {
  id: string; pid: number; cwd: string; title: string; startedAt: number;
  alive: boolean; exitCode?: number; cols: number; rows: number;
}

export type ErrCode = 'not-found' | 'bad-cwd' | 'bad-request' | 'limit' | 'spawn-failed' | 'busy' | 'version';

export interface Hello { t: 'hello'; magic: string; v: number; min: number }
export interface HelloReply extends Hello { ok: boolean; pid: number; startedAt: number; shells: ShellRecord[] }

export type ToPtyd =
  | Hello
  | { t: 'watch' }
  | { t: 'create'; rid: number; cwd?: string; cols: number; rows: number; command?: string[]; shell?: string }
  | { t: 'kill'; rid: number; id: string }
  | { t: 'shutdown'; rid: number }
  | { t: 'attach'; rid: number; id: string; cols: number; rows: number } // turns the connection into an attachment
  | { t: 'resize'; cols: number; rows: number }
  | { t: 'snapshot'; rid: number };

export type FromPtyd =
  | HelloReply
  | { t: 'ok'; rid: number; shell?: ShellRecord }
  | { t: 'err'; rid: number; code: ErrCode; message: string }
  | { t: 'shells'; shells: ShellRecord[] }
  | { t: 'snap-end'; rid: number } // the snap frames before it are the snapshot asked for with this rid
  | { t: 'size'; cols: number; rows: number }
  | { t: 'exit'; code: number | null };

/** Either side may be the newer one, so each says the oldest version it can still talk to. */
export const compatible = (a: Pick<Hello, 'v' | 'min'>, b: Pick<Hello, 'v' | 'min'>): boolean => a.v >= b.min && b.v >= a.min;

/* ----------------------------------------------------------------- frames */

const isFrameType = (n: number): n is FrameType => n === FRAME.ctrl || n === FRAME.data || n === FRAME.snap;

export function encodeFrame(type: FrameType, payload: Uint8Array): Buffer {
  if (payload.byteLength > MAX_FRAME) throw new ProtocolError(`frame of ${payload.byteLength} bytes is too large`);
  const out = Buffer.allocUnsafe(HEADER + payload.byteLength);
  out[0] = type;
  out.writeUInt32BE(payload.byteLength, 1);
  out.set(payload, HEADER);
  return out;
}

export const encodeCtrl = (msg: ToPtyd | FromPtyd): Buffer => encodeFrame(FRAME.ctrl, Buffer.from(JSON.stringify(msg), 'utf8'));

/** Bytes of any length as one buffer of frames, none larger than CHUNK. Empty input gives an empty buffer. */
export function encodeBytes(type: FrameType, bytes: Uint8Array): Buffer {
  if (bytes.byteLength <= CHUNK) return bytes.byteLength ? encodeFrame(type, bytes) : Buffer.alloc(0);
  const parts: Buffer[] = [];
  for (let at = 0; at < bytes.byteLength; at += CHUNK) parts.push(encodeFrame(type, bytes.subarray(at, at + CHUNK)));
  return Buffer.concat(parts);
}

/** Incremental decoder. Throws ProtocolError on garbage, after which the connection must be dropped. */
export class FrameDecoder {
  private parts: Buffer[] = [];
  private size = 0;
  private broken = false;

  /** Bytes held for an incomplete frame. */
  get pending(): number { return this.size; }

  push(chunk: Buffer): Frame[] {
    if (this.broken) throw new ProtocolError('decoder is broken');
    if (chunk.length) { this.parts.push(chunk); this.size += chunk.length; }
    const out: Frame[] = [];
    while (this.size >= HEADER) {
      const head = this.peek(HEADER);
      const type = head[0]!, len = head.readUInt32BE(1);
      if (!isFrameType(type) || len > MAX_FRAME) {
        this.broken = true;
        this.parts = [];
        this.size = 0;
        throw new ProtocolError(isFrameType(type) ? `frame of ${len} bytes is too large` : `unknown frame type ${type}`);
      }
      if (this.size < HEADER + len) break;
      out.push({ type, payload: this.take(HEADER + len).subarray(HEADER) });
    }
    return out;
  }

  /** The first n buffered bytes, contiguous. Only called with n <= size. */
  private peek(n: number): Buffer {
    const first = this.parts[0]!;
    if (first.length >= n) return first;
    // Join just enough parts. Joining everything each time would be quadratic for a large frame that arrives in small pieces.
    let k = 0, have = 0;
    while (have < n) have += this.parts[k++]!.length;
    const joined = Buffer.concat(this.parts.slice(0, k), have);
    this.parts.splice(0, k, joined);
    return joined;
  }

  private take(n: number): Buffer {
    const first = this.peek(n);
    if (first.length === n) this.parts.shift(); else this.parts[0] = first.subarray(n);
    this.size -= n;
    return first.length === n ? first : first.subarray(0, n);
  }
}

/** A control payload as an object with a string `t`. Anything else is garbage. */
export function parseCtrl(payload: Buffer): { t: string; [k: string]: unknown } {
  let v: unknown;
  try { v = JSON.parse(payload.toString('utf8')); } catch { throw new ProtocolError('control frame is not JSON'); }
  if (typeof v !== 'object' || v === null || Array.isArray(v) || typeof (v as { t?: unknown }).t !== 'string') {
    throw new ProtocolError('control frame has no type');
  }
  return v as { t: string; [k: string]: unknown };
}

/** The other side's hello, or null when it is not one. */
export function readHello(msg: { t: string; [k: string]: unknown }): Hello | null {
  return msg.t === 'hello' && msg.magic === PTYD_MAGIC && Number.isInteger(msg.v) && Number.isInteger(msg.min) ? (msg as unknown as Hello) : null;
}

/* ------------------------------------------------------------ shared rules */

const clamp = (n: unknown, r: { min: number; max: number }, fallback: number): number =>
  typeof n === 'number' && Number.isFinite(n) ? Math.min(r.max, Math.max(r.min, Math.floor(n))) : fallback;

export const clampCols = (n: unknown, fallback = 120): number => clamp(n, COLS, fallback);
export const clampRows = (n: unknown, fallback = 40): number => clamp(n, ROWS, fallback);

export interface PtydPaths { dir: string; socket: string; log: string }

export function ptydPaths(dataDir: string): PtydPaths {
  const dir = join(dataDir, 'ptyd');
  const socket = join(dir, 'ptyd.sock');
  // sun_path is 104 bytes on macOS and 108 on Linux, with a terminating zero. A longer path is cut short without an error.
  if (Buffer.byteLength(socket) > 103) throw new Error(`The data directory path is too long for a Unix socket: ${socket}`);
  return { dir, socket, log: join(dir, 'ptyd.log') };
}

/** The socket directory must be ours alone: whoever can write to it can pose as ptyd and read what is typed into shells. */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`${dir} is not a directory`);
  if (process.getuid && st.uid !== process.getuid()) throw new Error(`${dir} belongs to another user`);
  if ((st.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
}

/** False when someone else could have put a socket of their own there. A directory that does not exist is fine. */
export function isPrivateDir(dir: string): boolean {
  try {
    const st = lstatSync(dir);
    return st.isDirectory() && (!process.getuid || st.uid === process.getuid()) && (st.mode & 0o022) === 0;
  } catch { return true; }
}

// The server may have been started from a Claude session, an npm script, another terminal or a service manager. None of that is the
// person's own environment, and some of it misleads programs: TERM_PROGRAM=Apple_Terminal makes zsh restore a foreign session.
const FOREIGN = [
  /^DECK_/, /^CLAUDE/, /^ANTHROPIC/, /^AI_AGENT$/,
  /^npm_/, /^INIT_CWD$/, /^NODE_ENV$/, /^NODE_CHANNEL_/, /^TSX_/, /^VITE/, /^VITEST/, /^ESBUILD_/,
  /^TERM_PROGRAM/, /^TERM_SESSION_ID$/, /^TERMCAP$/, /^ITERM_/, /^LC_TERMINAL/, /^SHELL_SESSION_/, /^TMUX/, /^STY$/, /^WINDOW$/, /^WINDOWID$/,
  /^VSCODE_/, /^KITTY_/, /^GHOSTTY_/, /^WEZTERM_/, /^ALACRITTY_/, /^COLUMNS$/, /^LINES$/, /^COLORFGBG$/, /^SHLVL$/, /^OLDPWD$/, /^PWD$/, /^_$/,
  /^LISTEN_(PID|FDS|FDNAMES)$/, /^NOTIFY_SOCKET$/, /^WATCHDOG_/, /^INVOCATION_ID$/, /^JOURNAL_STREAM$/, /^SYSTEMD_EXEC_PID$/,
];

/** The person's environment without Claude's variables, the server's own (its token among them) and the launching terminal's. */
export function cleanEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !FOREIGN.some(re => re.test(k))) out[k] = v;
  // npm puts the bin directories of every parent folder in front of PATH.
  if (env.npm_execpath !== undefined && out.PATH) {
    out.PATH = out.PATH.split(':').filter(p => !/\/node_modules\/\.bin$|\/node-gyp-bin$/.test(p)).join(':');
  }
  return out;
}
