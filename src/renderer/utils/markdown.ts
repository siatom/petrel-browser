// 轻量 Markdown 渲染器：输入先做 HTML 转义，再生成受控标签，供 v-html 安全使用。
// 覆盖聊天常用块级语法（代码块、标题、引用、列表、表格、分割线、段落）与行内语法（行内代码、粗体、斜体、删除线、链接）。

import { highlightCode } from './highlight';

const TOKEN = '\u0000';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function linkHtml(labelHtml: string, url: string): string {
  const href = url.trim();
  if (!/^(https?:\/\/|mailto:)/i.test(href)) return labelHtml;
  return `<a href="${href}" target="_blank" rel="noopener noreferrer">${labelHtml}</a>`;
}

function formatInline(escaped: string): string {
  return escaped
    .replace(/\*\*([^\n]+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w])__([^\n_]+?)__(?!\w)/g, '$1<strong>$2</strong>')
    .replace(/~~([^~\n]+?)~~/g, '<del>$1</del>')
    .replace(/(^|[^*\w])\*([^*\n]+?)\*(?!\*)/g, '$1<em>$2</em>')
    .replace(/(^|[^\w])_([^_\n]+?)_(?!\w)/g, '$1<em>$2</em>');
}

function renderInline(raw: string): string {
  const slots: string[] = [];
  const hold = (html: string): string => {
    slots.push(html);
    return `${TOKEN}${slots.length - 1}${TOKEN}`;
  };
  // 行内代码先抽离，避免内部语法被解析
  let text = raw.replace(/`([^`\n]+)`/g, (_match, code: string) => hold(`<code>${escapeHtml(code)}</code>`));
  text = escapeHtml(text);
  // 图片不直接加载外链资源，退化为链接；URL 允许成对括号，兼容维基类地址与可选标题
  text = text.replace(
    /(!?)\[([^\]\n]+)\]\(\s*((?:[^()\s]|\([^()\s]*\))+)(?:\s+(?:&quot;|')[^&'\n]*(?:&quot;|'))?\s*\)/g,
    (_match, _image: string, label: string, url: string) => hold(linkHtml(formatInline(label || url), url)),
  );
  text = text.replace(/(^|[\s(])(https?:\/\/[^\s<>()]+)/g, (match, prefix: string, url: string) => {
    const clean = url.replace(/[.,;:!?]+$/, '');
    return prefix + hold(linkHtml(clean, clean)) + url.slice(clean.length);
  });
  text = formatInline(text);
  return text.replace(new RegExp(`${TOKEN}(\\d+)${TOKEN}`, 'g'), (_match, index: string) => slots[Number(index)]);
}

const FENCE_RE = /^\s*(`{3,}|~{3,})\s*([\w#+.-]*)\s*$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const ITEM_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

function splitRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|')) row = row.slice(0, -1);
  return row.split('|').map(cell => cell.trim());
}

function alignAttr(cell: string): string {
  const left = cell.startsWith(':');
  const right = cell.endsWith(':');
  if (left && right) return ' style="text-align:center"';
  if (right) return ' style="text-align:right"';
  if (left) return ' style="text-align:left"';
  return '';
}

function isTableStart(lines: string[], index: number): boolean {
  if (index + 1 >= lines.length) return false;
  if (!lines[index].includes('|')) return false;
  if (!TABLE_SEP_RE.test(lines[index + 1])) return false;
  return splitRow(lines[index]).length === splitRow(lines[index + 1]).length;
}

function renderTable(lines: string[], start: number): { html: string; next: number } {
  const header = splitRow(lines[start]);
  const aligns = splitRow(lines[start + 1]).map(alignAttr);
  let index = start + 2;
  const rows: string[] = [];
  while (index < lines.length && lines[index].trim() && lines[index].includes('|')) {
    const cells = splitRow(lines[index]);
    rows.push(`<tr>${header.map((_cell, col) => `<td${aligns[col] ?? ''}>${renderInline(cells[col] ?? '')}</td>`).join('')}</tr>`);
    index++;
  }
  const head = header.map((cell, col) => `<th${aligns[col] ?? ''}>${renderInline(cell)}</th>`).join('');
  const body = rows.length ? `<tbody>${rows.join('')}</tbody>` : '';
  return { html: `<div class="md-table"><table><thead><tr>${head}</tr></thead>${body}</table></div>`, next: index };
}

function renderList(lines: string[], start: number): { html: string; next: number } {
  const stack: { ordered: boolean; indent: number; liOpen: boolean }[] = [];
  let html = '';
  let index = start;
  const closeList = (): void => {
    const top = stack.pop()!;
    if (top.liOpen) html += '</li>';
    html += top.ordered ? '</ol>' : '</ul>';
  };
  while (index < lines.length) {
    const line = lines[index];
    const item = line.match(ITEM_RE);
    if (item) {
      const indent = item[1].length;
      const ordered = /\d/.test(item[2]);
      while (stack.length && indent < stack[stack.length - 1].indent) closeList();
      if (!stack.length || indent > stack[stack.length - 1].indent) {
        stack.push({ ordered, indent, liOpen: false });
        html += ordered ? '<ol>' : '<ul>';
      } else {
        const top = stack[stack.length - 1];
        if (top.liOpen) {
          html += '</li>';
          top.liOpen = false;
        }
        if (top.ordered !== ordered) {
          stack.pop();
          html += top.ordered ? '</ol>' : '</ul>';
          stack.push({ ordered, indent, liOpen: false });
          html += ordered ? '<ol>' : '<ul>';
        }
      }
      html += `<li>${renderInline(item[3])}`;
      stack[stack.length - 1].liOpen = true;
      index++;
      continue;
    }
    if (!line.trim()) {
      // 空行后若仍是列表项或更深缩进的续行，视为列表继续（松散列表）
      let next = index + 1;
      while (next < lines.length && !lines[next].trim()) next++;
      const nextLine = lines[next];
      if (!stack.length || !nextLine) break;
      const nextItem = nextLine.match(ITEM_RE);
      const nextIndent = nextLine.match(/^\s*/)![0].length;
      const continues = nextItem ? nextIndent >= stack[0].indent : nextIndent > stack[stack.length - 1].indent;
      if (!continues) break;
      const top = stack[stack.length - 1];
      if (top.liOpen) {
        html += '</li>';
        top.liOpen = false;
      }
      index = next;
      continue;
    }
    if (!stack.length || !stack[stack.length - 1].liOpen) break;
    if (FENCE_RE.test(line) || HEADING_RE.test(line) || HR_RE.test(line) || QUOTE_RE.test(line)) break;
    // 缩进续行并入当前列表项
    html += `<br>${renderInline(line.trim())}`;
    index++;
  }
  while (stack.length) closeList();
  return { html, next: index };
}

function renderBlocks(lines: string[]): string {
  const out: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index++;
      continue;
    }
    const fence = line.match(FENCE_RE);
    if (fence) {
      const marker = fence[1][0];
      const closeRe = new RegExp(`^\\s*${marker}{${fence[1].length},}\\s*$`);
      const lang = fence[2].replace(/[^\w+-]/g, '');
      const body: string[] = [];
      index++;
      while (index < lines.length && !closeRe.test(lines[index])) {
        body.push(lines[index]);
        index++;
      }
      if (index < lines.length) index++;
      const cls = lang ? ` class="language-${lang}"` : '';
      out.push(`<pre><code${cls}>${highlightCode(body.join('\n').replace(/\n$/, ''), lang)}</code></pre>`);
      continue;
    }
    const heading = line.match(HEADING_RE);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      index++;
      continue;
    }
    if (HR_RE.test(line)) {
      out.push('<hr>');
      index++;
      continue;
    }
    if (QUOTE_RE.test(line)) {
      const inner: string[] = [];
      while (index < lines.length && QUOTE_RE.test(lines[index])) {
        inner.push(lines[index].match(QUOTE_RE)![1]);
        index++;
      }
      out.push(`<blockquote>${renderBlocks(inner)}</blockquote>`);
      continue;
    }
    if (isTableStart(lines, index)) {
      const table = renderTable(lines, index);
      out.push(table.html);
      index = table.next;
      continue;
    }
    if (ITEM_RE.test(line)) {
      const list = renderList(lines, index);
      out.push(list.html);
      index = list.next;
      continue;
    }
    const para: string[] = [];
    while (
      index < lines.length && lines[index].trim() &&
      !FENCE_RE.test(lines[index]) && !HEADING_RE.test(lines[index]) && !HR_RE.test(lines[index]) &&
      !QUOTE_RE.test(lines[index]) && !ITEM_RE.test(lines[index]) && !isTableStart(lines, index)
    ) {
      para.push(renderInline(lines[index].trim()));
      index++;
    }
    out.push(`<p>${para.join('<br>')}</p>`);
  }
  return out.join('');
}

export function renderMarkdown(source: string): string {
  const text = String(source ?? '').replace(/\r\n?/g, '\n').replace(/\u0000/g, '');
  if (!text) return '';
  return renderBlocks(text.split('\n'));
}
