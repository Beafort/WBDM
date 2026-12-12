import { encodeEvent, encodeHeader } from './codec/encoder.js';
import type { Sink } from './sink.js';
import type { AudioEvent } from './types/events/audio.js';
import type { WbEvent } from './types/events/base.js';

enum RecorderState {
  Idle,
  Recording,
  Stopped,
}

const SEGMENT_MS = 20_000; // each segment is a standalone, decodable blob
const CHUNK_MS = 1_000; // flush interval inside a segment (crash safety)

export class Recorder {
  private baseTime = 0;
  private state = RecorderState.Idle;
  private queue: Promise<void> = Promise.resolve();

  private talking = false;
  private rec?: MediaRecorder;
  private starting?: Promise<void>;
  private segmentDone?: Promise<void>;
  private rotateTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private sink: Sink,
    private stream: MediaStream,
  ) {}

  private enqueue(make: () => Promise<Uint8Array<ArrayBuffer>> | Uint8Array<ArrayBuffer>) {
    const p = this.queue.then(async () => this.sink.write(await make()));
    this.queue = p.catch(() => {});
    return p;
  }

  async start() {
    if (this.state !== RecorderState.Idle) throw Error('Already started!');
    this.baseTime = Date.now();
    await this.enqueue(() => encodeHeader(this.baseTime));
    this.state = RecorderState.Recording;
  }

  writeEvent(e: WbEvent) {
    if (this.state !== RecorderState.Recording) throw Error('Not Recording!');
    return this.enqueue(() => encodeEvent(e, this.baseTime));
  }

  // ---------- audio ----------
  startTalking() {
    if (this.state !== RecorderState.Recording || this.talking) return;
    this.talking = true;
    this.beginSegment();
  }

  async stopTalking() {
    this.talking = false;
    await this.endSegment();
  }

  private beginSegment() {
    const mimeType = ['audio/webm;codecs=opus', 'audio/mp4'].find((m) =>
      MediaRecorder.isTypeSupported(m),
    );

    const rec = new MediaRecorder(this.stream, { mimeType, audioBitsPerSecond: 12000 });
    this.rec = rec;

    let emittedStart = false;
    let chunkStart = 0;

    rec.ondataavailable = (e) => {
      if (!e.data.size) return;

      const t = chunkStart;
      chunkStart = Date.now();
      const ev: AudioEvent = emittedStart
        ? { type: 'audio', action: 'chunk', t, blob: e.data }
        : { type: 'audio', action: 'start', t, mime: rec.mimeType, blob: e.data };
      emittedStart = true;
      console.log(ev);
      this.enqueue(() => encodeEvent(ev, this.baseTime));
    };

    this.segmentDone = new Promise<void>((resolve) => {
      rec.onstop = () => {
        // the final dataavailable fires before stop, so every chunk is queued already
        if (emittedStart) {
          const ev: AudioEvent = { type: 'audio', action: 'end', t: Date.now() };

          this.enqueue(() => encodeEvent(ev, this.baseTime));
        }
        if (this.rec === rec) this.rec = undefined;

        resolve();
      };
    });

    this.starting = new Promise<void>((resolve) => {
      rec.onstart = () => {
        chunkStart = Date.now();
        resolve();
      };
      rec.start(CHUNK_MS);
    });

    this.rotateTimer = setTimeout(() => void this.rotate(), SEGMENT_MS);
  }

  private async endSegment() {
    clearTimeout(this.rotateTimer);
    const rec = this.rec;
    if (!rec) return;
    await this.starting;
    if (rec.state !== 'inactive') rec.stop();
    await this.segmentDone;
  }

  private async rotate() {
    if (!this.talking || this.state !== RecorderState.Recording) return;
    await this.endSegment();
    if (this.talking && this.state === RecorderState.Recording) this.beginSegment();
  }

  async stop() {
    if (this.state !== RecorderState.Recording) return;
    await this.stopTalking();
    this.state = RecorderState.Stopped;
    await this.queue;
    await this.sink.close();
  }
}
