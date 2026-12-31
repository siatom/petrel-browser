// 轻量代码高亮：按语言规则扫描源码，输出已转义的带 class 片段，无第三方依赖。
// 仅用于聊天代码块展示，不追求完整词法分析；未识别的语言原样转义输出。

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function span(kind: string, text: string): string {
  return `<span class="tok-${kind}">${escapeHtml(text)}</span>`;
}

interface LangSpec {
  keywords: string[];
  literals?: string[];
  lineComments?: string[];
  blockComment?: [string, string];
  quotes?: string[];
  tripleQuotes?: boolean;
}

const JS_KEYWORDS = 'break case catch class const continue debugger default delete do else export extends finally for from function if import in instanceof let new of return static super switch this throw try typeof var void while with yield async await as implements interface enum namespace declare type readonly abstract public private protected keyof infer is satisfies override accessor'.split(' ');
const PYTHON_KEYWORDS = 'def class return if elif else for while in not and or is import from as pass break continue with try except finally raise lambda yield global nonlocal assert del async await match case'.split(' ');
const BASH_KEYWORDS = 'if then else elif fi for while until do done case esac function in return exit export local readonly source alias echo cd set unset test'.split(' ');
const SQL_KEYWORDS = 'select from where and or not insert into values update set delete create table alter drop join left right inner outer full on group by order having limit offset as distinct union all null is in like between case when then else end primary key foreign references default exists index view'.split(' ');
const JAVA_KEYWORDS = 'abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while var val fun object override open data sealed record'.split(' ');
const C_KEYWORDS = 'auto break case char const continue default do double else enum extern float for goto if inline int long register return short signed sizeof static struct switch typedef union unsigned void volatile while class public private protected virtual template typename namespace using new delete try catch throw bool'.split(' ');
const GO_KEYWORDS = 'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var'.split(' ');
const RUST_KEYWORDS = 'as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait type unsafe use where while'.split(' ');
const PHP_KEYWORDS = 'function echo if else elseif foreach for while return class public private protected static new array isset unset empty require include namespace use try catch throw fn match'.split(' ');
const RUBY_KEYWORDS = 'def end if elsif else unless while until for in do return class module require puts attr_accessor attr_reader attr_writer nil self then begin rescue ensure yield'.split(' ');

const SPECS: Record<string, LangSpec> = {
  js: { keywords: JS_KEYWORDS, literals: ['true', 'false', 'null', 'undefined', 'NaN', 'Infinity'], lineComments: ['//'], blockComment: ['/*', '*/'], quotes: ['"', "'", '`'] },
  json: { keywords: [], literals: ['true', 'false', 'null'], quotes: ['"'] },
  python: { keywords: PYTHON_KEYWORDS, literals: ['True', 'False', 'None'], lineComments: ['#'], quotes: ['"', "'"], tripleQuotes: true },
  bash: { keywords: BASH_KEYWORDS, literals: ['true', 'false'], lineComments: ['#'], quotes: ['"', "'", '`'] },
  sql: { keywords: SQL_KEYWORDS.map(word => word.toUpperCase()), literals: ['TRUE', 'FALSE', 'NULL'], lineComments: ['--'], blockComment: ['/*', '*/'], quotes: ["'", '"'] },
  java: { keywords: JAVA_KEYWORDS, literals: ['true', 'false', 'null'], lineComments: ['//'], blockComment: ['/*', '*/'], quotes: ['"', "'"] },
  c: { keywords: C_KEYWORDS, literals: ['true', 'false', 'NULL', 'nullptr'], lineComments: ['//'], blockComment: ['/*', '*/'], quotes: ['"', "'"] },
  go: { keywords: GO_KEYWORDS, literals: ['true', 'false', 'nil', 'iota'], lineComments: ['//'], blockComment: ['/*', '*/'], quotes: ['"', "'", '`'] },
  rust: { keywords: RUST_KEYWORDS, literals: ['true', 'false'], lineComments: ['//'], blockComment: ['/*', '*/'], quotes: ['"', "'"] },
  php: { keywords: PHP_KEYWORDS, literals: ['true', 'false', 'null'], lineComments: ['//', '#'], blockComment: ['/*', '*/'], quotes: ['"', "'"] },
  ruby: { keywords: RUBY_KEYWORDS, literals: ['true', 'false', 'nil'], lineComments: ['#'], quotes: ['"', "'"] },
  yaml: { keywords: [], literals: ['true', 'false', 'null', 'yes', 'no'], lineComments: ['#'], quotes: ['"', "'"] },
};

const ALIASES: Record<string, string> = {
  js: 'js', javascript: 'js', jsx: 'js', mjs: 'js', cjs: 'js', node: 'js',
  ts: 'js', typescript: 'js', tsx: 'js',
  json: 'json', jsonc: 'json', json5: 'json',
  py: 'python', python: 'python', python3: 'python',
  sh: 'bash', shell: 'bash', bash: 'bash', zsh: 'bash', console: 'bash', shellscript: 'bash',
  sql: 'sql', mysql: 'sql', postgres: 'sql', postgresql: 'sql', sqlite: 'sql',
  java: 'java', kotlin: 'java', kt: 'java', scala: 'java',
  c: 'c', h: 'c', cpp: 'c', 'c++': 'c', cc: 'c', cxx: 'c', hpp: 'c', cs: 'c', csharp: 'c', objc: 'c', swift: 'c',
  go: 'go', golang: 'go',
  rs: 'rust', rust: 'rust',
  php: 'php',
  rb: 'ruby', ruby: 'ruby',
  yml: 'yaml', yaml: 'yaml',
  html: 'markup', htm: 'markup', xml: 'markup', svg: 'markup', vue: 'markup', svelte: 'markup', xhtml: 'markup',
  css: 'css', scss: 'css', sass: 'css', less: 'css', stylus: 'css',
};

const NUMBER_RE = /(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)n?/y;
const WORD_RE = /[A-Za-z_$][\w$]*/y;
const CSS_WORD_RE = /(?:--|-?[A-Za-z])[\w-]*/y;
const CSS_NUMBER_RE = /-?(?:\d+\.?\d*|\.\d+)(?:px|em|rem|%|vh|vw|vmin|vmax|ch|ex|s|ms|deg|rad|turn|fr|pt|cm|mm|in|dvh|svh)?/y;
const CSS_AT_RE = /@[\w-]+/y;
const CSS_HEX_RE = /#[\da-fA-F]{3,8}\b/y;
const TAG_OPEN_RE = /<\/?[A-Za-z][\w:.-]*/y;
const TAG_ATTR_RE = /[A-Za-z_:@#\[(][\w:.\-@#\[\]()]*/y;

function highlightGeneric(code: string, spec: LangSpec): string {
  const keywords = new Set(spec.keywords);
  const literals = new Set(spec.literals ?? []);
  const quotes = spec.quotes ?? [];
  let out = '';
  let i = 0;
  const n = code.length;
  while (i < n) {
    if (spec.blockComment && code.startsWith(spec.blockComment[0], i)) {
      const end = code.indexOf(spec.blockComment[1], i + spec.blockComment[0].length);
      const stop = end === -1 ? n : end + spec.blockComment[1].length;
      out += span('comment', code.slice(i, stop));
      i = stop;
      continue;
    }
    if (spec.lineComments?.some(marker => code.startsWith(marker, i))) {
      const end = code.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      out += span('comment', code.slice(i, stop));
      i = stop;
      continue;
    }
    if (spec.tripleQuotes && (code.startsWith('"""', i) || code.startsWith("'''", i))) {
      const quote = code.slice(i, i + 3);
      const end = code.indexOf(quote, i + 3);
      const stop = end === -1 ? n : end + 3;
      out += span('string', code.slice(i, stop));
      i = stop;
      continue;
    }
    const ch = code[i];
    if (quotes.includes(ch)) {
      let j = i + 1;
      while (j < n && code[j] !== ch) {
        if (code[j] === '\\') j++;
        else if (code[j] === '\n' && ch !== '`') break;
        j++;
      }
      if (j < n && code[j] === ch) j++;
      out += span('string', code.slice(i, j));
      i = j;
      continue;
    }
    if (ch >= '0' && ch <= '9' && (i === 0 || !/[\w$]/.test(code[i - 1]))) {
      NUMBER_RE.lastIndex = i;
      const match = NUMBER_RE.exec(code);
      if (match && match[0].length) {
        out += span('number', match[0]);
        i += match[0].length;
        continue;
      }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      WORD_RE.lastIndex = i;
      const match = WORD_RE.exec(code)!;
      const word = match[0];
      if (keywords.has(word) || keywords.has(word.toUpperCase())) out += span('keyword', word);
      else if (literals.has(word)) out += span('literal', word);
      else out += escapeHtml(word);
      i += word.length;
      continue;
    }
    out += escapeHtml(ch);
    i++;
  }
  return out;
}

function highlightMarkup(code: string): string {
  let out = '';
  let i = 0;
  const n = code.length;
  while (i < n) {
    if (code.startsWith('<!--', i)) {
      const end = code.indexOf('-->', i + 4);
      const stop = end === -1 ? n : end + 3;
      out += span('comment', code.slice(i, stop));
      i = stop;
      continue;
    }
    if (code[i] === '<') {
      TAG_OPEN_RE.lastIndex = i;
      const tag = TAG_OPEN_RE.exec(code);
      if (tag) {
        const name = tag[0].replace(/^<\/?/, '');
        out += escapeHtml(tag[0].slice(0, tag[0].length - name.length)) + span('tag', name);
        i += tag[0].length;
        while (i < n && code[i] !== '>') {
          const ch = code[i];
          if (ch === '"' || ch === "'") {
            let j = i + 1;
            while (j < n && code[j] !== ch) j++;
            if (j < n) j++;
            out += span('string', code.slice(i, j));
            i = j;
            continue;
          }
          TAG_ATTR_RE.lastIndex = i;
          const attr = TAG_ATTR_RE.exec(code);
          if (attr && attr[0].length) {
            out += span('attr', attr[0]);
            i += attr[0].length;
            continue;
          }
          out += escapeHtml(ch);
          i++;
        }
        if (i < n) {
          out += escapeHtml(code[i]);
          i++;
        }
        continue;
      }
    }
    out += escapeHtml(code[i]);
    i++;
  }
  return out;
}

function highlightCss(code: string): string {
  let out = '';
  let i = 0;
  const n = code.length;
  while (i < n) {
    if (code.startsWith('/*', i)) {
      const end = code.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      out += span('comment', code.slice(i, stop));
      i = stop;
      continue;
    }
    const ch = code[i];
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < n && code[j] !== ch) {
        if (code[j] === '\\') j++;
        j++;
      }
      if (j < n) j++;
      out += span('string', code.slice(i, j));
      i = j;
      continue;
    }
    if (ch === '@') {
      CSS_AT_RE.lastIndex = i;
      const match = CSS_AT_RE.exec(code);
      if (match) {
        out += span('keyword', match[0]);
        i += match[0].length;
        continue;
      }
    }
    if (ch === '#') {
      CSS_HEX_RE.lastIndex = i;
      const match = CSS_HEX_RE.exec(code);
      if (match) {
        out += span('number', match[0]);
        i += match[0].length;
        continue;
      }
    }
    if (ch === '!' && code.startsWith('!important', i)) {
      out += span('keyword', '!important');
      i += 10;
      continue;
    }
    if ((ch >= '0' && ch <= '9') || (ch === '-' && /[0-9.]/.test(code[i + 1] ?? ''))) {
      CSS_NUMBER_RE.lastIndex = i;
      const match = CSS_NUMBER_RE.exec(code);
      if (match && match[0].length) {
        out += span('number', match[0]);
        i += match[0].length;
        continue;
      }
    }
    if (/[A-Za-z_-]/.test(ch)) {
      CSS_WORD_RE.lastIndex = i;
      const match = CSS_WORD_RE.exec(code);
      if (match && match[0].length) {
        const word = match[0];
        let next = i + word.length;
        while (next < n && /\s/.test(code[next])) next++;
        if (code[next] === ':') out += span('property', word);
        else out += escapeHtml(word);
        i += word.length;
        continue;
      }
    }
    out += escapeHtml(ch);
    i++;
  }
  return out;
}

export function highlightCode(code: string, lang: string): string {
  const normalized = lang.toLowerCase().replace(/^language-/, '');
  const kind = ALIASES[normalized];
  if (kind === 'markup') return highlightMarkup(code);
  if (kind === 'css') return highlightCss(code);
  const spec = kind ? SPECS[kind] : undefined;
  if (!spec) return escapeHtml(code);
  return highlightGeneric(code, spec);
}
