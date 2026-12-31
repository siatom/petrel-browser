const fs = require('node:fs');
const path = require('node:path');
const { BrowserWindow, app, dialog, ipcMain } = require('electron');
const { hardenWindow } = require('./popup-window');
const { onOwnerClosed } = require('./owner-lifecycle');

const duplexModes = new Set(['simplex', 'longEdge', 'shortEdge']);

// 把各平台（Windows 后台打印程序 / macOS / Linux CUPS）返回的打印机信息统一成渲染层可用的结构。
function normalizePrinters(printers) {
  const list = [];
  const seen = new Set();
  for (const item of Array.isArray(printers) ? printers : []) {
    const name = typeof item?.name === 'string' ? item.name.trim() : '';
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const options = item.options && typeof item.options === 'object' ? item.options : {};
    const displayName = typeof item.displayName === 'string' && item.displayName.trim() ? item.displayName.trim() : name;
    const description = typeof item.description === 'string' && item.description.trim() !== displayName ? item.description.trim() : '';
    const defaultFlags = [options['printer-is-default'], options.isDefault, options.default];
    list.push({
      name,
      displayName,
      description,
      isDefault: defaultFlags.some(flag => flag === true || flag === 'true' || flag === 1 || flag === '1'),
    });
  }
  return list;
}

function normalizePrintSettings(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const copies = Number.isInteger(raw.copies) && raw.copies >= 1 && raw.copies <= 99 ? raw.copies : 1;
  const deviceName = typeof raw.deviceName === 'string' ? raw.deviceName.trim() : '';
  return {
    deviceName: deviceName && deviceName.length <= 512 && !/[\u0000-\u001f\u007f]/.test(deviceName) ? deviceName : '',
    copies,
    color: raw.color !== false,
    duplexMode: duplexModes.has(raw.duplexMode) ? raw.duplexMode : 'simplex',
    landscape: raw.landscape === true,
    printBackground: raw.printBackground === true,
  };
}

function buildPrintOptions(settings, silent = true) {
  const options = {
    silent,
    printBackground: settings.printBackground,
    color: settings.color,
    landscape: settings.landscape,
  };
  if (silent) {
    options.copies = settings.copies;
    options.duplexMode = settings.duplexMode;
  }
  if (settings.deviceName) options.deviceName = settings.deviceName;
  return options;
}

function buildPdfOptions(settings) {
  return { landscape: settings.landscape, printBackground: settings.printBackground, pageSize: 'A4' };
}

function sanitizeFileName(value, fallback) {
  const cleaned = String(value || '')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .slice(0, 80)
    .trim();
  if (!cleaned || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(cleaned)) return fallback;
  return cleaned;
}

function createPrintDialog({ owner, icon, rendererUrl, t }) {
  let win;
  let target;
  let pendingSystem;
  let busy = false;

  const trusted = event => Boolean(win && !win.isDestroyed()) &&
    event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame;

  function isOpen() {
    return Boolean(win && !win.isDestroyed());
  }

  function focus() {
    if (isOpen()) win.focus();
  }

  function close() {
    if (isOpen()) win.close();
  }

  function printToDevice(page, settings) {
    return new Promise(resolve => {
      let done = false;
      const finish = (success, failureReason) => {
        if (done) return;
        done = true;
        page.removeListener('destroyed', onDestroyed);
        if (success) resolve({ ok: true });
        else resolve({ error: t(failureReason === 'cancelled' ? 'print.error.cancelled'
          : failureReason === 'pageClosed' ? 'print.error.pageClosed' : 'print.error.failed') });
      };
      const onDestroyed = () => finish(false, 'pageClosed');
      page.once('destroyed', onDestroyed);
      try {
        page.print(buildPrintOptions(settings, true), finish);
      } catch {
        finish(false, 'failed');
      }
    });
  }

  async function savePdf(page, settings) {
    let data;
    try {
      data = await page.printToPDF(buildPdfOptions(settings));
    } catch {
      return { error: t('print.error.pdfFailed') };
    }
    if (!isOpen()) return { cancelled: true };
    const options = {
      title: t('print.pdf'),
      defaultPath: path.join(app.getPath('downloads'), sanitizeFileName(page.getTitle(), 'page') + '.pdf'),
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    };
    let result;
    try {
      result = await dialog.showSaveDialog(win, options);
    } catch {
      return { error: t('print.error.pdfFailed') };
    }
    if (result.canceled || !result.filePath) return { cancelled: true };
    try {
      await fs.promises.writeFile(result.filePath, data);
      return { ok: true };
    } catch {
      return { error: t('print.error.pdfFailed') };
    }
  }

  async function handle(event, action, value) {
    if (!trusted(event)) return { error: t('common.error.notAllowed') };
    if (action === 'printers') {
      try {
        return { printers: normalizePrinters(await event.sender.getPrintersAsync()) };
      } catch {
        return { error: t('print.error.printers') };
      }
    }
    if (!['print', 'system', 'pdf'].includes(action)) return { error: t('print.error.unavailable') };
    const page = target;
    if (!page || page.isDestroyed()) return { error: t('print.error.pageClosed') };
    if (busy) return { error: t('print.error.busy') };
    const settings = normalizePrintSettings(value);
    busy = true;
    try {
      if (action === 'system') {
        // 先记录系统对话框参数，待本弹窗关闭、主窗口解除模态后再打开原生打印对话框。
        pendingSystem = buildPrintOptions(settings, false);
        return { ok: true };
      }
      if (action === 'print') return await printToDevice(page, settings);
      return await savePdf(page, settings);
    } finally {
      busy = false;
    }
  }

  function open({ page, title, url }) {
    if (isOpen()) {
      focus();
      return;
    }
    target = page;
    pendingSystem = undefined;
    const child = new BrowserWindow({
      parent: owner, modal: true, show: false, width: 600, height: 620, useContentSize: true,
      icon, resizable: false, minimizable: false, maximizable: false, autoHideMenuBar: true,
      title: t('print.title'),
      webPreferences: { sandbox: true, preload: path.join(__dirname, '../preload/shell.js') },
    });
    win = child;
    hardenWindow(child);
    child.once('ready-to-show', () => {
      if (!child.isDestroyed()) child.show();
    });
    child.on('closed', () => {
      const pageTarget = target;
      const options = pendingSystem;
      target = undefined;
      pendingSystem = undefined;
      win = undefined;
      if (!options || !pageTarget || pageTarget.isDestroyed() || owner.isDestroyed()) return;
      setImmediate(() => {
        if (pageTarget.isDestroyed()) return;
        try {
          pageTarget.print(options, () => {});
        } catch {
          // 系统打印对话框打开失败时不再弹窗打扰，用户可重新打开打印设置。
        }
      });
    });
    child.loadURL(rendererUrl({ title, url })).catch(() => {
      if (!child.isDestroyed()) child.destroy();
    });
  }

  ipcMain.handle('print:manage', handle);
  onOwnerClosed(owner, () => {
    ipcMain.removeHandler('print:manage');
    if (win && !win.isDestroyed()) win.destroy();
  });

  return { open, close, focus, isOpen, trust: trusted };
}

module.exports = { createPrintDialog, normalizePrinters, normalizePrintSettings, buildPrintOptions, buildPdfOptions, sanitizeFileName };
