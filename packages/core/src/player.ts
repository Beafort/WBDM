import { decodeWBDM } from './codec/decoder.js';
import type { WbEvent } from './types/events/base.js';

type Listener = (e: WbEvent) => void;
type TickListener = (position: number) => void;

interface Segment {
  startMs: number;
  endMs: number;
  blob: Blob;
  buffer?: AudioBuffer;
  loading?: Promise<AudioBuffer | undefined>;
}

enum PlayerState {
  Idle,
  Playing,
  Paused,
}

export class Player {
  private baseTime = 0;
  private state = PlayerState.Idle;
  private events: WbEvent[] = [];
  private segments: Segment[] = [];

  private index = 0;
  private position = 0;
  private lastFrame = 0;
  private rafId = 0;
  private listeners = new Set<Listener>();
  private tickListeners = new Set<TickListener>();
  private resetListeners = new Set<() => void>();
  private stateListeners = new Set<(playing: boolean) => void>();
  speed = 1;

  // audio
  private ctx?: AudioContext;
  private active?: { idx: number; source?: AudioBufferSourceNode };
  private audioToken = 0;

  constructor(bytes: Uint8Array<ArrayBuffer>) {
    const { baseTime, events } = decodeWBDM(bytes);
    this.baseTime = baseTime;

    let cur: { startMs: number; mime: string; parts: Blob[]; lastMs: number } | undefined;
    const close = (endMs: number) => {
      if (!cur) return;
      this.segments.push({
        startMs: cur.startMs,
        endMs,
        blob: new Blob(cur.parts, { type: cur.mime }),
      });
      cur = undefined;
    };

    for (const e of events) {
      if (e.type !== 'audio') continue;
      console.log(e);
      const ev = e;
      const t = ev.t - baseTime;
      if (ev.action === 'start') {
        close(cur ? (cur as any).lastMs + 1000 : 0); // unterminated previous segment
        cur = { startMs: t, mime: ev.mime, parts: [ev.blob], lastMs: t };
      } else if (ev.action === 'chunk') {
        if (cur) {
          cur.parts.push(ev.blob);
          cur.lastMs = t;
        }
      } else {
        close(t);
      }
    }
    close(cur ? (cur as any).lastMs + 1000 : 0); // truncated recording: no end event

    this.events = events.filter((e) => e.type !== 'audio');
  }

  get duration() {
    const last = this.events[this.events.length - 1];
    const drawMs = last ? last.t - this.baseTime : 0;
    const audioMs = this.segments.reduce((m, s) => Math.max(m, s.endMs), 0);
    return Math.max(drawMs, audioMs);
  }
  get playing() {
    return this.state === PlayerState.Playing;
  }
  get currentTime() {
    return this.position;
  }

  onEvent(fn: Listener) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  onTick(fn: TickListener) {
    this.tickListeners.add(fn);
    return () => this.tickListeners.delete(fn);
  }
  onReset(fn: () => void) {
    this.resetListeners.add(fn);
    return () => this.resetListeners.delete(fn);
  }
  onStateChange(fn: (playing: boolean) => void) {
    this.stateListeners.add(fn);
    return () => this.stateListeners.delete(fn);
  }
  private emitState() {
    this.stateListeners.forEach((fn) => fn(this.playing));
  }

  start() {
    if (this.state === PlayerState.Playing) return;
    if (this.duration > 0 && this.position >= this.duration) this.seek(0); // replay from start
    this.ctx ??= new AudioContext(); // created from a user gesture (Play click)
    void this.ctx.resume();
    this.state = PlayerState.Playing;
    this.lastFrame = performance.now();
    this.emitState();
    this.rafId = requestAnimationFrame(this.tick);
  }

  pause() {
    if (this.state !== PlayerState.Playing) return;
    this.state = PlayerState.Paused;
    cancelAnimationFrame(this.rafId);
    this.stopAudio();
    this.emitState();
  }

  seek(ms: number) {
    const target = Math.max(0, Math.min(ms, this.duration));
    const newIndex = this.indexAt(target);

    if (newIndex < this.index) {
      this.resetListeners.forEach((fn) => fn());
      this.index = 0;
    }
    while (this.index < newIndex) {
      const e = this.events[this.index++];
      this.listeners.forEach((fn) => fn(e));
    }

    this.position = target;
    this.lastFrame = performance.now();
    this.stopAudio();
    if (this.state === PlayerState.Playing) this.syncAudio();
    this.tickListeners.forEach((fn) => fn(this.position));
  }

  destroy() {
    this.pause();
    this.listeners.clear();
    this.tickListeners.clear();
    this.resetListeners.clear();
    this.stateListeners.clear();
    void this.ctx?.close();
    this.ctx = undefined;
    this.segments = [];
  }

  private tick = (now: number) => {
    if (this.state !== PlayerState.Playing) return;

    this.position = Math.min(this.position + (now - this.lastFrame) * this.speed, this.duration);
    this.lastFrame = now;
    this.syncAudio();

    while (
      this.index < this.events.length &&
      this.events[this.index].t - this.baseTime <= this.position
    ) {
      const e = this.events[this.index++];
      this.listeners.forEach((fn) => fn(e));
    }
    this.tickListeners.forEach((fn) => fn(this.position));

    if (this.position >= this.duration) {
      this.state = PlayerState.Paused;
      this.stopAudio();
      this.emitState();
      return;
    }
    this.rafId = requestAnimationFrame(this.tick);
  };

  private indexAt(ms: number): number {
    let lo = 0,
      hi = this.events.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.events[mid].t - this.baseTime <= ms) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  // ---------- audio ----------
  private segmentAt(ms: number) {
    return this.segments.findIndex((s) => ms >= s.startMs && ms < s.endMs);
  }

  private load(seg: Segment) {
    seg.loading ??= seg.blob
      .arrayBuffer()
      .then((b) => this.ctx!.decodeAudioData(b))
      .then((buf) => (seg.buffer = buf))
      .catch(() => undefined); // undecodable segment: stay silent
    return seg.loading;
  }

  private evict(keep: number[]) {
    this.segments.forEach((s, i) => {
      if (keep.includes(i)) return;
      s.buffer = undefined;
      s.loading = undefined;
    });
  }

  private stopAudio() {
    this.audioToken++; // invalidates any decode still in flight
    try {
      this.active?.source?.stop();
    } catch {}
    this.active = undefined;
  }

  private syncAudio() {
    if (!this.ctx) return;
    const idx = this.segmentAt(this.position);
    if (idx < 0) {
      if (this.active) this.stopAudio();
      return;
    }
    if (this.active?.idx !== idx) {
      this.stopAudio();
      void this.playSegment(idx);
    } else if (this.active.source) {
      this.active.source.playbackRate.value = this.speed;
    }
  }

  private async playSegment(idx: number) {
    const ctx = this.ctx;
    if (!ctx) return;
    const token = ++this.audioToken;
    this.active = { idx }; // claim the slot so syncAudio doesn't re-enter every frame

    const seg = this.segments[idx];
    const buf = await this.load(seg);
    if (token !== this.audioToken || this.state !== PlayerState.Playing || !buf) return;

    // position kept advancing while we decoded, so compute the offset now
    const offset = (this.position - seg.startMs) / 1000;
    if (offset >= buf.duration) return; // claim stays, so it won't retry until a seek

    const source = ctx.createBufferSource();
    source.buffer = buf;
    source.playbackRate.value = this.speed;
    source.connect(ctx.destination);
    source.start(0, Math.max(0, offset));
    this.active = { idx, source };

    this.evict([idx, idx + 1]);
    const next = this.segments[idx + 1];
    if (next) void this.load(next); // prefetch for a gapless handoff
  }
}
