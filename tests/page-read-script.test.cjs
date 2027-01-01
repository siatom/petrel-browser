'use strict';

// read_page / click_element 注入脚本回归测试（纯 Node + 轻量 DOM 夹具）。
// 覆盖：无 href 的 <a>、cursor:pointer 的 li/div 等脚本绑定点击元素能被 read_page 识别并可被 click_element 点击；
// 隐藏元素与普通文本容器不会进入可交互元素列表。

const assert = require('node:assert/strict');
const { readPageScript, clickElementScript, typeTextScript } = require('../src/main/agent-tools.js');

function createFixture() {
  const all = [];

  function makeElement(tag, options = {}) {
    const attrs = new Map(Object.entries(options.attrs || {}));
    const el = {
      nodeType: 1,
      tagName: String(tag).toUpperCase(),
      __text: options.text || '',
      __visible: options.visible !== false,
      __cursor: options.cursor || 'auto',
      __clicked: 0,
      __focused: 0,
      __scrolled: 0,
      __index: all.length,
      disabled: false,
      value: options.value || '',
      type: options.type || '',
      parentElement: null,
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
      setAttribute(name, value) { attrs.set(name, String(value)); },
      removeAttribute(name) { attrs.delete(name); },
      getBoundingClientRect() {
        return el.__visible ? { width: 120, height: 24, top: 0, left: 0 } : { width: 0, height: 0, top: 0, left: 0 };
      },
      querySelector() { return null; },
      compareDocumentPosition(other) {
        if (other.__index > el.__index) return 4;
        if (other.__index < el.__index) return 2;
        return 0;
      },
      scrollIntoView() { el.__scrolled += 1; },
      focus() { el.__focused += 1; },
      click() { el.__clicked += 1; },
      dispatchEvent() { return true; },
    };
    Object.defineProperty(el, 'innerText', { get: () => (el.__visible ? el.__text : ''), configurable: true });
    Object.defineProperty(el, 'textContent', { get: () => el.__text, configurable: true });
    all.push(el);
    return el;
  }

  const navAnchor = makeElement('a', { text: '城市空气质量预报', cursor: 'pointer' });
  const cityItem = makeElement('li', { text: '北京市', cursor: 'pointer' });
  const mapDiv = makeElement('div', { text: '首页地图数据', cursor: 'auto' });
  const hiddenAnchor = makeElement('a', { text: '隐藏菜单', visible: false, cursor: 'pointer' });
  const submitButton = makeElement('button', { text: '查询', cursor: 'auto' });
  const input = makeElement('input', { attrs: { type: 'text', placeholder: '搜索' }, cursor: 'text' });

  const explicitNodes = [navAnchor, submitButton, input];
  const root = {
    innerText: '首页 城市空气质量预报 北京市 首页地图数据 查询',
    querySelectorAll(selector) {
      if (selector === '[data-petrel-agent-ref]') return all.filter(el => el.getAttribute('data-petrel-agent-ref'));
      return explicitNodes;
    },
    getElementsByTagName(tag) {
      return tag === '*' ? all : [];
    },
  };
  const document = {
    body: root,
    querySelector(selector) {
      if (selector.startsWith('[data-petrel-agent-ref="')) {
        const ref = selector.slice('[data-petrel-agent-ref="'.length, -2);
        return all.find(el => el.getAttribute('data-petrel-agent-ref') === ref) || null;
      }
      if (selector === '#container') return root;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === '[data-petrel-agent-ref]') return all.filter(el => el.getAttribute('data-petrel-agent-ref'));
      return [];
    },
  };
  const getComputedStyle = el => ({
    visibility: el.__visible ? 'visible' : 'hidden',
    display: 'block',
    opacity: '1',
    cursor: el.__cursor,
  });
  return { document, getComputedStyle, elements: { navAnchor, cityItem, mapDiv, hiddenAnchor, submitButton, input } };
}

function testReadAndClick() {
  const fixture = createFixture();
  const prevDocument = global.document;
  const prevGetComputedStyle = global.getComputedStyle;
  const prevLocation = global.location;
  const prevInput = global.HTMLInputElement;
  const prevTextArea = global.HTMLTextAreaElement;
  global.document = fixture.document;
  global.getComputedStyle = fixture.getComputedStyle;
  global.location = { href: 'https://air.cnemc.cn:18014/' };
  global.HTMLInputElement = { prototype: {} };
  global.HTMLTextAreaElement = { prototype: {} };
  try {
    const result = readPageScript({});
    assert.ok(Array.isArray(result.elements), '应返回 elements 数组');
    const labels = result.elements.map(item => item.text);
    assert.ok(labels.includes('城市空气质量预报'), '无 href 的菜单链接应可识别');
    assert.ok(labels.includes('北京市'), 'cursor:pointer 的 li 应可识别');
    assert.ok(labels.includes('查询'), '按钮应可识别');
    assert.ok(!labels.includes('隐藏菜单'), '隐藏元素不应进入列表');
    assert.ok(!labels.includes('首页地图数据'), '普通文本容器不应进入列表');

    const navItem = result.elements.find(item => item.text === '城市空气质量预报');
    const cityItem = result.elements.find(item => item.text === '北京市');
    assert.ok(navItem.href === undefined, '无 href 链接不应伪造 href');
    assert.ok(cityItem.ref, 'cursor:pointer 元素应分配 ref');

    const clickedNav = clickElementScript({ ref: navItem.ref });
    assert.equal(clickedNav.ok, true, '点击无 href 链接应成功');
    assert.equal(fixture.elements.navAnchor.__clicked, 1, '应触发导航链接点击');

    const clickedCity = clickElementScript({ ref: cityItem.ref });
    assert.equal(clickedCity.ok, true, '点击 cursor:pointer 的 li 应成功');
    assert.equal(fixture.elements.cityItem.__clicked, 1, '应触发 li 点击');

    const typed = typeTextScript({ ref: result.elements.find(item => item.tag === 'input').ref, text: '北京' });
    assert.equal(typed.ok, true, '文本输入应成功');
    assert.equal(fixture.elements.input.value, '北京');
  } finally {
    if (prevDocument === undefined) delete global.document; else global.document = prevDocument;
    if (prevGetComputedStyle === undefined) delete global.getComputedStyle; else global.getComputedStyle = prevGetComputedStyle;
    if (prevLocation === undefined) delete global.location; else global.location = prevLocation;
    if (prevInput === undefined) delete global.HTMLInputElement; else global.HTMLInputElement = prevInput;
    if (prevTextArea === undefined) delete global.HTMLTextAreaElement; else global.HTMLTextAreaElement = prevTextArea;
  }
}

testReadAndClick();
console.log('[ok] read_page / click_element 可点击元素识别回归测试通过');
