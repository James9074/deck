"""Speech to text for the deck. Audio comes in over a WebSocket, words go out; nothing is kept. docs/voice.md says why it is like this.

One engine is quick and shows words while one speaks, another may write the final text: it is given the names that the session is about. Which one
that is, the deck asks for. The speech is cut at pauses and each part is written as soon as it is over, so the end of a long dictation is not waited
for. Engines are loaded when they are asked for and let go of when nobody has spoken for a while.

  -> {"t":"start","final":"whisper-small","names":["Gitea"],"live":true}   then binary: 16 kHz mono, 16 bit little endian
  -> {"t":"stop"} | {"t":"cancel"}
  <- {"t":"ready","final":..,"engines":[..]} {"t":"words","done":"..","now":".."} {"t":"final","text":"..","engine":"..","ms":1234,"secs":12.3} {"t":"error","message":".."}
"""
from __future__ import annotations

import asyncio, ctypes, gc, hashlib, hmac, json, logging, os, time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from http import HTTPStatus

import numpy as np
from websockets.asyncio.server import ServerConnection, serve
from websockets.datastructures import Headers
from websockets.exceptions import ConnectionClosed
from websockets.http11 import Response

RATE = 16_000
DIR = os.environ.get("EARS_DIR", "/opt/ears")
IDLE_S = float(os.environ.get("EARS_IDLE_S", "1800"))
MAX_S = 600.0           # of one dictation
MAX_OPEN = 3            # at a time
TICK_S = 0.45           # between two looks at what was said
PART_S, PART_MAX_S = 8.0, 18.0   # a part is over at the first pause after the one, and at the quietest moment before the other
PAUSE_S = 0.55
log = logging.getLogger("ears")


# ---------------------------------------------------------------- engines

class Engine:
    """One way to write down speech. `text` runs in a thread of its own, one call at a time."""
    id = label = ""
    names = False        # takes names into account

    def load(self) -> None: ...
    def text(self, audio: np.ndarray, names: list[str]) -> str: ...


class Parakeet(Engine):
    id, label = "parakeet", "Parakeet"

    def __init__(self, threads: int) -> None: self.threads, self.r = threads, None

    def load(self) -> None:
        import sherpa_onnx
        d = f"{DIR}/m/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8"
        self.r = sherpa_onnx.OfflineRecognizer.from_transducer(
            encoder=f"{d}/encoder.int8.onnx", decoder=f"{d}/decoder.int8.onnx", joiner=f"{d}/joiner.int8.onnx", tokens=f"{d}/tokens.txt",
            num_threads=self.threads, model_type="nemo_transducer")

    def text(self, audio: np.ndarray, names: list[str]) -> str:
        s = self.r.create_stream()
        s.accept_waveform(RATE, audio)
        self.r.decode_stream(s)
        return s.result.text.strip()


class Whisper(Engine):
    names = True

    def __init__(self, id: str, label: str, model: str, threads: int) -> None: self.id, self.label, self.model, self.threads, self.m = id, label, model, threads, None

    def load(self) -> None:
        from faster_whisper import WhisperModel
        self.m = WhisperModel(f"{DIR}/m/{self.model}", device="cpu", compute_type="int8", cpu_threads=self.threads)

    def text(self, audio: np.ndarray, names: list[str]) -> str:
        parts, _ = self.m.transcribe(audio, language="en", beam_size=1, without_timestamps=True, condition_on_previous_text=False, initial_prompt=prompt(names) or None)
        return " ".join(p.text.strip() for p in parts).strip()


def prompt(names: list[str]) -> str:
    """As words that were said before, which is what Whisper goes by. It looks at the last 220 tokens or so."""
    out, size = [], 0
    for n in names:
        if size + len(n) > 560: break
        out.append(n); size += len(n) + 2
    return f"{', '.join(out)}." if out else ""


MAKE = {
    "parakeet": lambda: Parakeet(2),
    "whisper-small": lambda: Whisper("whisper-small", "Whisper small", "faster-whisper-small.en", 4),
}
LIVE = "parakeet"


class Engines:
    def __init__(self, make: dict = MAKE) -> None:
        self.make = make
        self.up: dict[str, Engine] = {}
        self.pools = {k: ThreadPoolExecutor(1, thread_name_prefix=k) for k in make}
        self.using, self.last = 0, time.monotonic()

    async def run(self, id: str, audio: np.ndarray, names: list[str]) -> str:
        def go() -> str:
            e = self.up.get(id)
            if e is None:
                t = time.monotonic(); e = self.make[id](); e.load(); self.up[id] = e
                log.info("%s loaded in %.1f s", id, time.monotonic() - t)
            return e.text(audio, names) if len(audio) else ""
        return await asyncio.get_running_loop().run_in_executor(self.pools[id], go)

    async def rest(self) -> None:
        while True:
            await asyncio.sleep(20)
            if self.up and not self.using and time.monotonic() - self.last > IDLE_S:
                self.up.clear(); gc.collect()
                try: ctypes.CDLL("libc.so.6").malloc_trim(0)
                except OSError: pass
                log.info("nothing was said for a while: the engines are let go of")


# ------------------------------------------------------------------ speech

FRAME = RATE // 50  # 20 ms


def loud(audio: np.ndarray) -> np.ndarray:
    n = len(audio) // FRAME
    return np.sqrt(np.mean(np.square(audio[:n * FRAME].reshape(n, FRAME)), axis=1)) if n else np.zeros(0, np.float32)


def floor_of(rms: np.ndarray) -> float:
    """Louder than this is speech, for the room and the microphone as they are."""
    return float(min(0.03, max(0.0035, np.percentile(rms, 15) * 2.6))) if len(rms) else 0.0035


def has_speech(audio: np.ndarray) -> bool:
    rms = loud(audio)
    return bool(np.count_nonzero(rms > floor_of(rms)) >= 8)  # 160 ms in all


def cut(audio: np.ndarray) -> int | None:
    """Where the part that is over ends, in samples; None: it goes on."""
    secs = len(audio) / RATE
    if secs < PART_S: return None
    rms = loud(audio); still = rms <= floor_of(rms); need = int(PAUSE_S * 50); run = 0; found = None
    for i, s in enumerate(still):
        run = run + 1 if s else 0
        if run >= need and i / 50 >= PART_S * 0.6: found = i - run // 2
    if found is not None: return found * FRAME
    if secs < PART_MAX_S: return None
    a = int((PART_MAX_S - 6) * 50); w = 10
    q = np.convolve(rms[a:], np.ones(w) / w, "valid")
    return (a + int(np.argmin(q)) + w // 2) * FRAME


def sane(final: str, live: str) -> bool:
    """Whisper says its prompt, or the same thing over and over, where there is next to nothing to hear. The quick engine does not."""
    a, b = len(final.split()), len(live.split())
    return b > 0 and a > 0 and a <= b * 1.8 + 6 and a >= b * 0.45 - 3


@dataclass
class Part:
    live: asyncio.Task[str]
    final: asyncio.Task[str] | None
    text: str | None = None


@dataclass
class Take:
    engines: Engines
    names: list[str]
    final: str
    live: bool = True
    chunks: list[np.ndarray] = field(default_factory=list)
    n: int = 0
    parts: list[Part] = field(default_factory=list)
    heard: tuple[int, str] = (0, "")  # of what is open now: how much the quick engine has heard, and what that was

    def push(self, b: bytes) -> None:
        a = np.frombuffer(b[:len(b) // 2 * 2], dtype="<i2").astype(np.float32) / 32768
        self.chunks.append(a); self.n += len(a)

    def open(self) -> np.ndarray:
        if len(self.chunks) > 1: self.chunks = [np.concatenate(self.chunks)]
        return self.chunks[0] if self.chunks else np.zeros(0, np.float32)

    def over(self, audio: np.ndarray) -> None:
        speech, (n, words) = has_speech(audio), self.heard
        async def is_(t: str) -> str: return t
        run = lambda id: asyncio.create_task(self.engines.run(id, audio, self.names) if speech else is_(""))
        # beside the other one it would only slow it down, when it has heard nearly all of this already
        quick = asyncio.create_task(is_(words)) if speech and words and self.final != LIVE and 0 <= len(audio) - n < 0.8 * RATE else run(LIVE)
        self.parts.append(Part(quick, run(self.final) if self.final != LIVE else None)); self.heard = (0, "")

    async def said(self) -> str:
        return " ".join(t for t in [await asyncio.shield(p.live) for p in self.parts] if t)  # whoever waits here may be told to stop; the part is needed all the same

    async def write(self) -> tuple[str, str]:
        out, engine = [], self.final
        for p in self.parts:
            quick = await p.live
            if p.final is None: out.append(quick); continue
            try: best = await p.final
            except Exception: log.exception("%s failed", self.final); best, engine = "", LIVE
            out.append(best if sane(best, quick) else quick)
        return " ".join(t for t in out if t).strip(), engine

    def drop(self) -> None:
        for p in self.parts:
            for t in (p.live, p.final):
                if t: t.cancel()


# ------------------------------------------------------------------ server

def names_of(v: object) -> list[str]:
    out: list[str] = []
    for x in v if isinstance(v, list) else []:
        if isinstance(x, str) and (n := " ".join(x.split())[:60]) and n not in out: out.append(n)
    return out[:80]


async def talk(ws: ServerConnection, engines: Engines) -> None:
    send = lambda o: ws.send(json.dumps(o))
    if engines.using >= MAX_OPEN:
        await send({"t": "error", "message": "Others are speaking already"}); return
    engines.using += 1
    take: Take | None = None; looker: asyncio.Task | None = None; stopped = asyncio.Event()

    async def look(t: Take) -> None:
        seen = -1
        while not stopped.is_set():
            await asyncio.sleep(TICK_S)
            audio = t.open()
            if (c := cut(audio)) is not None:
                t.over(audio[:c]); t.chunks = [audio[c:]]; audio = audio[c:]
            if t.n == seen or stopped.is_set(): continue
            seen = t.n
            now = await engines.run(LIVE, audio[-int(PART_MAX_S * RATE):], []) if has_speech(audio) else ""
            if not stopped.is_set(): t.heard = (len(audio), now)
            done = await t.said()
            if not stopped.is_set(): await send({"t": "words", "done": done, "now": now})

    try:
        async for m in ws:
            if isinstance(m, bytes):
                if take is None: continue
                take.push(m)
                if take.n > MAX_S * RATE: m = '{"t":"stop"}'
                else: continue
            try: o = json.loads(m)
            except ValueError: continue
            t = o.get("t") if isinstance(o, dict) else None
            if t == "start" and take is None:
                final = o.get("final") if o.get("final") in engines.make else "whisper-small"
                take = Take(engines, names_of(o.get("names")), final, o.get("live") is not False)
                for id in {LIVE, final}: asyncio.create_task(engines.run(id, np.zeros(0, np.float32), []))  # loads while one begins to speak
                await send({"t": "ready", "final": final, "engines": [{"id": k, "label": e.label, "names": e.names} for k, e in ((k, f()) for k, f in engines.make.items())]})
                if take.live: looker = asyncio.create_task(look(take))
            elif t == "stop" and take is not None:
                began = time.monotonic(); stopped.set()
                if looker: looker.cancel()
                rest = take.open()
                while (c := cut(rest)) is not None and c < len(rest): take.over(rest[:c]); rest = rest[c:]
                if len(rest): take.over(rest)
                text, engine = await take.write()
                await send({"t": "final", "text": text, "engine": engine, "ms": round((time.monotonic() - began) * 1000), "secs": round(take.n / RATE, 1)})
                log.info("%.1f s of speech, %d parts, %s, %.2f s after the end", take.n / RATE, len(take.parts), engine, time.monotonic() - began)  # never what was said
                return
            elif t == "cancel": return
    except ConnectionClosed: pass
    except Exception:
        log.exception("a dictation failed")
        try: await send({"t": "error", "message": "The speech could not be written down"})
        except ConnectionClosed: pass
    finally:
        stopped.set()
        if looker: looker.cancel()
        if take: take.drop()
        engines.using -= 1; engines.last = time.monotonic()


def allowed(headers: Headers, want: str) -> bool:
    got = headers.get("Authorization", "")
    return got.startswith("Bearer ") and hmac.compare_digest(hashlib.sha256(got[7:].encode()).hexdigest(), want)


async def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s"); logging.getLogger("websockets").setLevel(logging.WARNING); logging.getLogger("faster_whisper").setLevel(logging.WARNING)
    want = open(os.environ.get("EARS_TOKEN_HASH", "/etc/ears/token.sha256")).read().strip()  # the hash of it; the token itself is not on this machine
    if len(want) != 64: raise SystemExit("the hash of the token is not there")
    engines = Engines()

    def gate(ws: ServerConnection, req) -> Response | None:
        if req.path == "/health": return ws.respond(HTTPStatus.OK, json.dumps({"ok": True, "loaded": sorted(engines.up), "using": engines.using}) + "\n")
        if not allowed(req.headers, want): return ws.respond(HTTPStatus.UNAUTHORIZED, "no\n")
        return None if req.path == "/ws" else ws.respond(HTTPStatus.NOT_FOUND, "no\n")

    async with serve(lambda ws: talk(ws, engines), os.environ.get("EARS_BIND", "127.0.0.1"), int(os.environ.get("EARS_PORT", "8787")), process_request=gate, max_size=1 << 20, compression=None, ping_interval=20, ping_timeout=20):
        log.info("listening")
        await engines.rest()


if __name__ == "__main__":
    asyncio.run(main())
