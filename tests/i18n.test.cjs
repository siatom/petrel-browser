const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const zh = JSON.parse(fs.readFileSync(path.join(root, 'src/shared/i18n/zh-CN.json'), 'utf8'));
const en = JSON.parse(fs.readFileSync(path.join(root, 'src/shared/i18n/en-US.json'), 'utf8'));
const zhKeys = Object.keys(zh);
const enKeys = Object.keys(en);

// 中英文案键集合必须完全一致
const missingInEn = zhKeys.filter(key => !(key in en));
const missingInZh = enKeys.filter(key => !(key in zh));
assert.deepEqual(missingInEn, [], 'en-US.json 缺少以下键：' + missingInEn.join(', '));
assert.deepEqual(missingInZh, [], 'zh-CN.json 缺少以下键：' + missingInZh.join(', '));

function placeholders(value) {
  return [...value.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
}

for (const key of zhKeys) {
  assert.equal(typeof zh[key], 'string', 'zh-CN 值必须是字符串：' + key);
  assert.equal(typeof en[key], 'string', 'en-US 值必须是字符串：' + key);
  assert.ok(zh[key].trim().length > 0, 'zh-CN 文案不能为空：' + key);
  assert.ok(en[key].trim().length > 0, 'en-US 文案不能为空：' + key);
  assert.deepEqual(placeholders(en[key]), placeholders(zh[key]), '占位符不一致：' + key);
  if (/[\u4e00-\u9fff]/.test(zh[key])) {
    assert.ok(!/[\u4e00-\u9fff]/.test(en[key]), '英文文案出现中文：' + key);
  }
}

// 扫描源码中所有字面量 t('key') 引用，确保键存在（避免拼写错误或漏加文案）
const sourceFiles = [];
function walk(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(js|ts|vue|mjs)$/.test(entry.name)) sourceFiles.push(full);
  }
}
walk(path.join(root, 'src/main'));
walk(path.join(root, 'src/renderer'));
walk(path.join(root, 'src/preload'));

const literalKeys = new Map();
const keyPattern = /(?<![A-Za-z0-9_$])t\(\s*['"]([A-Za-z0-9_.-]+)['"]/g;
for (const file of sourceFiles) {
  const source = fs.readFileSync(file, 'utf8');
  for (const match of source.matchAll(keyPattern)) {
    const key = match[1];
    if (!literalKeys.has(key)) literalKeys.set(key, []);
    literalKeys.get(key).push(path.relative(root, file));
  }
}
// 允许 'prefix.' + value 形式的动态键，但前缀必须至少匹配一个文案键
const unknownKeys = [...literalKeys.keys()].filter(key => (
  key.endsWith('.') ? !zhKeys.some(candidate => candidate.startsWith(key)) : !(key in zh)
));
assert.deepEqual(
  unknownKeys.map(key => key + '（' + literalKeys.get(key)[0] + '）'),
  [],
  '源码引用了不存在的文案键',
);

// Vue 模板中不允许硬编码中文，界面文案必须走 i18n
const hardcoded = [];
for (const file of sourceFiles.filter(entry => entry.endsWith('.vue'))) {
  const source = fs.readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const start = source.indexOf('<template>');
  const end = source.lastIndexOf('</template>');
  if (start < 0 || end <= start) continue;
  const template = source.slice(start, end);
  template.split(/\r?\n/).forEach((line, index) => {
    if (/[\u4e00-\u9fff]/.test(line)) hardcoded.push(path.relative(root, file) + '（模板第 ' + (index + 1) + ' 行）：' + line.trim().slice(0, 60));
  });
}
assert.deepEqual(hardcoded, [], 'Vue 模板存在硬编码中文');

console.log('i18n tests passed: ' + zhKeys.length + ' keys, ' + literalKeys.size + ' literal references, ' + sourceFiles.length + ' source files scanned');
