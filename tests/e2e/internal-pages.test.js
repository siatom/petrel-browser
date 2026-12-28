const assert = require('node:assert/strict');
const { webContents } = require('electron');

async function checkInternalPages({ ui, window, until, origin, chooseTool, buildTabMenu }) {
  const evaluate = code => ui.executeJavaScript(code);
  const current = () => evaluate('Number(document.querySelector(".tab.active").dataset.tabId)');
  const openAddress = async address => {
    await evaluate(`(() => {
      const input = document.querySelector('#address');
      input.value = ${JSON.stringify(address)};
      document.querySelector('#address-form').requestSubmit();
    })()`);
  };
  const pages = [
    ['passwords', '密码', '#password-panel', '#dismiss-passwords'],
    ['bookmarks', '书签', '#bookmark-panel', '#dismiss-bookmarks'],
    ['ai', 'AI', '#ai-panel', '#dismiss-ai'],
    ['translation', '翻译', '#translation-panel', '#dismiss-translation'],
    ['history', '历史记录', '#history-panel', '#dismiss-history'],
    ['downloads', '下载', '#download-panel', '#dismiss'],
  ];
  const original = await current();
  for (const [name, title, selector, dismiss] of pages) {
    const address = 'petrel://' + name;
    await openAddress(address);
    await until(() => evaluate(`!document.querySelector(${JSON.stringify(selector)}).hidden && document.querySelector('#address').value === ${JSON.stringify(address)}`));
    assert.equal(await current(), original);
    assert.equal(await evaluate('document.querySelector(".tab.active .tab-title span").textContent'), title);
    assert.equal(await evaluate('document.querySelector("#bookmark-toggle").disabled'), true);
    await evaluate('document.querySelector("#new").click()');
    await until(async () => await current() !== original);
    await evaluate(`window.browser.act('select', ${original})`);
    await until(() => evaluate(`!document.querySelector(${JSON.stringify(selector)}).hidden && document.querySelector('#address').value === ${JSON.stringify(address)}`));
    await evaluate(`document.querySelector(${JSON.stringify(dismiss)}).click()`);
    await until(() => evaluate(`document.querySelector(${JSON.stringify(selector)}).hidden && document.querySelector('#address').value === ${JSON.stringify(origin + '/')}`));
    chooseTool(name);
    await until(() => evaluate(`document.querySelector('#address').value === ${JSON.stringify(address)}`));
    await evaluate(`document.querySelector(${JSON.stringify(dismiss)}).click()`);
    await until(() => evaluate(`document.querySelector(${JSON.stringify(selector)}).hidden`));
  }
  await openAddress('PeTrEl://TRANSLATION/');
  await until(() => evaluate('!document.querySelector("#translation-panel").hidden && document.querySelector("#address").value === "petrel://translation"'));
  const menu = buildTabMenu(original);
  menu.getMenuItemById('tab-duplicate').click({}, window, ui);
  await until(async () => await current() !== original);
  assert.equal(await evaluate('document.querySelector("#address").value'), 'petrel://translation');
  assert.equal(await evaluate('document.querySelector("#translation-panel").hidden'), false);
  const duplicate = await current();
  await evaluate('document.querySelector("#dismiss-translation").click()');
  await until(() => evaluate('!document.querySelector("#home").hidden'));
  assert.equal(window.contentView.children.some(view => view.getVisible()), false);
  await evaluate(`window.browser.act('close', ${duplicate})`);
  await evaluate(`window.browser.act('select', ${original})`);
  for (const address of ['petrel://unknown', 'petrel://passwords/other', 'petrel://user@passwords']) {
    await openAddress(address);
    await until(() => evaluate(`!document.querySelector('#error').hidden && document.querySelector('#failed-url').textContent === ${JSON.stringify(address)}`));
  }
  await openAddress(origin + '/');
  await until(() => evaluate(`document.querySelector('#address').value === ${JSON.stringify(origin + '/')} && document.querySelector('#error').hidden`));
  window.focus();
  ui.focus();
  ui.sendInputEvent({ type: 'keyDown', keyCode: 'Y', modifiers: ['control', 'shift'] });
  ui.sendInputEvent({ type: 'keyUp', keyCode: 'Y', modifiers: ['control', 'shift'] });
  await until(() => evaluate('!document.querySelector("#translation-panel").hidden && document.querySelector("#address").value === "petrel://translation"'));
  ui.sendInputEvent({ type: 'keyDown', keyCode: 'Y', modifiers: ['control', 'shift'] });
  ui.sendInputEvent({ type: 'keyUp', keyCode: 'Y', modifiers: ['control', 'shift'] });
  await until(() => evaluate('document.querySelector("#translation-panel").hidden'));
  const page = webContents.getAllWebContents().find(contents => contents !== ui && contents.getURL() === origin + '/');
  page.focus();
  page.sendInputEvent({ type: 'keyDown', keyCode: 'Y', modifiers: ['control', 'shift'] });
  page.sendInputEvent({ type: 'keyUp', keyCode: 'Y', modifiers: ['control', 'shift'] });
  await until(() => evaluate('!document.querySelector("#translation-panel").hidden'));
  await evaluate('document.querySelector("#dismiss-translation").click()');
  await until(() => evaluate('document.querySelector("#translation-panel").hidden'));
  console.log('通过 petrel:// 内置地址、菜单地址、标签页切换、复制、无效地址及翻译快捷键验证');
}

module.exports = { checkInternalPages };
