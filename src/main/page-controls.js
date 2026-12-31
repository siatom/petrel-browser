const zoomFactors = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];

function createPageControls({ window, getPage, publish, onPrint }) {
  function state() {
    const page = getPage();
    const factor = page?.getZoomFactor() ?? 1;
    return {
      zoomFactor: factor,
      canZoomIn: Boolean(page && factor < zoomFactors.at(-1) - 0.001),
      canZoomOut: Boolean(page && factor > zoomFactors[0] + 0.001),
      canResetZoom: Boolean(page && Math.abs(factor - 1) > 0.001),
      fullScreen: window.isFullScreen(),
      devToolsOpen: (page ?? window.webContents).isDevToolsOpened(),
      canPrint: Boolean(page && !page.isDestroyed()),
    };
  }

  function zoom(action) {
    const page = getPage();
    if (!page) return;
    const factor = page.getZoomFactor();
    const next = action === 'zoom-reset' ? 1 : action === 'zoom-in'
      ? zoomFactors.find(value => value > factor + 0.001) ?? zoomFactors.at(-1)
      : zoomFactors.findLast(value => value < factor - 0.001) ?? zoomFactors[0];
    page.setZoomFactor(next);
    publish();
  }

  function toggleDevTools() {
    const page = getPage() ?? window.webContents;
    if (page.isDevToolsOpened()) page.closeDevTools();
    else page.openDevTools({ mode: 'detach' });
  }

  function act(action) {
    if (['zoom-in', 'zoom-out', 'zoom-reset'].includes(action)) zoom(action);
    else if (action === 'fullscreen') window.setFullScreen(!window.isFullScreen());
    else if (action === 'exit-fullscreen') window.setFullScreen(false);
    else if (action === 'devtools') toggleDevTools();
    else if (action === 'print') onPrint?.();
    else return false;
    return true;
  }

  function shortcut(event, input) {
    if (input.type !== 'keyDown' || input.alt && !input.meta) return false;
    const key = input.key.toLowerCase();
    const control = input.control || input.meta;
    let action;
    if (control && !input.alt && ['+', '=', 'add', '-', 'subtract', '0'].includes(key)) {
      action = key === '0' ? 'zoom-reset' : ['-', 'subtract'].includes(key) ? 'zoom-out' : 'zoom-in';
    } else if (control && !input.alt && !input.shift && key === 'p') action = 'print';
    else if (!control && !input.shift && key === 'f11') action = 'fullscreen';
    else if (input.control && input.meta && !input.alt && !input.shift && key === 'f') action = 'fullscreen';
    else if ((!control && !input.shift && key === 'f12') ||
      (input.control && input.shift && !input.alt && key === 'i') ||
      (input.meta && input.alt && !input.shift && key === 'i')) action = 'devtools';
    else if (!control && !input.shift && key === 'escape' && window.isFullScreen()) action = 'exit-fullscreen';
    if (!action) return false;
    act(action);
    event.preventDefault();
    return true;
  }

  function observe(page) {
    page.on('zoom-changed', (_event, direction) => {
      if (page === getPage()) zoom(direction === 'in' ? 'zoom-in' : 'zoom-out');
    });
    page.on('devtools-opened', publish);
    page.on('devtools-closed', publish);
  }

  window.on('enter-full-screen', publish);
  window.on('leave-full-screen', publish);
  observe(window.webContents);
  return { state, act, shortcut, observe };
}

module.exports = { createPageControls };
