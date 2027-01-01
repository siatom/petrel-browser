const { t } = require('./i18n');

async function fillChat(prompt) {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  for (let attempt = 0; attempt < 100; attempt++) {
    if (location.origin !== 'https://www.doubao.com' || !location.pathname.startsWith('/chat/')) return false;
    const editor = document.querySelector('textarea[data-testid="chat_input_input"], [data-testid="chat_input_input"][contenteditable="true"], textarea[placeholder], .ProseMirror[contenteditable="true"]');
    if (!editor?.getClientRects().length || editor.disabled || editor.readOnly) {
      await wait(150);
      continue;
    }
    const read = () => (editor.value ?? editor.innerText).trim();
    if (read()) return false;
    editor.focus();
    document.execCommand('insertText', false, prompt);
    await wait(250);
    if (!editor.isConnected || read() !== prompt) return false;
    document.querySelector('[data-testid="chat_input_send_button"]:not(:disabled):not([aria-disabled="true"])')?.click();
    return true;
  }
  return false;
}

async function sendDoubao(page, prompt) {
  if (page.isDestroyed() || !page.getURL().startsWith('https://www.doubao.com/chat/')) return;
  const filled = await page.executeJavaScriptInIsolatedWorld(1001, [
    { code: '(' + fillChat.toString() + ')(' + JSON.stringify(prompt) + ')' },
  ]);
  if (filled || page.isDestroyed()) return;
  const { dialog, clipboard } = require('electron');
  const { response } = await dialog.showMessageBox({
    message: t('doubao.dialog.message'),
    buttons: [t('doubao.dialog.copy'), t('common.cancel')], cancelId: 1,
  });
  if (response === 0) await clipboard.writeText(prompt).catch(() => {});
}

module.exports = { sendDoubao };
