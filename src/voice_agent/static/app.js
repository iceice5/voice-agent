'use strict';

const TARGET_RATE = 24000;
const PLAYBACK_LEAD = 0.07; // 开始播放时给音频线程的提前量
const PLAYBACK_RESUME_LEAD = 0.03; // 断流恢复时的最小提前量
const PLAYBACK_PREBUFFER_MS = 200; // 开播前至少缓冲的音频
const PLAYBACK_PRIME_WAIT_MS = 120; // 首包到达后最多等待多久就开播
const MAX_AUDIO_B64 = 400_000;
const CONNECT_TIMEOUT_MS = 20_000;
const BASE64_CHUNK = 0x8000;

const PHASES = {
  idle: {
    status: '点击开始对话',
    hint: '允许使用麦克风，然后直接说话。建议佩戴耳机。',
  },
  connecting: {
    status: '正在连接…',
    hint: '正在建立实时语音通道…',
  },
  listening: {
    status: '正在聆听…',
    hint: '直接说话即可；助手说话时也可以随时打断。',
  },
  thinking: {
    status: '正在思考…',
    hint: '说完后稍等片刻。',
  },
  speaking: {
    status: '助手正在说话…',
    hint: '随时开口，即可打断。',
  },
};

const PHASE_HUE = {
  idle: 212,
  connecting: 210,
  listening: 168,
  thinking: 40,
  speaking: 258,
};

const els = {
  body: document.body,
  toggle: document.getElementById('toggle'),
  status: document.getElementById('status'),
  hint: document.getElementById('hint'),
  canvas: document.getElementById('visualizer'),
  connection: document.getElementById('connection'),
  connectionText: document.getElementById('connectionText'),
};

const state = {
  phase: 'idle',
  ws: null,
  audioCtx: null,
  stream: null,
  micSource: null,
  worklet: null,
  muteGain: null,
  micAnalyser: null,
  outAnalyser: null,
  playbackGain: null,
  running: false,
  starting: false,
  closing: false,
  hintTimer: 0,
};

const player = {
  sources: new Set(),
  items: new Map(),
  nextStartTime: 0,
  lastItemId: null,
  responseActive: false,
  activeResponseId: null,
  mutedResponseId: null,
  playing: false,
  pending: [],
  pendingMs: 0,
  priming: false,
  primeTimer: 0,
  streaming: false,
};

const viz = {
  ctx: null,
  freq: null,
  bars: new Float32Array(64),
  hue: 212,
  w: 0,
  h: 0,
  dpr: 1,
  orbRadius: 0,
  reduceMotion: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false,
};

init();

function init() {
  setupVisualizer();
  els.toggle.addEventListener('click', onToggle);
  window.addEventListener('pagehide', releaseMedia);
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    if (!state.running && !state.starting && !state.ws && !state.stream) return;
    // 从往返缓存恢复时，旧的 WebSocket / 麦克风已被浏览器断开。
    void (async () => {
      await teardown();
      setPhase('idle');
      setConnection('', '未连接');
    })();
  });
  document.addEventListener('visibilitychange', () => {
    if (
      document.visibilityState === 'visible' &&
      state.running &&
      state.audioCtx?.state === 'suspended'
    ) {
      state.audioCtx.resume().catch(() => {});
    }
  });

  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    els.toggle.disabled = true;
    els.status.textContent = '无法使用麦克风';
    flashHint('请通过 HTTPS 或 localhost 访问本页面，浏览器才允许使用麦克风。', true, 0);
    return;
  }

  if (!(window.AudioContext || window.webkitAudioContext)) {
    els.toggle.disabled = true;
    els.status.textContent = '浏览器不受支持';
    flashHint('当前浏览器不支持 Web Audio API，请使用最新版 Chrome、Edge 或 Safari。', true, 0);
  }
}

/* ------------------------------------------------------------------ */
/* 会话生命周期                                                        */
/* ------------------------------------------------------------------ */

function onToggle() {
  if (state.starting) return;
  if (state.running) void stopConversation();
  else void startConversation();
}

async function startConversation() {
  if (state.starting || state.running) return;

  state.starting = true;
  state.closing = false;
  clearHintTimer();
  els.hint.classList.remove('is-error');
  setPhase('connecting');
  setConnection('busy', '连接中');
  els.toggle.disabled = true;

  try {
    ensureAudioContext();
    await state.audioCtx.resume();

    const ws = await connectSocket();
    if (state.closing || !state.starting) {
      closeSocket(ws);
      return;
    }
    state.ws = ws;

    const stream = await openMicrophone();
    if (state.closing || !state.starting) {
      stopStream(stream);
      return;
    }
    state.stream = stream;

    await setupAudioGraph();
    if (state.closing || !state.starting) return;

    state.running = true;
    state.starting = false;

    els.toggle.disabled = false;
    els.toggle.classList.add('is-active');
    els.toggle.setAttribute('aria-pressed', 'true');
    els.toggle.setAttribute('aria-label', '结束语音对话');
    setConnection('online', '已连接');
    setPhase('listening');
  } catch (error) {
    console.error(error);
    state.starting = false;
    await teardown();
    setPhase('idle');
    setConnection('error', '启动失败');
    flashHint(messageOf(error), true, 9000);
  }
}

async function stopConversation() {
  clearHintTimer();
  els.hint.classList.remove('is-error');
  await teardown();
  setPhase('idle');
  setConnection('', '未连接');
}

async function teardown() {
  state.closing = true;
  state.running = false;
  state.starting = false;
  els.toggle.disabled = true;

  stopAllPlayback();

  if (state.ws) {
    const ws = state.ws;
    state.ws = null;
    closeSocket(ws);
  }

  if (state.worklet) {
    try {
      state.worklet.port.postMessage('stop');
      state.worklet.port.onmessage = null;
      state.worklet.disconnect();
    } catch {
      /* ignore */
    }
    state.worklet = null;
  }

  const nodes = ['micSource', 'muteGain', 'micAnalyser', 'outAnalyser', 'playbackGain'];
  for (const key of nodes) {
    const node = state[key];
    if (node) {
      try {
        node.disconnect();
      } catch {
        /* ignore */
      }
      state[key] = null;
    }
  }

  if (state.stream) {
    stopStream(state.stream);
    state.stream = null;
  }

  const ctx = state.audioCtx;
  state.audioCtx = null;
  if (ctx && ctx.state !== 'closed') {
    try {
      await ctx.close();
    } catch {
      /* ignore */
    }
  }

  els.toggle.classList.remove('is-active');
  els.toggle.setAttribute('aria-pressed', 'false');
  els.toggle.setAttribute('aria-label', '开始语音对话');
  els.toggle.disabled = false;
}

function releaseMedia() {
  state.closing = true;
  if (state.ws) {
    const ws = state.ws;
    state.ws = null;
    closeSocket(ws);
  }
  if (state.stream) {
    stopStream(state.stream);
    state.stream = null;
  }
}

function handleUnexpectedClose(code) {
  if (state.closing) return;
  const wasActive = state.running || state.starting;
  void (async () => {
    await teardown();
    setPhase('idle');
    setConnection('error', '已断开');
    if (wasActive) {
      flashHint(`连接意外断开（${code}），请重新开始对话。`, true, 8000);
    }
  })();
}

/* ------------------------------------------------------------------ */
/* WebSocket                                                          */
/* ------------------------------------------------------------------ */

function connectSocket() {
  return new Promise((resolve, reject) => {
    let socket;
    try {
      socket = new WebSocket(socketUrl());
    } catch {
      reject(new Error('无法建立 WebSocket 连接。'));
      return;
    }

    let settled = false;
    let ready = false;
    let timer = 0;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      closeSocket(socket);
      reject(error);
    };

    timer = window.setTimeout(() => {
      fail(new Error('连接超时，请确认服务已启动。'));
    }, CONNECT_TIMEOUT_MS);

    socket.onmessage = (event) => {
      const message = parseEvent(event.data);
      if (!message) return;

      if (!settled) {
        if (message.type === 'proxy.ready') {
          settled = true;
          ready = true;
          window.clearTimeout(timer);
          resolve(socket);
          return;
        }
        if (message.type === 'proxy.error') {
          fail(new Error(message.message || '上游连接失败'));
          return;
        }
        return;
      }

      if (message.type === 'proxy.error') {
        flashHint(message.message || '语音服务出错。', true, 8000);
        return;
      }
      dispatchServerEvent(message);
    };

    socket.onerror = () => {
      if (!ready) fail(new Error('无法连接语音服务，请确认服务已启动。'));
    };

    socket.onclose = (event) => {
      window.clearTimeout(timer);
      if (!ready) {
        fail(new Error(`连接被关闭（${event.code}）`));
        return;
      }
      if (state.ws !== socket) return;
      handleUnexpectedClose(event.code);
    };
  });
}

function socketUrl() {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${location.host}/realtime`;
}

function closeSocket(socket) {
  try {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.close(1000, 'bye');
    }
  } catch {
    /* ignore */
  }
}

function send(event) {
  const ws = state.ws;
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(event));
  }
}

function parseEvent(data) {
  if (typeof data !== 'string') return null;
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* 音频采集                                                            */
/* ------------------------------------------------------------------ */

function ensureAudioContext() {
  if (state.audioCtx && state.audioCtx.state !== 'closed') return;

  const Ctor = window.AudioContext || window.webkitAudioContext;
  if (!Ctor) throw new Error('当前浏览器不支持 Web Audio API。');

  try {
    // 与 Realtime API 的 PCM 采样率保持一致：播放分片无需逐个重采样，
    // 分片边界更平滑，麦克风侧也省去一次重采样。
    state.audioCtx = new Ctor({ latencyHint: 'interactive', sampleRate: TARGET_RATE });
  } catch {
    // 少数浏览器/设备不支持指定采样率时退回默认。
    state.audioCtx = new Ctor({ latencyHint: 'interactive' });
  }
}

async function openMicrophone() {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('当前页面环境不支持麦克风，请使用 HTTPS 或 localhost 访问。');
  }

  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
  } catch (error) {
    const name = error?.name;
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      throw new Error('麦克风权限被拒绝，请在浏览器地址栏中允许后重试。');
    }
    if (name === 'NotFoundError' || name === 'OverconstrainedError') {
      throw new Error('没有找到可用的麦克风设备。');
    }
    throw new Error(`无法访问麦克风：${messageOf(error)}`);
  }
}

async function setupAudioGraph() {
  const ctx = state.audioCtx;
  if (!ctx) throw new Error('音频系统未就绪。');
  if (!ctx.audioWorklet) {
    throw new Error('当前浏览器不支持 AudioWorklet，请使用最新版浏览器。');
  }

  await ctx.audioWorklet.addModule('/static/pcm-worklet.js');
  if (state.closing || !state.stream || state.audioCtx !== ctx) return;

  const source = ctx.createMediaStreamSource(state.stream);

  const mute = ctx.createGain();
  mute.gain.value = 0;

  const micAnalyser = ctx.createAnalyser();
  micAnalyser.fftSize = 256;
  micAnalyser.smoothingTimeConstant = 0.72;

  const worklet = new AudioWorkletNode(ctx, 'pcm16-capture', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCount: 1,
    channelCountMode: 'explicit',
  });

  source.connect(worklet);
  source.connect(micAnalyser);
  worklet.connect(mute);
  micAnalyser.connect(mute);
  mute.connect(ctx.destination);

  worklet.port.onmessage = (event) => {
    if (!state.running || state.ws?.readyState !== WebSocket.OPEN) return;
    const data = event.data;
    if (!(data instanceof ArrayBuffer) || data.byteLength === 0) return;
    const audio = toBase64(data);
    if (!audio || audio.length > MAX_AUDIO_B64) return;
    send({ type: 'input_audio_buffer.append', audio });
  };

  const playbackGain = ctx.createGain();
  playbackGain.gain.value = 1;

  const outAnalyser = ctx.createAnalyser();
  outAnalyser.fftSize = 512;
  outAnalyser.smoothingTimeConstant = 0.8;

  playbackGain.connect(outAnalyser);
  outAnalyser.connect(ctx.destination);

  state.micSource = source;
  state.muteGain = mute;
  state.micAnalyser = micAnalyser;
  state.worklet = worklet;
  state.playbackGain = playbackGain;
  state.outAnalyser = outAnalyser;

  const track = state.stream.getAudioTracks()[0];
  if (track) {
    track.addEventListener('ended', () => {
      if (!state.running && !state.starting) return;
      void (async () => {
        await teardown();
        setPhase('idle');
        setConnection('error', '已断开');
        flashHint('麦克风已断开，请重新开始对话。', true, 8000);
      })();
    });
  }
}

function toBase64(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + BASE64_CHUNK));
  }
  return btoa(binary);
}

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/* ------------------------------------------------------------------ */
/* 服务端事件                                                          */
/* ------------------------------------------------------------------ */

function dispatchServerEvent(message) {
  if (typeof message.type !== 'string') return;

  if (!state.running) {
    if (message.type === 'error') reportServerError(message);
    return;
  }

  switch (message.type) {
    case 'input_audio_buffer.speech_started':
      // 用户开口：立即停止本地播放（打断），并由服务端取消回答。
      interruptPlayback();
      setPhase('listening');
      break;
    case 'input_audio_buffer.speech_stopped':
      setPhase('thinking');
      break;
    case 'response.created':
      onResponseCreated(message);
      break;
    case 'response.output_audio.delta':
    case 'response.audio.delta':
      onAudioDelta(message);
      break;
    case 'response.done':
      onResponseDone(message);
      break;
    case 'error':
      reportServerError(message);
      break;
    default:
      break;
  }
}

function onResponseCreated(message) {
  const response = message.response || {};
  player.responseActive = true;
  player.activeResponseId = response.id || null;
  player.mutedResponseId = null;

  if (player.sources.size === 0) {
    player.items.clear();
    player.lastItemId = null;
    player.nextStartTime = 0;
    player.streaming = false;
    clearPending();
  }
  setPhase('thinking');
}

function onAudioDelta(message) {
  if (typeof message.delta !== 'string' || message.delta.length === 0) return;

  if (message.response_id && message.response_id === player.mutedResponseId) {
    // 被打断的回复，丢弃迟到音频。
    return;
  }
  if (!player.responseActive && player.sources.size === 0) {
    // 兜底：部分兼容服务不发送 response.created，首包即代表新流。
    clearPending();
    player.streaming = false;
  }
  if (message.response_id && !player.responseActive) {
    player.responseActive = true;
    player.activeResponseId = message.response_id;
  }

  const buffer = decodeAudioBuffer(message.delta);
  if (buffer) enqueueBuffer(buffer, message.item_id, message.content_index);
}

function onResponseDone(message) {
  player.responseActive = false;
  player.activeResponseId = null;

  if (message.response?.status === 'failed') {
    console.warn('回答生成失败', message.response);
    flashHint('本次回答生成失败，请再说一次。', true, 6000);
  }

  // 回答已结束，不必再等预缓冲窗口，立即播放剩余音频。
  if (player.pending.length > 0) flushPending();

  if (player.sources.size === 0) {
    player.items.clear();
    player.lastItemId = null;
    setPhase('listening');
  } else if (player.playing && state.phase !== 'speaking') {
    // 仍在播放缓冲中的音频（正常结束）。被打断时 playing 已为 false，保持“聆听中”。
    setPhase('speaking');
  }
}

function reportServerError(message) {
  const error = message.error || {};
  const text = typeof error.message === 'string' ? error.message : '未知错误';
  console.error('Realtime 服务错误:', error);

  if (/truncat|audio_end_ms/i.test(text)) {
    // 打断时的截断竞争条件，可安全忽略。
    return;
  }
  flashHint(`服务错误：${shorten(text, 160)}`, true, 8000);
}

/* ------------------------------------------------------------------ */
/* 播放与打断                                                          */
/* ------------------------------------------------------------------ */

function decodeAudioBuffer(base64) {
  const ctx = state.audioCtx;
  if (!ctx) return null;

  let bytes;
  try {
    bytes = base64ToBytes(base64);
  } catch {
    return null;
  }

  const frames = Math.floor(bytes.byteLength / 2);
  if (frames <= 0) return null;

  const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, frames);
  let buffer;
  try {
    buffer = ctx.createBuffer(1, frames, TARGET_RATE);
  } catch {
    return null;
  }

  const channel = buffer.getChannelData(0);
  for (let i = 0; i < frames; i += 1) channel[i] = pcm[i] / 32768;
  return buffer;
}

function enqueueBuffer(buffer, itemId, contentIndex) {
  const ctx = state.audioCtx;
  if (!ctx || !state.playbackGain) return;

  if (player.streaming || player.sources.size > 0) {
    // 已在播放：无缝续接。只有真正断流时才插入极小的恢复提前量。
    scheduleBuffer(
      buffer,
      Math.max(ctx.currentTime + PLAYBACK_RESUME_LEAD, player.nextStartTime),
      itemId,
      contentIndex,
    );
    return;
  }

  // 尚未开播：先攒一小段抖动缓冲，避免网络抖动在分片边界产生破音。
  player.pending.push({ buffer, itemId, contentIndex });
  player.pendingMs += buffer.duration * 1000;

  if (!player.priming) {
    player.priming = true;
    player.primeTimer = window.setTimeout(flushPending, PLAYBACK_PRIME_WAIT_MS);
  }
  if (player.pendingMs >= PLAYBACK_PREBUFFER_MS) flushPending();
}

function flushPending() {
  if (player.primeTimer) {
    window.clearTimeout(player.primeTimer);
    player.primeTimer = 0;
  }

  const ctx = state.audioCtx;
  if (!ctx || !state.playbackGain || player.pending.length === 0) {
    player.pending = [];
    player.pendingMs = 0;
    player.priming = false;
    return;
  }

  const pending = player.pending;
  player.pending = [];
  player.pendingMs = 0;
  player.priming = false;
  player.streaming = false;

  let startAt = Math.max(ctx.currentTime + PLAYBACK_LEAD, player.nextStartTime);
  for (const entry of pending) {
    if (!scheduleBuffer(entry.buffer, startAt, entry.itemId, entry.contentIndex)) break;
    player.streaming = true;
    startAt = player.nextStartTime;
  }
}

function scheduleBuffer(buffer, startAt, itemId, contentIndex) {
  const ctx = state.audioCtx;
  const gain = state.playbackGain;
  if (!ctx || !gain) return false;

  const duration = buffer.duration;
  if (!(duration > 0)) return false;

  const key = itemId || '__audio__';
  let timeline = player.items.get(key);
  if (!timeline) {
    timeline = { start: startAt, end: startAt, contentIndex: contentIndex || 0 };
    player.items.set(key, timeline);
  }
  timeline.end = Math.max(timeline.end, startAt + duration);
  if (typeof contentIndex === 'number') timeline.contentIndex = contentIndex;

  if (itemId) player.lastItemId = itemId;

  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(gain);
  source.onended = () => onSourceEnded(source);
  player.sources.add(source);
  player.nextStartTime = startAt + duration;
  player.playing = true;

  try {
    source.start(startAt);
  } catch {
    player.sources.delete(source);
    return false;
  }

  if (state.running && state.phase !== 'speaking') setPhase('speaking');
  return true;
}

function onSourceEnded(source) {
  player.sources.delete(source);
  if (player.sources.size > 0) return;

  player.playing = false;
  if (player.pending.length > 0) {
    flushPending();
    return;
  }
  if (!player.responseActive && state.phase === 'speaking') {
    setPhase('listening');
  }
}

function clearPending() {
  if (player.primeTimer) {
    window.clearTimeout(player.primeTimer);
    player.primeTimer = 0;
  }
  player.pending = [];
  player.pendingMs = 0;
  player.priming = false;
}

function interruptPlayback() {
  const ctx = state.audioCtx;
  if (!ctx) return;

  clearPending();
  player.streaming = false;

  const itemId = player.lastItemId;
  const timeline = itemId ? player.items.get(itemId) : null;
  let playedMs = 0;

  if (timeline) {
    const latency =
      (typeof ctx.outputLatency === 'number' ? ctx.outputLatency : 0) || ctx.baseLatency || 0;
    const elapsed = (ctx.currentTime - timeline.start - latency) * 1000;
    const durationMs = Math.max(0, (timeline.end - timeline.start) * 1000);
    playedMs = Math.max(0, Math.min(elapsed, durationMs));
    playedMs = Math.round(playedMs / 10) * 10;
  }

  const hadAudio = player.playing || player.sources.size > 0;

  player.mutedResponseId = player.activeResponseId;
  player.activeResponseId = null;
  player.responseActive = false;
  player.playing = false;
  player.nextStartTime = 0;
  player.lastItemId = null;
  player.items.clear();

  if (hadAudio && state.playbackGain) {
    const now = ctx.currentTime;
    const gainParam = state.playbackGain.gain;
    try {
      gainParam.cancelScheduledValues(now);
      gainParam.setValueAtTime(gainParam.value, now);
      gainParam.linearRampToValueAtTime(0.0001, now + 0.03);
      gainParam.setValueAtTime(1, now + 0.05);
    } catch {
      /* ignore */
    }

    for (const source of player.sources) {
      try {
        source.stop(now + 0.035);
      } catch {
        /* already ended */
      }
    }
  }

  if (timeline && itemId && state.ws?.readyState === WebSocket.OPEN) {
    send({
      type: 'conversation.item.truncate',
      item_id: itemId,
      content_index: timeline.contentIndex || 0,
      audio_end_ms: playedMs,
    });
  }
}

function stopAllPlayback() {
  for (const source of player.sources) {
    try {
      source.stop();
    } catch {
      /* ignore */
    }
  }
  player.sources.clear();
  player.items.clear();
  player.lastItemId = null;
  player.nextStartTime = 0;
  player.responseActive = false;
  player.activeResponseId = null;
  player.mutedResponseId = null;
  player.playing = false;
  player.streaming = false;
  clearPending();
}

/* ------------------------------------------------------------------ */
/* UI                                                                  */
/* ------------------------------------------------------------------ */

function setPhase(phase) {
  state.phase = phase;
  els.body.dataset.phase = phase;
  const info = PHASES[phase] || PHASES.idle;
  els.status.textContent = info.status;
  if (!els.hint.classList.contains('is-error')) {
    els.hint.textContent = info.hint;
  }
}

function setConnection(stateName, text) {
  els.connection.dataset.state = stateName;
  els.connectionText.textContent = text;
}

function flashHint(text, isError = false, duration = 6000) {
  clearHintTimer();
  els.hint.textContent = text;
  els.hint.classList.toggle('is-error', isError);
  if (!duration) return;
  state.hintTimer = window.setTimeout(() => {
    els.hint.classList.remove('is-error');
    els.hint.textContent = (PHASES[state.phase] || PHASES.idle).hint;
  }, duration);
}

function clearHintTimer() {
  if (state.hintTimer) {
    window.clearTimeout(state.hintTimer);
    state.hintTimer = 0;
  }
}

function messageOf(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

function shorten(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function stopStream(stream) {
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      /* ignore */
    }
  }
}

/* ------------------------------------------------------------------ */
/* 可视化                                                              */
/* ------------------------------------------------------------------ */

function setupVisualizer() {
  if (!els.canvas) return;
  const ctx = els.canvas.getContext('2d');
  if (!ctx) return;

  viz.ctx = ctx;
  viz.freq = new Uint8Array(256);

  const resize = () => {
    const rect = els.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    viz.w = Math.max(1, rect.width);
    viz.h = Math.max(1, rect.height);
    viz.dpr = dpr;
    viz.orbRadius = els.toggle.offsetWidth / 2;
    els.canvas.width = Math.round(viz.w * dpr);
    els.canvas.height = Math.round(viz.h * dpr);
  };

  resize();
  window.addEventListener('resize', resize);
  window.addEventListener('orientationchange', resize);
  requestAnimationFrame(drawFrame);
}

function drawFrame(timestamp) {
  requestAnimationFrame(drawFrame);

  const ctx = viz.ctx;
  if (!ctx || viz.w <= 1 || viz.h <= 1) return;

  const w = viz.w;
  const h = viz.h;
  const cx = w / 2;
  const cy = h / 2;
  const time = timestamp / 1000;
  const fieldRadius = Math.min(w, h) / 2;
  const orbRadius = viz.orbRadius;

  const targetHue = PHASE_HUE[state.phase] ?? 212;
  viz.hue = approachHue(viz.hue, targetHue, 0.07);

  const baseRadius = Math.min(
    Math.max(fieldRadius * 0.62, orbRadius + 10),
    fieldRadius - 8
  );
  const maxBar = Math.max(
    6,
    Math.min(fieldRadius * 0.22, fieldRadius - baseRadius - 12)
  );

  let analyser = null;
  if (state.phase === 'speaking' && state.outAnalyser) {
    analyser = state.outAnalyser;
  } else if (state.audioCtx && state.micAnalyser) {
    analyser = state.micAnalyser;
  }

  let data = null;
  if (analyser) {
    if (viz.freq.length !== analyser.frequencyBinCount) {
      viz.freq = new Uint8Array(analyser.frequencyBinCount);
    }
    analyser.getByteFrequencyData(viz.freq);
    data = viz.freq;
  }

  ctx.setTransform(viz.dpr, 0, 0, viz.dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  ctx.beginPath();
  ctx.arc(cx, cy, baseRadius, 0, Math.PI * 2);
  ctx.strokeStyle = `hsla(${viz.hue}, 70%, 72%, 0.10)`;
  ctx.lineWidth = 1;
  ctx.stroke();

  if (state.phase === 'connecting' || state.phase === 'thinking') {
    const speed = state.phase === 'connecting' ? 2.1 : 1.15;
    const start = time * speed;
    const span = state.phase === 'connecting' ? 1.25 : 0.85;
    ctx.beginPath();
    ctx.arc(cx, cy, baseRadius + 14, start, start + span);
    ctx.strokeStyle = `hsla(${viz.hue}, 90%, 70%, 0.85)`;
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    ctx.stroke();
  }

  const barCount = viz.bars.length;
  const active = state.running;

  for (let i = 0; i < barCount; i += 1) {
    let target = 0;
    if (data && active) {
      const maxBin = Math.min(data.length - 2, 80);
      const bin = 1 + Math.floor(Math.pow(i / barCount, 1.5) * maxBin);
      target = Math.min(1, (data[bin] || 0) / 255);
    }

    const attack = target > viz.bars[i] ? 0.38 : 0.12;
    viz.bars[i] += (target - viz.bars[i]) * attack;

    const idleLevel =
      state.phase === 'idle' && !viz.reduceMotion
        ? 0.045 + 0.028 * Math.sin(time * 1.4 + i * 0.42)
        : 0.015;
    const level = Math.max(viz.bars[i], idleLevel);

    const angle = (i / barCount) * Math.PI * 2 - Math.PI / 2;
    const inner = baseRadius + 6;
    const outer = inner + 3 + Math.pow(level, 0.85) * maxBar;
    const alpha = 0.16 + Math.min(level, 1) * 0.78;

    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(angle) * inner, cy + Math.sin(angle) * inner);
    ctx.lineTo(cx + Math.cos(angle) * outer, cy + Math.sin(angle) * outer);
    ctx.strokeStyle = `hsla(${viz.hue}, 85%, ${62 + level * 18}%, ${alpha})`;
    ctx.lineWidth = 2.2;
    ctx.lineCap = 'round';
    ctx.stroke();
  }
}

function approachHue(current, target, factor) {
  const delta = ((target - current + 540) % 360) - 180;
  const next = current + delta * factor;
  return ((next % 360) + 360) % 360;
}
