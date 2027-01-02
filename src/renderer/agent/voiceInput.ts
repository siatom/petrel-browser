import { onBeforeUnmount, ref } from 'vue';
import { bridge } from '../api/bridge';
import { t } from '../i18n';

export type VoicePhase = 'idle' | 'requesting' | 'recording' | 'transcribing';

export interface VoiceInputOptions {
  // 识别完成后回传文本（由输入区插入草稿，不自动发送，便于用户确认与编辑）。
  onText: (text: string) => void;
  onError: (message: string) => void;
}

const MAX_RECORDING_MS = 120000;
// 录音格式优先级：Chromium 默认支持 webm/opus；其余作为不同平台运行时的兜底。
const MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
const MIN_BLOB_BYTES = 256;

export function pickRecorderMime(supported: (type: string) => boolean): string {
  for (const type of MIME_CANDIDATES) {
    try {
      if (supported(type)) return type;
    } catch {
      // 某些运行时对 media type 抛错，继续尝试下一个候选。
    }
  }
  return '';
}

export function formatVoiceDuration(ms: number): string {
  const total = Math.max(0, Math.floor(Number(ms) / 1000) || 0);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes + ':' + (seconds < 10 ? '0' : '') + seconds;
}

function microphoneError(error: unknown): string {
  const name = typeof error === 'object' && error && 'name' in error ? String((error as { name?: unknown }).name || '') : '';
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
    return t('agent.voice.permissionDenied');
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return t('agent.voice.noMicrophone');
  if (name === 'NotReadableError' || name === 'TrackStartError') return t('agent.voice.micBusy');
  return t('agent.voice.startFailed');
}

export function useVoiceInput(options: VoiceInputOptions) {
  const phase = ref<VoicePhase>('idle');
  const elapsed = ref(0);

  let stream: MediaStream | null = null;
  let recorder: MediaRecorder | null = null;
  let chunks: Blob[] = [];
  let timer: ReturnType<typeof setInterval> | undefined;
  let startedAt = 0;
  // 每次录音会话递增；异步回调（权限、设备、转写）回来时用于丢弃过期结果。
  let session = 0;

  function clearTimer(): void {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  function releaseStream(): void {
    if (!stream) return;
    try {
      for (const track of stream.getTracks()) track.stop();
    } catch {
      // 流可能已被系统回收，忽略。
    }
    stream = null;
  }

  function resetState(): void {
    clearTimer();
    const active = recorder;
    recorder = null;
    chunks = [];
    if (active) {
      active.ondataavailable = null;
      active.onstop = null;
      active.onerror = null;
      try {
        if (active.state !== 'inactive') active.stop();
      } catch {
        // 忽略停止失败。
      }
    }
    releaseStream();
    elapsed.value = 0;
  }

  // 取消当前会话（不走转写）：用于按钮取消、Esc 与组件卸载。
  function cancel(): void {
    session += 1;
    resetState();
    phase.value = 'idle';
  }

  function fail(current: number, message: string): void {
    if (current !== session) return;
    session += 1;
    resetState();
    phase.value = 'idle';
    options.onError(message);
  }

  async function finish(current: number, fallbackMime: string): Promise<void> {
    clearTimer();
    const active = recorder;
    recorder = null;
    const blob = new Blob(chunks, { type: active?.mimeType || fallbackMime || 'audio/webm' });
    chunks = [];
    releaseStream();
    if (current !== session) return;
    if (!blob.size || blob.size < MIN_BLOB_BYTES) {
      phase.value = 'idle';
      options.onError(t('agent.voice.empty'));
      return;
    }
    phase.value = 'transcribing';
    try {
      const buffer = await blob.arrayBuffer();
      if (current !== session) return;
      if (typeof bridge.transcribeSpeech !== 'function') {
        options.onError(t('agent.voice.unsupported'));
        return;
      }
      const result = await bridge.transcribeSpeech({ audio: new Uint8Array(buffer), mime: blob.type });
      if (current !== session) return;
      if (result?.error) {
        options.onError(result.error);
        return;
      }
      const text = typeof result?.text === 'string' ? result.text.trim() : '';
      if (!text) {
        options.onError(t('agent.voice.empty'));
        return;
      }
      options.onText(text);
    } catch {
      if (current === session) options.onError(t('agent.voice.transcribeFailed'));
    } finally {
      if (current === session) phase.value = 'idle';
    }
  }

  function stop(): void {
    if (phase.value !== 'recording') return;
    const active = recorder;
    const current = session;
    if (!active || active.state === 'inactive') {
      void finish(current, '');
      return;
    }
    // onstop 中执行 finish；先切换为 transcribing 让界面立即反馈。
    phase.value = 'transcribing';
    try {
      active.stop();
    } catch {
      void finish(current, '');
    }
  }

  async function start(): Promise<void> {
    if (phase.value !== 'idle') return;
    phase.value = 'requesting';
    elapsed.value = 0;
    const current = ++session;
    try {
      if (typeof bridge.speechStatus !== 'function' || typeof bridge.transcribeSpeech !== 'function') {
        fail(current, t('agent.voice.unsupported'));
        return;
      }
      const status = await bridge.speechStatus();
      if (current !== session) return;
      if (!status?.configured) {
        fail(current, status?.error || t('agent.voice.notConfigured'));
        return;
      }
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
        fail(current, t('agent.voice.unsupported'));
        return;
      }
      let media: MediaStream;
      try {
        media = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          video: false,
        });
      } catch (error) {
        fail(current, microphoneError(error));
        return;
      }
      if (current !== session) {
        for (const track of media.getTracks()) track.stop();
        return;
      }
      stream = media;
      const mimeType = pickRecorderMime(type => MediaRecorder.isTypeSupported(type));
      let next: MediaRecorder;
      try {
        next = mimeType ? new MediaRecorder(media, { mimeType }) : new MediaRecorder(media);
      } catch {
        fail(current, t('agent.voice.recordFailed'));
        return;
      }
      recorder = next;
      chunks = [];
      next.ondataavailable = event => {
        if (event.data && event.data.size > 0) chunks.push(event.data);
      };
      next.onerror = () => fail(current, t('agent.voice.recordFailed'));
      next.onstop = () => {
        if (current !== session) return;
        void finish(current, next.mimeType || mimeType || 'audio/webm');
      };
      startedAt = Date.now();
      next.start(1000);
      phase.value = 'recording';
      timer = setInterval(() => {
        if (current !== session) return;
        elapsed.value = Date.now() - startedAt;
        if (elapsed.value >= MAX_RECORDING_MS) stop();
      }, 200);
    } catch {
      fail(current, t('agent.voice.startFailed'));
    }
  }

  function toggle(): void {
    if (phase.value === 'recording') stop();
    else if (phase.value === 'idle') void start();
  }

  onBeforeUnmount(cancel);

  return { phase, elapsed, start, stop, cancel, toggle };
}
