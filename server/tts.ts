import { spawn, type ChildProcessByStdio } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { WebSocket, type RawData } from "ws";
import { speechModelDirectory, speechModelReady } from "./tts-install.ts";

// Frame tags select native Phonon conditions. T is the default for unversioned clients.
const speedTags = new Map<number, string>([[100, "0"], [110, "1"], [115, "2"], [120, "3"], [125, "T"]]);
type Worker = ChildProcessByStdio<Writable, Readable, null>;
type Session = { socket: WebSocket; ready: boolean; busy: boolean; audioBytes: number; pending?: Buffer; speedTag?: string; timeout?: NodeJS.Timeout };
const maxText = 16_384;
const maxFrame = 64 * 1024;
const maxAudio = 24_000 * 2 * 60 * 15;

/** Private framed worker: R=ready, T=text, A=PCM s16le mono at 24 kHz, F=finished. */
export function tts(directory: string, data: string, idleMs = 60_000, modelReady = speechModelReady, defaultSpeed: () => number = () => 125) {
  const executable = join(directory, "meter-tts");
  const paths = [data, directory];
  function accessible(path: string, mode: number) {
    try { accessSync(path, mode); return true; } catch { return false; }
  }
  function modelDir() {
    return paths.map(path => join(path, speechModelDirectory)).find(path => modelReady(path));
  }
  let child: Worker | undefined;
  let ready = false;
  let current: Session | undefined;
  let idle: NodeJS.Timeout | undefined;
  function stopWorker() {
    clearTimeout(idle);
    const old = child;
    child = undefined;
    ready = false;
    if (old) { old.stdin.destroy(); old.kill("SIGKILL"); }
  }
  function release(session: Session, stop: boolean) {
    if (session !== current) return;
    clearTimeout(session.timeout);
    current = undefined;
    if (stop) stopWorker();
    else idle = setTimeout(stopWorker, idleMs).unref();
  }
  function fail(session: Session, message: string) {
    if (current !== session) return;
    release(session, true);
    if (session.socket.readyState === WebSocket.OPEN) {
      session.socket.send(JSON.stringify({ type: "error", message }));
      session.socket.close(1011);
    }
  }
  function armIdle(session: Session) {
    clearTimeout(idle);
    idle = setTimeout(() => { if (current === session && !session.busy) stopWorker(); }, idleMs).unref();
  }
  function sendText(payload: Buffer, session: Session) {
    const header = Buffer.alloc(5); header[0] = (session.speedTag ?? "T").charCodeAt(0); header.writeUInt32BE(payload.length, 1);
    child?.stdin.write(Buffer.concat([header, payload]));
  }
  function armProgress(s: Session) {
    clearTimeout(s.timeout);
    s.timeout = setTimeout(() => fail(s, "Speech generation timed out"), 120_000).unref();
  }
  function start(directory: string, session: Session) {
    const worker = spawn(executable, [directory], {
      stdio: ["pipe", "pipe", "inherit"], env: { PATH: "/usr/bin:/bin", LC_ALL: "C", RAYON_NUM_THREADS: "2" },
    });
    child = worker;
    let buffer = Buffer.alloc(0);
    const died = () => { if (child === worker) { if (current) fail(current, "Speech worker stopped"); else stopWorker(); } };
    worker.on("error", died); worker.on("exit", died); worker.stdin.on("error", died);
    // Only have one WebSocket audio write in flight. Pausing stdout propagates
    // backpressure all the way to the worker instead of buffering a complete
    // (potentially many minutes long) utterance in the daemon.
    let sending = false;
    function processFrames() {
      if (child !== worker || sending) return;
      while (buffer.length >= 5) {
        const size = buffer.readUInt32BE(1);
        if (size > maxFrame) { if (current) fail(current, "Invalid speech worker frame"); else stopWorker(); return; }
        if (buffer.length < size + 5) return;
        const kind = String.fromCharCode(buffer[0]);
        const payload = buffer.subarray(5, size + 5);
        buffer = buffer.subarray(size + 5);
        const s = current;
        if (!s || s.socket.readyState !== WebSocket.OPEN) { stopWorker(); return; }
        if (kind === "R" && !ready && size === 0) {
          ready = true; clearTimeout(s.timeout);
          if (s.pending) {
            const payload = s.pending; s.pending = undefined; sendText(payload, s);
            armProgress(s);
          } else {
            s.ready = true;
            s.socket.send(JSON.stringify({ type: "ready", sampleRate: 24_000, channels: 1, format: "s16le" }));
            armIdle(s);
          }
        } else if (kind === "A" && s.busy && size > 0 && size % 2 === 0) {
          s.audioBytes += size;
          if (s.audioBytes > maxAudio) return fail(s, "Speech output exceeded its limit");
          clearTimeout(s.timeout); // Delivery is backpressured; do not charge it to generation.
          sending = true;
          worker.stdout.pause();
          s.socket.send(payload, { binary: true }, err => {
            sending = false;
            if (child !== worker || current !== s) return;
            if (err) return fail(s, "Speech delivery failed");
            armProgress(s);
            processFrames();
            if (!sending && child === worker) worker.stdout.resume();
          });
          return;
        } else if (kind === "F" && s.busy && size === 0) {
          s.busy = false; clearTimeout(s.timeout);
          s.socket.send(JSON.stringify({ type: "finished" })); armIdle(s);
        } else return fail(s, "Invalid speech worker response");
      }
    }
    worker.stdout.on("data", (chunk: Buffer) => {
      if (child !== worker) return;
      buffer = Buffer.concat([buffer, chunk]);
      processFrames();
    });
    session.timeout = setTimeout(() => fail(session, "Speech model did not start"), 30_000).unref();
  }
  function attach(socket: WebSocket) {
    const model = modelDir();
    if (!model || !accessible(executable, constants.X_OK)) {
      socket.send(JSON.stringify({ type: "error", message: "Speech files are missing" }));
      socket.close(1008); return;
    }
    if (current) {
      const previous = current;
      release(previous, true);
      if (previous.socket.readyState === WebSocket.OPEN) {
        previous.socket.send(JSON.stringify({ type: "replaced" }));
        previous.socket.close(1000, "Speech activated elsewhere");
      }
    }
    clearTimeout(idle);
    const session: Session = { socket, ready: false, busy: false, audioBytes: 0 };
    current = session;
    socket.on("error", () => socket.terminate());
    socket.on("close", () => release(session, session.busy || !session.ready));
    socket.on("message", (raw: RawData, binary: boolean) => {
      if (current !== session) return;
      if (binary || !Buffer.isBuffer(raw) || !session.ready || session.busy || raw.length > maxText) return fail(session, "Unexpected speech request");
      let text: unknown;
      try {
        const request = JSON.parse(raw.toString());
        text = request.text;
        session.speedTag = speedTags.get(request.speed === undefined ? defaultSpeed() : request.speed);
        if (session.speedTag === undefined) return fail(session, "Invalid speech speed");
      } catch { return fail(session, "Invalid speech request"); }
      if (typeof text !== "string" || !text.trim() || Buffer.byteLength(text) > maxText) return fail(session, "Invalid speech text");
      session.busy = true; session.audioBytes = 0; clearTimeout(idle);
      const payload = Buffer.from(text);
      if (!child || !ready) { session.pending = payload; start(model, session); }
      else { armProgress(session); sendText(payload, session); }
    });
    if (child && ready) {
      session.ready = true;
      socket.send(JSON.stringify({ type: "ready", sampleRate: 24_000, channels: 1, format: "s16le" }));
      armIdle(session);
    } else start(model, session);
  }
  return {
    attach,
    get status() { return !accessible(executable, constants.X_OK) ? "worker_missing" : modelDir() ? "ready" : "model_missing"; },
    close() { const s = current; if (s) { release(s, true); s.socket.terminate(); } stopWorker(); },
  };
}
