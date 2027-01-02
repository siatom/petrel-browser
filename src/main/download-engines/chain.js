'use strict';

// 引擎回退链状态机：按优先级依次尝试，失败自动换下一个，每个引擎一次下载内最多尝试一次。
// 硬约束：本文件不 require 任何适配器（可用假引擎单测）。

// 4xx 里只有 408/416/429 值得换引擎再试；其余 4xx（401/403/404…）说明资源本身不可用，
// 直接停止外部引擎链，交给内置下载（可能带浏览器态）兜底。
const TERMINAL_HTTP = status => status >= 400 && status < 500 && ![408, 416, 429].includes(status);

function classifyEngineError(error) {
  if (error?.code === 'htmlResponse') return { code: 'htmlResponse', message: error.message || '', stopChain: false };
  if (error?.code === 'httpStatus' && TERMINAL_HTTP(Number(error.status) || 0)) {
    return { code: 'httpStatus', status: error.status, message: error.message || '', stopChain: true };
  }
  return {
    code: typeof error?.code === 'string' ? error.code : 'failed',
    status: error?.status,
    message: error?.message || '',
    stopChain: false,
  };
}

async function runEngineChain({ chain, control, createContext, onAttemptStart, onAttemptFail }) {
  const attempts = [];
  for (const candidate of chain) {
    if (control.signal.aborted) return { status: 'cancelled', attempts };
    await control.waitIfPaused();
    if (control.signal.aborted) return { status: 'cancelled', attempts };
    onAttemptStart?.(candidate);
    for (;;) {
      try {
        const size = await candidate.adapter.transfer(createContext(candidate));
        if (control.signal.aborted) return { status: 'cancelled', attempts };
        return { status: 'completed', engineId: candidate.id, size, attempts };
      } catch (error) {
        if (control.signal.aborted) return { status: 'cancelled', attempts };
        // 暂停打断不算引擎失败：不切引擎、不记 attempts；恢复后由同一个适配器继续（分片/暂存由适配器自己保留）。
        if (control.paused) {
          await control.waitIfPaused();
          if (control.signal.aborted) return { status: 'cancelled', attempts };
          continue;
        }
        const failure = classifyEngineError(error);
        attempts.push({ id: candidate.id, ...failure });
        onAttemptFail?.(candidate, failure);
        // HTML 响应页说明资源本身就是网页（登录页/错误页），换引擎只会拿到同样内容 → 终止链。
        if (failure.code === 'htmlResponse') return { status: 'failed', error, attempts };
        // 其余 4xx 直接收手，剩下的外部引擎不再尝试（每个引擎仍满足「最多一次」）。
        if (failure.stopChain) return { status: 'failed', error: attempts.at(-1), attempts };
        break;
      }
    }
  }
  return { status: 'failed', error: attempts.at(-1), attempts };
}

module.exports = { runEngineChain, classifyEngineError, TERMINAL_HTTP };
