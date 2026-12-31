// A7 划词监听（沙箱 preload，仅注册到 http/https 页面 frame）。
// 设计约束：模块顶层不建定时器、不轮询；只挂一个被动 mouseup 监听（capture + passive，不阻塞选中与滚动）。
// 选区非折叠且文本非空时，取首个 Range 的视口坐标，连同文本/URL 经 'page:selection' 发给主进程，
// 由主进程校验 sender 是否为当前活动标签并换算为主窗口内容区坐标后打开划词浮条。
const { ipcRenderer } = require('electron');

const MAX_SELECTION_CHARS = 2000;
let lastText = '';

function clipSelection(text) {
  if (text.length <= MAX_SELECTION_CHARS) return text;
  const chars = Array.from(text);
  return chars.length > MAX_SELECTION_CHARS ? chars.slice(0, MAX_SELECTION_CHARS).join('') : text;
}

function readSelectionPayload() {
  let selection;
  try {
    selection = window.getSelection ? window.getSelection() : null;
  } catch {
    return null;
  }
  if (!selection || selection.isCollapsed || selection.rangeCount < 1) return null;
  let raw;
  try {
    raw = String(selection.toString() || '').trim();
  } catch {
    return null;
  }
  if (!raw) return null;
  let rect = null;
  try {
    const box = selection.getRangeAt(0).getBoundingClientRect();
    if (box && Number.isFinite(box.left) && Number.isFinite(box.top)) {
      rect = {
        x: box.left,
        y: box.top,
        width: Math.max(0, Number.isFinite(box.width) ? box.width : 0),
        height: Math.max(0, Number.isFinite(box.height) ? box.height : 0),
      };
    }
  } catch {
    rect = null;
  }
  if (!rect) return null;
  let url = '';
  try {
    url = String(location.href || '');
  } catch {
    url = '';
  }
  return { text: clipSelection(raw), rect, url };
}

function onMouseUp() {
  const payload = readSelectionPayload();
  if (!payload) {
    lastText = '';
    return;
  }
  // 同一选区文本去重：重复点击/拖拽同一文本不重复弹浮条；选区变化或折叠后复位。
  if (payload.text === lastText) return;
  lastText = payload.text;
  try {
    ipcRenderer.send('page:selection', payload);
  } catch {
    // 主进程不可用时静默忽略，不影响页面交互。
  }
}

if (process.isMainFrame && ['http:', 'https:'].includes(location.protocol)) {
  document.addEventListener('mouseup', onMouseUp, { passive: true, capture: true });
}
