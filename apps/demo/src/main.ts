import {
  Player,
  Recorder,
  WbCanvas,
  WbPenTool,
  WbTextTool,
  type Sink,
  type WbTextEditor,
  type WbTool,
} from 'wbdm';
import './style.css';

const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
const canvas = $<HTMLCanvasElement>('#whiteboard');
const recordButton = $<HTMLButtonElement>('#record');
const stopButton = $<HTMLButtonElement>('#stop');
const micButton = $<HTMLButtonElement>('#mic');
const playButton = $<HTMLButtonElement>('#play');
const clearButton = $<HTMLButtonElement>('#clear');
const input = $<HTMLInputElement>('#recording');
const scrubber = $<HTMLInputElement>('#scrubber');
const timeDisplay = $<HTMLSpanElement>('#timestamp');
const toolSelector = $<HTMLSelectElement>('#tool');
const textEditor = $<HTMLTextAreaElement>('#text-editor');

// ---------- state ----------
const whiteboard = new WbCanvas(canvas);
let recorder: Recorder | undefined;
let player: Player | undefined;
let fileHandle: FileSystemFileHandle | undefined;
let micStream: MediaStream | undefined;
let starting = false;
let talking = false;

// ---------- text editor overlay ----------
const editor: WbTextEditor = {
  open(position, content, style, onChange, onFinish) {
    const rect = canvas.getBoundingClientRect();
    textEditor.value = content;
    textEditor.hidden = false;
    textEditor.style.display = 'block';
    textEditor.style.left = `${rect.left + window.scrollX + position.x}px`;
    textEditor.style.top = `${rect.top + window.scrollY + position.y}px`;
    textEditor.style.width = `${style.width}px`;
    textEditor.style.height = `${style.height}px`;
    textEditor.style.fontSize = `${style.fontSize}px`;
    textEditor.style.lineHeight = `${style.fontSize * 1.2}px`;
    textEditor.oninput = () => onChange(textEditor.value);
    textEditor.onblur = () => onFinish();
    requestAnimationFrame(() => textEditor.focus());
  },
  close() {
    textEditor.oninput = null;
    textEditor.onblur = null;
    textEditor.hidden = true;
    textEditor.style.display = 'none';
  },
};

// ---------- tools ----------
const penTool = new WbPenTool(whiteboard, undefined);
const textTool = new WbTextTool(whiteboard, undefined, editor);
const tools: Record<string, WbTool> = { pen: penTool, text: textTool };
let activeTool: WbTool = penTool;

toolSelector.addEventListener('change', () => {
  activeTool.cancel?.();
  activeTool = tools[toolSelector.value] ?? penTool;
});

function attachRecorder(r: Recorder | undefined) {
  recorder = r;
  penTool.setRecorder(r);
  textTool.setRecorder(r);
}

// Drawing is allowed while recording, or when no recording is loaded for playback.
const canDraw = () => !!recorder || !player;

canvas.addEventListener('pointerdown', (e) => {
  if (!canDraw()) return;
  e.preventDefault();
  canvas.setPointerCapture(e.pointerId);
  activeTool.pointerDown({ x: e.offsetX, y: e.offsetY });
});
canvas.addEventListener('pointermove', (e) => {
  if (canDraw()) activeTool.pointerMove({ x: e.offsetX, y: e.offsetY });
});
canvas.addEventListener('pointerup', (e) => {
  if (canDraw()) activeTool.pointerUp({ x: e.offsetX, y: e.offsetY });
});
canvas.addEventListener('pointercancel', () => activeTool.cancel?.());

// ---------- UI ----------
function refreshUI() {
  const recording = !!recorder;
  const busy = recording || starting;
  recordButton.disabled = busy;
  stopButton.disabled = !recording;
  micButton.disabled = !recording;
  micButton.textContent = talking ? '🔴 Mic on' : '🎙 Mic off';
  clearButton.disabled = busy;
  input.disabled = busy;
  playButton.disabled = !player || recording;
  playButton.textContent = player?.playing ? '⏸ Pause' : '▶ Play';
  scrubber.disabled = !player || recording;
}

const formatTime = (ms: number) => {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

window.addEventListener('beforeunload', (e) => {
  if (recorder) e.preventDefault(); // an unfinished recording would be lost
});

// ---------- recording ----------
recordButton.addEventListener('click', async () => {
  if (recorder || starting) return;
  starting = true;
  refreshUI();

  let stream: MediaStream | undefined;
  let writable: FileSystemWritableFileStream | undefined;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        autoGainControl: true,
        echoCancellation: true,
        noiseSuppression: true,
      },
    });

    // start from a clean board so the recording contains everything on screen
    unloadPlayer();
    whiteboard.clear();

    const root = await navigator.storage.getDirectory();
    fileHandle = await root.getFileHandle('recording.wbdm', { create: true });
    writable = await fileHandle.createWritable(); // truncates any previous recording

    const w = writable;
    const sink: Sink = {
      write: (bytes: Uint8Array) => w.write(new Uint8Array(bytes)),
      close: () => w.close(),
    };

    const r = new Recorder(sink, stream);
    await r.start();
    micStream = stream;
    attachRecorder(r);
  } catch (err) {
    console.error(err);
    stream?.getTracks().forEach((t) => t.stop());
    await writable?.abort().catch(() => {});
    alert('Could not start recording. Microphone access is required.');
  } finally {
    starting = false;
    refreshUI();
  }
});

stopButton.addEventListener('click', async () => {
  const r = recorder;
  const handle = fileHandle;
  if (!r || !handle) return;

  activeTool.cancel?.(); // let the tool finish an in-progress stroke/text first
  attachRecorder(undefined); // nothing may write after this point
  talking = false;
  refreshUI();

  await r.stop(); // stops audio, flushes the queue, closes the sink
  micStream?.getTracks().forEach((t) => t.stop()); // release the mic indicator
  micStream = undefined;

  const recorded = await handle.getFile();
  download(recorded, 'recording.wbdm');
  loadPlayer(new Uint8Array(await recorded.arrayBuffer())); // review it right away
});

micButton.addEventListener('click', () => {
  if (!recorder) return;
  talking = !talking;
  if (talking) recorder.startTalking();
  else void recorder.stopTalking();
  refreshUI();
});

function download(file: File, name: string) {
  const url = URL.createObjectURL(file);
  Object.assign(document.createElement('a'), { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------- playback ----------
function unloadPlayer() {
  player?.destroy(); // frees the AudioContext and decoded audio
  player = undefined;
  scrubber.max = '0';
  scrubber.value = '0';
  timeDisplay.textContent = formatTime(0);
}

function loadPlayer(bytes: Uint8Array<ArrayBuffer>): boolean {
  let next: Player;
  try {
    next = new Player(bytes);
  } catch {
    alert('Not a valid .wbdm file');
    return false; // leave the current state untouched
  }

  unloadPlayer();
  whiteboard.clear();
  player = next;

  scrubber.max = String(next.duration);
  scrubber.value = '0';
  timeDisplay.textContent = `${formatTime(0)} / ${formatTime(next.duration)}`;

  next.onReset(() => whiteboard.clear());
  next.onEvent((e) => whiteboard.apply(e));
  next.onTick((pos) => {
    whiteboard.draw();
    scrubber.value = String(pos);
    timeDisplay.textContent = `${formatTime(pos)} / ${formatTime(next.duration)}`;
  });
  next.onStateChange(refreshUI);
  refreshUI();
  return true;
}

input.addEventListener('change', async () => {
  const f = input.files?.[0];
  if (!f) return;
  loadPlayer(new Uint8Array(await f.arrayBuffer()));
});

playButton.addEventListener('click', () => {
  if (!player) return;
  if (player.playing) player.pause();
  else player.start(); // from a click, so the AudioContext is allowed to start
});

// Pause while dragging so audio doesn't stutter, then resume on release.
let resumeAfterScrub = false;
scrubber.addEventListener('pointerdown', () => {
  resumeAfterScrub = !!player?.playing;
  player?.pause();
});
scrubber.addEventListener('input', () => player?.seek(Number(scrubber.value)));
scrubber.addEventListener('change', () => {
  if (resumeAfterScrub) player?.start();
  resumeAfterScrub = false;
});

clearButton.addEventListener('click', () => {
  unloadPlayer();
  whiteboard.clear();
  input.value = '';
  refreshUI();
});

refreshUI();
