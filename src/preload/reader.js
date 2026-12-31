const { ipcRenderer } = require('electron');

if (process.isMainFrame && ['http:', 'https:'].includes(location.protocol)) {
  let i18nMessages = null;
  function resetI18nMessages() { i18nMessages = null; }
  function t(key, vars) {
    if (!i18nMessages) {
      try { i18nMessages = ipcRenderer.sendSync('i18n:sync') || {}; } catch { i18nMessages = {}; }
    }
    let text = i18nMessages[key] ?? key;
    if (vars) text = text.replace(/\{(\w+)\}/g, (match, name) => (vars[name] === undefined ? match : String(vars[name])));
    return text;
  }
  let active = false;
  let view = null;
  let fontSize = 18;
  let theme = 'light';
  let wide = false;
  let fontKey = 'yahei';
  let lineHeightKey = 'normal';

  const FONT_OPTIONS = [
    { id: 'yahei', labelKey: 'reader.font.yahei', stack: '"Microsoft YaHei", "Microsoft YaHei UI", "PingFang SC", "Noto Sans SC", sans-serif' },
    { id: 'songti', labelKey: 'reader.font.songti', stack: 'Georgia, "Noto Serif SC", "Songti SC", "SimSun", "Microsoft YaHei UI", serif' },
    { id: 'heiti', labelKey: 'reader.font.heiti', stack: '"SimHei", "Heiti SC", "STHeiti", "Noto Sans SC", "Microsoft YaHei", sans-serif' },
    { id: 'kaiti', labelKey: 'reader.font.kaiti', stack: '"KaiTi", "STKaiti", "Kaiti SC", "Noto Serif SC", "Microsoft YaHei UI", serif' },
    { id: 'fangsong', labelKey: 'reader.font.fangsong', stack: '"FangSong", "STFangsong", "Noto Serif SC", "Microsoft YaHei UI", serif' },
  ];
  const LINE_HEIGHT_OPTIONS = [
    { id: 'normal', labelKey: 'reader.lineHeight.normal', value: 1.9, lines: [4, 9.3, 14.7, 20] },
    { id: 'loose', labelKey: 'reader.lineHeight.loose', value: 2.3, lines: [4, 12, 20] },
    { id: 'tight', labelKey: 'reader.lineHeight.tight', value: 1.55, lines: [4, 8, 12, 16, 20] },
  ];

  const NOISE_SELECTOR = [
    'script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe', 'object', 'embed',
    'video', 'audio', 'nav', 'aside', 'footer', 'header', 'form', 'button', 'input', 'select',
    'textarea', '[hidden]', '[aria-hidden="true"]', '[role="navigation"]', '[role="complementary"]',
    '[role="contentinfo"]', '[role="banner"]', '[role="search"]', '[role="dialog"]',
  ].join(', ');
  const NOISE_TAGS = new Set(NOISE_SELECTOR.split(',').map(part => part.trim()).filter(part => /^[a-z]+$/.test(part)));
  const PROBE_NOISE_SELECTOR = [
    'script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe', 'object', 'embed',
    'video', 'audio', 'nav', 'aside', 'footer', 'header', 'form', 'button', 'input', 'select',
    'textarea', '[hidden]', '[aria-hidden="true"]', '[role="navigation"]', '[role="complementary"]',
    '[role="contentinfo"]', '[role="banner"]', '[role="search"]', '[role="dialog"]',
  ].join(', ');
  const ALLOWED_TAGS = new Set([
    'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code',
    'em', 'strong', 'b', 'i', 'u', 's', 'del', 'ins', 'mark', 'sub', 'sup', 'small', 'figure',
    'figcaption', 'img', 'a', 'hr', 'br', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
    'caption', 'dl', 'dt', 'dd', 'span', 'kbd', 'samp', 'var', 'abbr', 'cite', 'q', 'time',
  ]);
  const INLINE_TAGS = new Set([
    'a', 'span', 'strong', 'b', 'em', 'i', 'code', 'small', 'mark', 'sub', 'sup', 'u', 's',
    'del', 'ins', 'abbr', 'cite', 'q', 'time', 'kbd', 'samp', 'var',
  ]);
  const ALLOWED_ATTRIBUTES = {
    a: ['title', 'hreflang'],
    img: ['alt', 'title'],
    td: ['colspan', 'rowspan'],
    th: ['colspan', 'rowspan', 'scope'],
    ol: ['start', 'reversed'],
    li: ['value'],
    blockquote: ['cite'],
    q: ['cite'],
    time: ['datetime'],
    del: ['datetime'],
    ins: ['datetime'],
    abbr: ['title'],
  };
  const NEGATIVE_HINT = /(?:^|[\s_-])(?:ads?|advert\w*|banner|breadcrumb\w*|comment\w*|disqus|footer|header|sidebar|menu|nav(?:igation)?|related|recommend\w*|share|sharing|social|promo\w*|sponsor\w*|newsletter|subscribe\w*|cookie\w*|popup|modal|toolbar|widget|pagination|pager|login|signup|entry-meta|post-meta)(?:$|[\s_-])/i;
  const POSITIVE_HINT = /article|content|post|entry|main|story|prose|markdown|rich_media|text|blog|news|detail|body/i;
  const BLOCK_TAGS = /^(?:p|h[1-6]|ul|ol|blockquote|pre|table|figure|div|section|article|main|img|hr)$/;

  function readerStyle() {
    return `
html[data-petrel-reader],
html[data-petrel-reader] body { overflow: hidden !important; background: #fbfaf6 !important; }
html[data-petrel-reader] body {
  display: block !important; width: 100% !important; height: 100% !important; min-height: 0 !important;
  margin: 0 !important; padding: 0 !important; box-sizing: border-box !important;
  transform: none !important; filter: none !important; perspective: none !important; contain: none !important;
}
html[data-petrel-reader] body > :not(#petrel-reader-root) { display: none !important; }
html[data-petrel-reader] body::before, html[data-petrel-reader] body::after,
html[data-petrel-reader]::before, html[data-petrel-reader]::after { display: none !important; }
#petrel-reader-root {
  all: initial !important;
  position: fixed !important; inset: 0 !important; z-index: 2147483647 !important;
  display: block !important; width: 100% !important; height: 100% !important;
  overflow-y: auto !important; overflow-x: hidden !important;
  background: var(--reader-bg) !important; color: var(--reader-text) !important;
  font-family: "Segoe UI", "Microsoft YaHei UI", "PingFang SC", "Noto Sans SC", "Noto Sans CJK SC", system-ui, sans-serif;
  font-size: 16px; line-height: 1.6; text-align: start; text-rendering: optimizeLegibility;
  -webkit-font-smoothing: antialiased; overscroll-behavior: contain; scroll-behavior: smooth;
}
#petrel-reader-root[data-reader-theme="light"] {
  --reader-bg: #fbfaf6; --reader-surface: rgba(251, 250, 246, .88); --reader-text: #242b25;
  --reader-muted: #6b756b; --reader-line: #e3e0d4; --reader-accent: #2d6a4f;
  --reader-code-bg: #f0eee4; --reader-quote-bg: #f4f2e9; --reader-quote-text: #3c4a3f;
  --reader-hover: rgba(45, 106, 79, .09); --reader-hover-strong: rgba(45, 106, 79, .16);
  --reader-focus: #2d6a4f; color-scheme: light;
}
#petrel-reader-root[data-reader-theme="sepia"] {
  --reader-bg: #f4ecd8; --reader-surface: rgba(244, 236, 216, .9); --reader-text: #3a3122;
  --reader-muted: #7a6c52; --reader-line: #e2d5b8; --reader-accent: #8a5a1f;
  --reader-code-bg: #ece1c8; --reader-quote-bg: #eee3cc; --reader-quote-text: #4a3f2c;
  --reader-hover: rgba(138, 90, 31, .1); --reader-hover-strong: rgba(138, 90, 31, .17);
  --reader-focus: #8a5a1f; color-scheme: light;
}
#petrel-reader-root[data-reader-theme="green"] {
  --reader-bg: #e9f2e6; --reader-surface: rgba(233, 242, 230, .9); --reader-text: #223328;
  --reader-muted: #667a69; --reader-line: #cbdcc9; --reader-accent: #2f6b45;
  --reader-code-bg: #dfeadb; --reader-quote-bg: #dfeadd; --reader-quote-text: #33493a;
  --reader-hover: rgba(47, 107, 69, .1); --reader-hover-strong: rgba(47, 107, 69, .17);
  --reader-focus: #2f6b45; color-scheme: light;
}
#petrel-reader-root[data-reader-theme="dark"] {
  --reader-bg: #1b211d; --reader-surface: rgba(27, 33, 29, .88); --reader-text: #e3e9e1;
  --reader-muted: #9dab9f; --reader-line: #334038; --reader-accent: #9cc7a9;
  --reader-code-bg: #242d27; --reader-quote-bg: #232c26; --reader-quote-text: #c8d4c9;
  --reader-hover: rgba(156, 199, 169, .1); --reader-hover-strong: rgba(156, 199, 169, .17);
  --reader-focus: #9cc7a9; color-scheme: dark;
}
#petrel-reader-root *, #petrel-reader-root *::before, #petrel-reader-root *::after { box-sizing: border-box; }
#petrel-reader-root { --reader-width: 720px; }
#petrel-reader-root[data-reader-width="wide"] { --reader-width: 1040px; }
#petrel-reader-root .petrel-reader-bar {
  position: sticky; top: 0; z-index: 2; display: flex; align-items: center; gap: 14px;
  min-height: 52px; padding: 9px max(22px, calc((100% - var(--reader-width) - 60px) / 2));
  background: var(--reader-surface); border-bottom: 1px solid var(--reader-line);
  -webkit-backdrop-filter: blur(14px) saturate(1.2); backdrop-filter: blur(14px) saturate(1.2);
}
#petrel-reader-root .petrel-reader-brand {
  display: flex; align-items: center; gap: 8px; flex: none; color: var(--reader-accent);
  font-size: 13px; font-weight: 650; letter-spacing: .02em;
}
#petrel-reader-root .petrel-reader-brand svg {
  width: 17px; height: 17px; fill: none; stroke: currentColor; stroke-width: 2;
  stroke-linecap: round; stroke-linejoin: round;
}
#petrel-reader-root .petrel-reader-meta {
  flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--reader-muted); font-size: 12px;
}
#petrel-reader-root .petrel-reader-actions { display: flex; align-items: center; gap: 4px; flex: none; }
#petrel-reader-root .petrel-reader-btn {
  display: inline-grid; place-items: center; width: 32px; height: 32px; padding: 0;
  border: 0; border-radius: 8px; background: transparent; color: var(--reader-muted);
  font: 600 13px/1 "Segoe UI", "Microsoft YaHei UI", "PingFang SC", "Noto Sans SC", "Noto Sans CJK SC", sans-serif; cursor: pointer;
  transition: background-color .15s, color .15s;
}
#petrel-reader-root .petrel-reader-btn:hover { background: var(--reader-hover); color: var(--reader-text); }
#petrel-reader-root .petrel-reader-btn:focus-visible { outline: 2px solid var(--reader-focus); outline-offset: 1px; }
#petrel-reader-root .petrel-reader-btn svg {
  width: 17px; height: 17px; fill: none; stroke: currentColor; stroke-width: 2;
  stroke-linecap: round; stroke-linejoin: round;
}
#petrel-reader-root .petrel-reader-close { margin-left: 4px; color: var(--reader-text); }
#petrel-reader-root .petrel-reader-close:hover { background: var(--reader-hover-strong); }
#petrel-reader-root .petrel-reader-menu-wrap { position: relative; display: inline-flex; }
#petrel-reader-root .petrel-reader-menu {
  position: absolute; top: calc(100% + 7px); right: 0; z-index: 5; min-width: 164px; padding: 5px;
  display: none; border: 1px solid var(--reader-line); border-radius: 10px; background: var(--reader-bg);
  box-shadow: 0 10px 28px rgba(0, 0, 0, .16);
}
#petrel-reader-root .petrel-reader-menu-wrap.is-open .petrel-reader-menu { display: grid; gap: 2px; }
#petrel-reader-root .petrel-reader-menu-option {
  display: flex; align-items: center; gap: 8px; width: 100%; padding: 8px 10px; border: 0;
  border-radius: 7px; background: transparent; color: var(--reader-text); font-size: 14px;
  line-height: 1.35; text-align: start; white-space: nowrap; cursor: pointer;
}
#petrel-reader-root .petrel-reader-menu-option:hover { background: var(--reader-hover); }
#petrel-reader-root .petrel-reader-menu-option:focus-visible { outline: 2px solid var(--reader-focus); outline-offset: -2px; }
#petrel-reader-root .petrel-reader-menu-option.is-selected { color: var(--reader-accent); font-weight: 600; }
#petrel-reader-root .petrel-reader-menu-option .menu-icon {
  width: 17px; height: 17px; flex: none; fill: none; stroke: currentColor; stroke-width: 2;
  stroke-linecap: round; stroke-linejoin: round;
}
#petrel-reader-root .petrel-reader-menu-option .menu-check {
  width: 17px; height: 17px; margin-left: auto; opacity: 0; flex: none;
  fill: none; stroke: currentColor; stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round;
}
#petrel-reader-root .petrel-reader-menu-option.is-selected .menu-check { opacity: 1; }
#petrel-reader-root .petrel-reader-article {
  width: min(var(--reader-width), calc(100% - 48px)); margin: 0 auto; padding: 54px 0 110px;
  color: var(--reader-text);
  font-family: var(--reader-font, "Microsoft YaHei", "Microsoft YaHei UI", "PingFang SC", "Noto Sans SC", sans-serif);
  font-size: var(--reader-font-size, 18px); line-height: var(--reader-line-height, 1.9); letter-spacing: .01em;
  overflow-wrap: break-word; word-break: break-word;
}
#petrel-reader-root .petrel-reader-article .petrel-reader-title {
  margin: 0 0 .62em; font-family: "Segoe UI", "Microsoft YaHei UI", "PingFang SC", "Noto Sans SC", "Noto Sans CJK SC", sans-serif;
  font-size: 2.1em; line-height: 1.28; font-weight: 700; letter-spacing: -.02em;
}
#petrel-reader-root .petrel-reader-article p { margin: 0 0 1.15em; }
#petrel-reader-root .petrel-reader-article h1,
#petrel-reader-root .petrel-reader-article h2,
#petrel-reader-root .petrel-reader-article h3,
#petrel-reader-root .petrel-reader-article h4,
#petrel-reader-root .petrel-reader-article h5,
#petrel-reader-root .petrel-reader-article h6 {
  margin: 1.75em 0 .65em; font-family: var(--reader-font, "Segoe UI", "Microsoft YaHei UI", "PingFang SC", "Noto Sans SC", "Noto Sans CJK SC", sans-serif);
  line-height: 1.35; font-weight: 700; letter-spacing: -.01em;
}
#petrel-reader-root .petrel-reader-article h1.petrel-reader-title + h1,
#petrel-reader-root .petrel-reader-article .petrel-reader-title + h2 { margin-top: 0; }
#petrel-reader-root .petrel-reader-article h1 { font-size: 1.72em; }
#petrel-reader-root .petrel-reader-article h2 { font-size: 1.42em; }
#petrel-reader-root .petrel-reader-article h3 { font-size: 1.2em; }
#petrel-reader-root .petrel-reader-article h4 { font-size: 1.08em; }
#petrel-reader-root .petrel-reader-article h5,
#petrel-reader-root .petrel-reader-article h6 { font-size: 1em; }
#petrel-reader-root .petrel-reader-article a {
  color: var(--reader-accent); text-decoration: underline;
  text-decoration-color: color-mix(in srgb, var(--reader-accent) 42%, transparent); text-underline-offset: .18em;
}
#petrel-reader-root .petrel-reader-article a:hover { text-decoration-color: currentColor; }
#petrel-reader-root .petrel-reader-article ul,
#petrel-reader-root .petrel-reader-article ol { margin: 0 0 1.15em; padding-inline-start: 1.55em; }
#petrel-reader-root .petrel-reader-article li { margin: .35em 0; }
#petrel-reader-root .petrel-reader-article li > p { margin: .35em 0; }
#petrel-reader-root .petrel-reader-article blockquote {
  margin: 1.4em 0; padding: .85em 1.2em; border-inline-start: 3px solid var(--reader-accent);
  border-radius: 0 8px 8px 0; background: var(--reader-quote-bg); color: var(--reader-quote-text);
}
#petrel-reader-root .petrel-reader-article pre {
  margin: 1.4em 0; padding: 1em 1.2em; overflow-x: auto; border: 1px solid var(--reader-line);
  border-radius: 10px; background: var(--reader-code-bg);
  font: .84em/1.65 "Cascadia Code", "Consolas", "Courier New", monospace;
}
#petrel-reader-root .petrel-reader-article :not(pre) > code {
  padding: .12em .35em; border-radius: 4px; background: var(--reader-code-bg);
  font: .88em/1.5 "Cascadia Code", "Consolas", "Courier New", monospace;
}
#petrel-reader-root .petrel-reader-article figure { margin: 1.8em 0; }
#petrel-reader-root .petrel-reader-article img {
  display: block; max-width: 100%; height: auto; margin: 0 auto; border-radius: 8px;
}
#petrel-reader-root .petrel-reader-article figcaption {
  margin-top: .65em; color: var(--reader-muted); text-align: center;
  font: 13px/1.6 "Segoe UI", "Microsoft YaHei UI", "PingFang SC", "Noto Sans SC", "Noto Sans CJK SC", sans-serif;
}
#petrel-reader-root .petrel-reader-article hr { height: 1px; margin: 2.2em 0; border: 0; background: var(--reader-line); }
#petrel-reader-root .petrel-reader-article table {
  width: 100%; margin: 1.5em 0; border-collapse: collapse; font-size: .9em;
  font-family: var(--reader-font, "Segoe UI", "Microsoft YaHei UI", "PingFang SC", "Noto Sans SC", "Noto Sans CJK SC", sans-serif);
}
#petrel-reader-root .petrel-reader-article th,
#petrel-reader-root .petrel-reader-article td { padding: .55em .75em; border: 1px solid var(--reader-line); text-align: start; }
#petrel-reader-root .petrel-reader-article th { background: var(--reader-quote-bg); font-weight: 600; }
@media (max-width: 640px) {
  #petrel-reader-root .petrel-reader-bar { padding: 8px 14px; gap: 8px; }
  #petrel-reader-root .petrel-reader-brand span { display: none; }
  #petrel-reader-root .petrel-reader-article { width: min(var(--reader-width), calc(100% - 32px)); padding-top: 34px; }
}
@media print {
  html[data-petrel-reader],
  html[data-petrel-reader] body { height: auto !important; overflow: visible !important; background: #fff !important; }
  #petrel-reader-root {
    position: static !important; height: auto !important; overflow: visible !important;
    background: #fff !important;
    --reader-bg: #fff !important; --reader-text: #1b1b1b !important; --reader-muted: #555 !important;
    --reader-line: #d8d8d8 !important; --reader-accent: #1f5c3f !important;
    --reader-code-bg: #f4f4f4 !important; --reader-quote-bg: #f6f6f6 !important; --reader-quote-text: #333 !important;
  }
  #petrel-reader-root .petrel-reader-bar,
  #petrel-reader-root .petrel-reader-menu { display: none !important; }
  #petrel-reader-root .petrel-reader-article {
    width: auto !important; max-width: none !important; margin: 0 !important; padding: 0 !important;
  }
  #petrel-reader-root .petrel-reader-article pre { overflow: visible !important; }
}
`;
  }

  function normalize(value) {
    return (value || '').replace(/\s+/g, ' ').trim();
  }

  function textLength(element) {
    return normalize(element?.textContent).length;
  }

  function linkDensity(element) {
    const total = textLength(element);
    if (!total) return 0;
    let links = 0;
    for (const link of element.querySelectorAll('a')) links += textLength(link);
    return Math.min(1, links / total);
  }

  function tagWeight(element) {
    const tag = element.tagName.toLowerCase();
    if (tag === 'article') return 1.55;
    if (tag === 'main') return 1.35;
    if (tag === 'section') return 1.1;
    if (tag === 'div') return 1;
    if (tag === 'td' || tag === 'table') return 0.8;
    if (tag === 'body') return 0.45;
    return 1;
  }

  function hintOf(element) {
    return (element.getAttribute('class') || '') + ' ' + (element.id || '');
  }

  function isContainer(element) {
    return /^(?:article|main|section|div|td|table|body|ul|ol|dl|blockquote|figure)$/.test(element.tagName.toLowerCase());
  }

  function chooseCandidate(root) {
    const scores = new Map();
    const addScore = (element, value) => {
      if (!element || element.nodeType !== 1) return;
      scores.set(element, (scores.get(element) || 0) + value);
    };
    const blocks = root.querySelectorAll('p, pre, blockquote, li, td, dd, div');
    for (const block of blocks) {
      if (block.matches('div') && block.querySelector('p, pre, blockquote, li, td, dd, div')) continue;
      const text = normalize(block.textContent);
      if (text.length < 20) continue;
      const density = linkDensity(block);
      if (density > 0.5) continue;
      const punctuation = (text.match(/[，,。.；;！!？?、：:]/g) || []).length;
      const score = 1 + Math.min(text.length / 90, 3) + Math.min(punctuation, 12) * 0.3;
      let node = block.parentElement;
      let weight = 1;
      for (let depth = 0; depth < 4 && node; depth++) {
        addScore(node, score * weight * (1 - density * 0.5));
        node = node.parentElement;
        weight *= 0.5;
      }
    }
    let best = null;
    let bestScore = 0;
    for (const [element, base] of scores) {
      if (!isContainer(element)) continue;
      const hint = hintOf(element);
      let adjustment = 0;
      if (POSITIVE_HINT.test(hint)) adjustment += 1.5;
      if (NEGATIVE_HINT.test(hint)) adjustment -= 3;
      const total = (base * tagWeight(element) + adjustment) * (1 - Math.min(linkDensity(element), 0.75));
      if (total > bestScore) {
        bestScore = total;
        best = element;
      }
    }
    if (best && textLength(best) >= 40) return best;

    let fallback = null;
    let fallbackValue = 0;
    for (const element of root.querySelectorAll('article, main, section, div, td')) {
      const length = textLength(element);
      if (length < 40) continue;
      const density = linkDensity(element);
      if (density > 0.65) continue;
      const value = length * (1 - density) * tagWeight(element);
      if (value > fallbackValue) {
        fallbackValue = value;
        fallback = element;
      }
    }
    if (fallback) return fallback;
    return textLength(root) >= 20 ? root : null;
  }

  function extractTitle() {
    const articleHeading = document.querySelector('article h1, main h1, [role="main"] h1');
    const og = document.querySelector('meta[property="og:title"], meta[name="twitter:title"]');
    return normalize(articleHeading?.textContent) ||
      normalize(og?.getAttribute('content')) ||
      normalize(document.title) ||
      normalize(document.querySelector('h1')?.textContent);
  }

  function safeUrl(value) {
    const raw = (value || '').trim();
    if (!raw || raw.startsWith('#')) return '';
    try {
      const resolved = new URL(raw, document.baseURI || location.href);
      if (['http:', 'https:', 'mailto:'].includes(resolved.protocol)) return resolved.href;
    } catch {}
    return '';
  }

  function imageUrl(element) {
    const candidates = ['src', 'data-src', 'data-original', 'data-lazy-src', 'data-url'];
    for (const name of candidates) {
      const raw = (element.getAttribute(name) || '').trim();
      if (!raw || raw.startsWith('data:image/gif')) continue;
      try {
        const resolved = new URL(raw, document.baseURI || location.href);
        if (['http:', 'https:'].includes(resolved.protocol) ||
            (resolved.protocol === 'data:' && /^data:image\/(?:png|jpe?g|webp|avif|gif|svg\+xml)/i.test(raw) && resolved.href.length < 4 * 1024 * 1024)) {
          return resolved.href;
        }
      } catch {}
    }
    const srcset = element.getAttribute('srcset') || element.getAttribute('data-srcset');
    if (srcset) {
      const first = srcset.split(',')[0]?.trim().split(/\s+/)[0];
      return safeUrl(first);
    }
    return '';
  }

  function buildContent(candidate, title) {
    const fragment = document.createDocumentFragment();
    const titleKey = normalize(title);
    let removedTitle = false;

    function isNoise(element) {
      const tag = element.tagName.toLowerCase();
      if (NOISE_TAGS.has(tag)) return true;
      if (element.hasAttribute('hidden') || element.getAttribute('aria-hidden') === 'true') return true;
      const role = (element.getAttribute('role') || '').toLowerCase();
      if (['navigation', 'complementary', 'contentinfo', 'banner', 'search', 'dialog', 'menu', 'menubar', 'toolbar', 'button'].includes(role)) return true;
      const hint = hintOf(element);
      return NEGATIVE_HINT.test(hint) && !POSITIVE_HINT.test(hint) && !element.querySelector('article, main');
    }

    function copyAttributes(source, target, tag) {
      for (const name of ALLOWED_ATTRIBUTES[tag] || []) {
        const value = source.getAttribute(name);
        if (value !== null) target.setAttribute(name, value.slice(0, 2048));
      }
    }

    function addImage(source, parent) {
      const width = Number(source.getAttribute('width'));
      const height = Number(source.getAttribute('height'));
      if ((Number.isFinite(width) && width > 0 && width <= 32) ||
          (Number.isFinite(height) && height > 0 && height <= 32)) return;
      const url = imageUrl(source);
      if (!url) return;
      const image = document.createElement('img');
      image.src = url;
      image.alt = source.getAttribute('alt') || '';
      image.loading = 'lazy';
      image.decoding = 'async';
      const titleText = source.getAttribute('title');
      if (titleText) image.title = titleText;
      parent.appendChild(image);
    }

    function build(source, parent) {
      for (const node of Array.from(source.childNodes)) {
        if (node.nodeType === 3) {
          const text = node.nodeValue?.replace(/\u00a0/g, ' ');
          if (text) parent.appendChild(document.createTextNode(text));
          continue;
        }
        if (node.nodeType !== 1) continue;
        const element = node;
        if (isNoise(element)) continue;
        const tag = element.tagName.toLowerCase();
        if (tag === 'img') {
          addImage(element, parent);
          continue;
        }
        if (tag === 'a') {
          const href = safeUrl(element.getAttribute('href'));
          const target = href ? document.createElement('a') : document.createElement('span');
          if (href) {
            target.href = href;
            target.rel = 'noopener noreferrer';
          }
          copyAttributes(element, target, 'a');
          build(element, target);
          if (normalize(target.textContent) || target.querySelector('img')) parent.appendChild(target);
          continue;
        }
        if (ALLOWED_TAGS.has(tag)) {
          if (tag === 'h1' && titleKey && !removedTitle && normalize(element.textContent) === titleKey) {
            removedTitle = true;
            continue;
          }
          const output = document.createElement(tag);
          copyAttributes(element, output, tag);
          build(element, output);
          if (['img', 'br', 'hr'].includes(tag) || output.querySelector('img, br, hr') || normalize(output.textContent)) {
            parent.appendChild(output);
          }
          continue;
        }
        if (['div', 'section', 'article', 'main', 'center', 'address'].includes(tag)) {
          const hasBlock = Boolean(element.querySelector('p, h1, h2, h3, h4, h5, h6, ul, ol, blockquote, pre, table, figure, div, section, article, main, img, hr'));
          if (!hasBlock && normalize(element.textContent)) {
            const paragraph = document.createElement('p');
            build(element, paragraph);
            if (normalize(paragraph.textContent)) parent.appendChild(paragraph);
          } else {
            build(element, parent);
          }
          continue;
        }
        const span = document.createElement('span');
        build(element, span);
        if (normalize(span.textContent) || span.querySelector('img')) parent.appendChild(span);
      }
    }

    function wrapTopLevelInline(fragmentNode) {
      const nodes = Array.from(fragmentNode.childNodes);
      let paragraph = null;
      for (const node of nodes) {
        const inline = node.nodeType === 3 ||
          (node.nodeType === 1 && (INLINE_TAGS.has(node.tagName.toLowerCase()) || ['br', 'img'].includes(node.tagName.toLowerCase())));
        if (!inline) {
          paragraph = null;
          continue;
        }
        if (!paragraph) {
          paragraph = document.createElement('p');
          fragmentNode.insertBefore(paragraph, node);
        }
        paragraph.appendChild(node);
      }
      for (const child of Array.from(fragmentNode.childNodes)) {
        if (child.nodeType === 1 && child.tagName.toLowerCase() === 'p' && !normalize(child.textContent) && !child.querySelector('img')) {
          child.remove();
        }
      }
    }

    build(candidate, fragment);
    wrapTopLevelInline(fragment);
    return fragment;
  }

  function extract() {
    if (!document.body) return null;
    const title = extractTitle();
    const clone = document.body.cloneNode(true);
    for (const node of Array.from(clone.querySelectorAll(NOISE_SELECTOR))) node.remove();
    const candidate = chooseCandidate(clone);
    if (!candidate) return null;
    const fragment = buildContent(candidate, title);
    const length = normalize(fragment.textContent).length;
    if (length < 20 && !fragment.querySelector('img')) return null;
    return {
      title,
      fragment,
      textLength: length,
      minutes: Math.max(1, Math.round(length / 400)),
    };
  }

  function installStyles() {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(readerStyle());
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    return sheet;
  }

  function closeReaderMenus(root) {
    for (const wrap of root.querySelectorAll('.petrel-reader-menu-wrap')) wrap.classList.remove('is-open');
    for (const button of root.querySelectorAll('[data-reader-action="font"], [data-reader-action="line-height"]')) {
      button.setAttribute('aria-expanded', 'false');
    }
  }

  function setMenuIcon(svg, lines) {
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    for (const y of lines) {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', 'M4 ' + y + 'h16');
      svg.appendChild(path);
    }
  }

  function applyReaderLineHeight(root) {
    const option = LINE_HEIGHT_OPTIONS.find(item => item.id === lineHeightKey) || LINE_HEIGHT_OPTIONS[0];
    root.style.setProperty('--reader-line-height', String(option.value));
    const button = root.querySelector('[data-reader-action="line-height"]');
    if (button) {
      button.title = t('reader.lineHeightTitle', { label: t(option.labelKey) });
      button.setAttribute('aria-label', t('reader.lineHeightSwitch', { label: t(option.labelKey) }));
      const svg = button.querySelector('svg');
      if (svg) setMenuIcon(svg, option.lines);
    }
    for (const item of root.querySelectorAll('.petrel-reader-line-option')) {
      const selected = item.dataset.lineHeight === option.id;
      item.classList.toggle('is-selected', selected);
      item.setAttribute('aria-checked', String(selected));
    }
  }

  function applyReaderFont(root) {
    const font = FONT_OPTIONS.find(item => item.id === fontKey) || FONT_OPTIONS[0];
    root.style.setProperty('--reader-font', font.stack);
    const button = root.querySelector('[data-reader-action="font"]');
    if (button) {
      button.title = t('reader.fontTitle', { font: t(font.labelKey) });
      button.setAttribute('aria-label', t('reader.fontSwitch', { font: t(font.labelKey) }));
    }
    for (const option of root.querySelectorAll('.petrel-reader-font-option')) {
      const selected = option.dataset.font === font.id;
      option.classList.toggle('is-selected', selected);
      option.setAttribute('aria-checked', String(selected));
    }
  }

  function createReaderRoot(extracted) {
    const root = document.createElement('div');
    root.id = 'petrel-reader-root';
    root.dataset.readerTheme = theme;
    root.dataset.readerWidth = wide ? 'wide' : 'standard';
    root.style.setProperty('--reader-font-size', fontSize + 'px');
    root.innerHTML = `
      <div class="petrel-reader-bar">
        <div class="petrel-reader-brand">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 7v14"/><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"/></svg>
          <span>${t('reader.title')}</span>
        </div>
        <div class="petrel-reader-meta"></div>
        <div class="petrel-reader-actions">
          <span class="petrel-reader-font-wrap petrel-reader-menu-wrap">
            <button type="button" class="petrel-reader-btn" data-reader-action="font" title="${t('reader.fontTitle', { font: t('reader.font.yahei') })}" aria-label="${t('reader.fontSwitch', { font: t('reader.font.yahei') })}" aria-haspopup="menu" aria-expanded="false">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7V4h16v3"/><path d="M9 20h6"/><path d="M12 4v16"/></svg>
            </button>
            <div class="petrel-reader-font-menu petrel-reader-menu" role="menu" aria-label="${t('reader.fontMenu')}"></div>
          </span>
          <button type="button" class="petrel-reader-btn" data-reader-action="smaller" title="${t('reader.smaller')}" aria-label="${t('reader.smaller')}">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m2.5 17 4-10 4 10"/><path d="M4 13.5h5"/><path d="M14 12h7"/></svg>
          </button>
          <button type="button" class="petrel-reader-btn" data-reader-action="larger" title="${t('reader.larger')}" aria-label="${t('reader.larger')}">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m2.5 17 4-10 4 10"/><path d="M4 13.5h5"/><path d="M17.5 8v8"/><path d="M13.5 12h8"/></svg>
          </button>
          <span class="petrel-reader-line-wrap petrel-reader-menu-wrap">
            <button type="button" class="petrel-reader-btn" data-reader-action="line-height" title="${t('reader.lineHeightTitle', { label: t('reader.lineHeight.normal') })}" aria-label="${t('reader.lineHeightSwitch', { label: t('reader.lineHeight.normal') })}" aria-haspopup="menu" aria-expanded="false">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h16"/><path d="M4 9.3h16"/><path d="M4 14.7h16"/><path d="M4 20h16"/></svg>
            </button>
            <div class="petrel-reader-line-menu petrel-reader-menu" role="menu" aria-label="${t('reader.lineHeightMenu')}"></div>
          </span>
          <button type="button" class="petrel-reader-btn" data-reader-action="width" title="${t('reader.wide')}" aria-label="${t('reader.wide')}">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 5v14"/><path d="M21 5v14"/><path d="M7 12h10"/><path d="m9 10-2 2 2 2"/><path d="m15 10 2 2-2 2"/></svg>
          </button>
          <button type="button" class="petrel-reader-btn" data-reader-action="theme" title="${t('reader.theme')}" aria-label="${t('reader.theme')}">
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.65 17.65l1.42 1.42M2 12h2M20 12h2M4.93 19.07l1.42-1.42M17.65 6.35l1.42-1.42"/></svg>
          </button>
          <button type="button" class="petrel-reader-btn petrel-reader-close" data-reader-action="close" title="${t('reader.closeTitle')}" aria-label="${t('reader.close')}">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
          </button>
        </div>
      </div>`;
    const host = location.hostname.replace(/^www\./i, '') || t('reader.currentPage');
    root.querySelector('.petrel-reader-meta').textContent = t('reader.meta', { host, minutes: extracted.minutes });
    const article = document.createElement('article');
    article.className = 'petrel-reader-article';
    if (extracted.title) {
      const heading = document.createElement('h1');
      heading.className = 'petrel-reader-title';
      heading.textContent = extracted.title;
      article.appendChild(heading);
    }
    article.appendChild(extracted.fragment);
    root.appendChild(article);
    function menuCheck() {
      const check = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      check.setAttribute('class', 'menu-check');
      check.setAttribute('viewBox', '0 0 24 24');
      check.setAttribute('aria-hidden', 'true');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', 'm5 12 4 4L19 6');
      check.appendChild(path);
      return check;
    }
    const fontMenu = root.querySelector('.petrel-reader-font-menu');
    for (const option of FONT_OPTIONS) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'petrel-reader-font-option petrel-reader-menu-option';
      button.dataset.font = option.id;
      button.setAttribute('role', 'menuitemradio');
      button.style.fontFamily = option.stack;
      const label = document.createElement('span');
      label.textContent = t(option.labelKey);
      button.appendChild(label);
      button.appendChild(menuCheck());
      button.addEventListener('click', () => {
        fontKey = option.id;
        applyReaderFont(root);
        closeReaderMenus(root);
      });
      fontMenu.appendChild(button);
    }
    const lineMenu = root.querySelector('.petrel-reader-line-menu');
    for (const option of LINE_HEIGHT_OPTIONS) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'petrel-reader-line-option petrel-reader-menu-option';
      button.dataset.lineHeight = option.id;
      button.setAttribute('role', 'menuitemradio');
      const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      icon.setAttribute('class', 'menu-icon');
      icon.setAttribute('viewBox', '0 0 24 24');
      icon.setAttribute('aria-hidden', 'true');
      setMenuIcon(icon, option.lines);
      button.appendChild(icon);
      const label = document.createElement('span');
      label.textContent = t(option.labelKey);
      button.appendChild(label);
      button.appendChild(menuCheck());
      button.addEventListener('click', () => {
        lineHeightKey = option.id;
        applyReaderLineHeight(root);
        closeReaderMenus(root);
      });
      lineMenu.appendChild(button);
    }
    function bindMenu(toggle, menu) {
      toggle.addEventListener('click', () => {
        const wrap = toggle.closest('.petrel-reader-menu-wrap');
        const open = !wrap.classList.contains('is-open');
        closeReaderMenus(root);
        if (!open) return;
        wrap.classList.add('is-open');
        toggle.setAttribute('aria-expanded', 'true');
        menu.querySelector('.is-selected')?.focus();
      });
    }
    const fontToggle = root.querySelector('[data-reader-action="font"]');
    const lineToggle = root.querySelector('[data-reader-action="line-height"]');
    bindMenu(fontToggle, fontMenu);
    bindMenu(lineToggle, lineMenu);
    root.addEventListener('click', event => {
      if (!event.target.closest?.('.petrel-reader-menu-wrap')) closeReaderMenus(root);
    });
    applyReaderFont(root);
    applyReaderLineHeight(root);
    root.querySelector('[data-reader-action="smaller"]').addEventListener('click', () => {
      fontSize = Math.max(15, fontSize - 1);
      root.style.setProperty('--reader-font-size', fontSize + 'px');
    });
    root.querySelector('[data-reader-action="larger"]').addEventListener('click', () => {
      fontSize = Math.min(26, fontSize + 1);
      root.style.setProperty('--reader-font-size', fontSize + 'px');
    });
    root.querySelector('[data-reader-action="theme"]').addEventListener('click', () => {
      const order = ['light', 'sepia', 'green', 'dark'];
      theme = order[(order.indexOf(theme) + 1) % order.length];
      root.dataset.readerTheme = theme;
    });
    root.querySelector('[data-reader-action="width"]').addEventListener('click', event => {
      wide = !wide;
      root.dataset.readerWidth = wide ? 'wide' : 'standard';
      const label = wide ? t('reader.standard') : t('reader.wide');
      const button = event.currentTarget;
      button.title = label;
      button.setAttribute('aria-label', label);
    });
    root.querySelector('[data-reader-action="close"]').addEventListener('click', () => {
      closeReader(true);
    });
    return root;
  }

  function openReader(options) {
    if (active) return { action: 'opened', active: true };
    let extracted;
    try {
      extracted = extract();
    } catch {
      extracted = null;
    }
    if (!extracted) return { action: 'opened', active: false, reason: 'empty' };
    theme = options?.dark ? 'dark' : 'light';
    const scrollX = window.scrollX;
    const scrollY = window.scrollY;
    const playing = Array.from(document.querySelectorAll('video, audio')).filter(media => !media.paused && !media.ended);
    for (const media of playing) {
      try { media.pause(); } catch {}
    }
    let sheet;
    try {
      sheet = installStyles();
    } catch {
      sheet = null;
    }
    const root = createReaderRoot(extracted);
    document.body.appendChild(root);
    document.documentElement.setAttribute('data-petrel-reader', '');
    document.body.setAttribute('data-petrel-reader', '');
    view = { root, sheet, playing, scrollX, scrollY, extracted };
    active = true;
    root.scrollTop = 0;
    return {
      action: 'opened',
      active: true,
      title: extracted.title,
      minutes: extracted.minutes,
    };
  }

  function closeReader(notify) {
    if (!active || !view) {
      if (notify) ipcRenderer.send('page:reader', { action: 'closed' });
      return { action: 'closed', active: false };
    }
    const { root, sheet, playing, scrollX, scrollY } = view;
    root.remove();
    document.documentElement.removeAttribute('data-petrel-reader');
    document.body.removeAttribute('data-petrel-reader');
    if (sheet) {
      try {
        document.adoptedStyleSheets = Array.from(document.adoptedStyleSheets).filter(item => item !== sheet);
      } catch {}
    }
    for (const media of playing) {
      try {
        const result = media.play();
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch {}
    }
    active = false;
    view = null;
    try { window.scrollTo(scrollX, scrollY); } catch {}
    if (notify) ipcRenderer.send('page:reader', { action: 'closed' });
    return { action: 'closed', active: false };
  }

  ipcRenderer.on('i18n:changed', () => {
    resetI18nMessages();
    if (!active || !view?.extracted) return;
    const previous = view.root;
    const next = createReaderRoot(view.extracted);
    next.scrollTop = previous.scrollTop;
    previous.replaceWith(next);
    view.root = next;
  });

  ipcRenderer.on('reader:command', (_event, command) => {
    if (!command || typeof command !== 'object') return;
    if (command.action === 'open') {
      const result = openReader(command.options || {});
      ipcRenderer.send('page:reader', result);
    } else if (command.action === 'close') {
      closeReader(true);
    } else if (command.action === 'toggle') {
      if (active) closeReader(true);
      else ipcRenderer.send('page:reader', openReader(command.options || {}));
    }
  });

  function quickProbe() {
    if (!document.body) return false;
    for (const candidate of document.body.querySelectorAll('article, main, [role="main"]')) {
      if (textLength(candidate) >= 40) return true;
    }
    const paragraphs = document.body.querySelectorAll('p');
    let total = 0;
    // 限制探测样本量，避免长文/大 DOM 页面在每个加载周期做全量遍历。
    for (let index = 0; index < paragraphs.length && index < 200; index++) {
      const paragraph = paragraphs[index];
      if (paragraph.closest(PROBE_NOISE_SELECTOR)) continue;
      total += textLength(paragraph);
      if (total >= 40) return true;
    }
    // 原来的 body.innerText 兜底会强制整页布局；改为有界广度优先扫描叶子块。
    const queue = [document.body];
    let scanned = 0;
    for (let head = 0; head < queue.length && scanned < 400; head++) {
      const element = queue[head];
      scanned++;
      if (element.children.length) {
        if (queue.length < 1024) for (const child of element.children) queue.push(child);
        continue;
      }
      if (element.closest(PROBE_NOISE_SELECTOR)) continue;
      if (textLength(element) >= 20) return true;
    }
    return false;
  }

  function probeAvailability() {
    if (active) return;
    let available = false;
    try {
      available = quickProbe();
    } catch {}
    ipcRenderer.send('page:reader', { action: 'available', available });
  }

  let probeScheduled = false;
  function scheduleProbe() {
    if (probeScheduled || active) return;
    probeScheduled = true;
    const run = () => { if (!active) probeAvailability(); };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 1500 });
    else setTimeout(run, 400);
  }

  if (document.readyState === 'complete') scheduleProbe();
  else {
    window.addEventListener('load', scheduleProbe, { once: true });
    document.addEventListener('DOMContentLoaded', () => setTimeout(scheduleProbe, 900), { once: true });
  }
}
