'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { openPasswords, passwordOrigin } = require('../passwords');
const { exportPasswordsCsv, parsePasswordsCsv } = require('../password-csv');
const i18n = require('../i18n');
const { t } = i18n;

function createPasswordController(deps) {
  const {
    app, dialog,
    getWindow, getTabs, getActive, getPanel, getSecurity,
    publish, layout, togglePanel, isTrustedShell,
  } = deps;

  let passwords;
  let passwordStatus = 'loading';
  let passwordMessage = '';
  let passwordOffer;
  let offerTimer;

  function passwordStatusText() {
    return passwordStatus ? t('passwords.status.' + passwordStatus) : '';
  }

  function clearOffer() {
    clearTimeout(offerTimer);
    passwordOffer = null;
  }

  function offerPassword(event, value) {
    if (!getSecurity()?.settings().passwordSavePrompt) return;
    const page = getTabs().get(getActive())?.view?.webContents;
    const frame = event.senderFrame;
    if (getTabs().get(getActive())?.incognito || !passwords || !page || event.sender !== page || frame !== page.mainFrame || getPanel() || !frame) return;
    const origin = passwordOrigin(frame.url);
    const { username, password } = value ?? {};
    if (!origin || typeof username !== 'string' || username.length > 512 || typeof password !== 'string' ||
        !password || password.length > 4096) return;
    const offer = { origin, username, password };
    if (passwords.matches(offer)) return;
    clearOffer();
    passwordOffer = offer;
    offerTimer = setTimeout(() => {
      clearOffer();
      layout();
      publish();
    }, 60000);
    layout();
    publish();
  }

  function passwordAutofillFrame(event) {
    const frame = event.senderFrame;
    if (!passwords || !frame || frame !== event.sender.mainFrame) return null;
    const tab = [...getTabs().values()].find(item => item.view?.webContents === event.sender);
    if (!tab || tab.incognito || !/^https?:\/\//i.test(frame.url || '')) return null;
    return frame;
  }

  function passwordAutofillCandidates(event) {
    if (!getSecurity()?.settings().passwordAutofill) return [];
    const frame = passwordAutofillFrame(event);
    return frame ? passwords.autofillCandidates(frame.url) : [];
  }

  function passwordAutofillCredential(event, id) {
    if (!getSecurity()?.settings().passwordAutofill) return null;
    const frame = passwordAutofillFrame(event);
    return frame && typeof id === 'string' ? passwords.autofillCredential(id, frame.url) : null;
  }

  async function passwordAction(event, action, value) {
    if (!isTrustedShell(event) || !passwords || getPanel() !== 'passwords') return { error: t('passwords.error.unavailable') };
    try {
      if (action === 'read') {
        const password = passwords.read(value);
        return password === undefined ? { error: t('passwords.error.removed') } : { password };
      }
      if (action === 'save') await passwords.save(value ?? {});
      else if (action === 'remove' && typeof value === 'string') await passwords.remove(value);
      passwordMessage = '';
      publish();
      return {};
    } catch (error) {
      return { error: error instanceof Error && !error.code ? error.message : t('passwords.error.saveFailed') };
    }
  }

  async function importPasswordsFromFile() {
    if (!passwords) return;
    try {
      const result = await dialog.showOpenDialog(getWindow(), {
        title: t('passwords.dialog.importTitle'),
        defaultPath: app.getPath('downloads'),
        filters: [{ name: t('passwords.dialog.csvFilter'), extensions: ['csv', 'txt'] }],
        properties: ['openFile'],
      });
      if (result.canceled || !result.filePaths[0]) return;
      const file = result.filePaths[0];
      if ((await fs.promises.stat(file)).size > 16 * 1024 * 1024) throw new Error('password file too large');
      const incoming = parsePasswordsCsv(await fs.promises.readFile(file, 'utf8'));
      passwordStatus = '';
      if (!incoming) {
        passwordMessage = t('passwords.status.importInvalidFormat');
        publish();
        return;
      }
      passwordMessage = t('passwords.status.imported', await passwords.importMany(incoming));
    } catch {
      passwordStatus = '';
      passwordMessage = t('passwords.status.importFailed');
    }
    publish();
  }

  async function exportPasswords() {
    if (!passwords) return;
    try {
      const result = await dialog.showSaveDialog(getWindow(), {
        title: t('passwords.dialog.exportTitle'),
        defaultPath: path.join(app.getPath('downloads'), 'petrel-passwords.csv'),
        filters: [{ name: t('passwords.dialog.csvFilter'), extensions: ['csv'] }],
      });
      if (result.canceled || !result.filePath) return;
      const entries = passwords.exportEntries();
      await fs.promises.writeFile(result.filePath, exportPasswordsCsv(entries), { encoding: 'utf8', mode: 0o600 });
      passwordStatus = '';
      passwordMessage = t('passwords.status.exported', { count: entries.length });
    } catch {
      passwordStatus = '';
      passwordMessage = t('passwords.status.exportFailed');
    }
    publish();
  }

  function handleOfferAction(action) {
    const offer = passwordOffer;
    clearOffer();
    layout();
    publish();
    if (!offer || action !== 'password-accept') return;
    passwords.save(offer).then(() => {
      passwordStatus = 'saved';
      passwordMessage = '';
      publish();
    }).catch(() => {
      passwordStatus = 'saveFailed';
      if (getPanel() !== 'passwords') togglePanel('passwords');
      else publish();
    });
  }

  function init() {
    return openPasswords(path.join(app.getPath('userData'), 'passwords.bin')).then(store => {
      passwords = store;
      passwordStatus = '';
      publish();
    }).catch(() => {
      passwordStatus = 'openFailed';
      publish();
    });
  }

  return {
    init,
    passwordStatusText,
    clearOffer,
    offerPassword,
    passwordAutofillCandidates,
    passwordAutofillCredential,
    passwordAction,
    importPasswordsFromFile,
    exportPasswords,
    handleOfferAction,
    resetMessage() { passwordMessage = ''; },
    get passwords() { return passwords; },
    get passwordOffer() { return passwordOffer; },
    get passwordMessage() { return passwordMessage; },
  };
}

module.exports = { createPasswordController };
