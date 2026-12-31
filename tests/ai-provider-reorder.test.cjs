'use strict';

// 模型提供商与未配置预设拖动排序纯函数单测（src/main/ai.js reorderProvidersById / reorderPresetsById）：
// 1) 合法排列：按 ids 重排、不修改入参、保留对象引用；
// 2) 空列表：[] 对 [] 合法；
// 3) 非法输入：非数组、长度不符、重复 id、非字符串 id → invalidProviderAction；
// 4) 未知 id → providerRemoved，且不会产生部分排序；
// 5) 未配置预设顺序：必须恰好是全部非自定义预设 id 的完整排列，否则 invalidProviderAction。

const assert = require('node:assert');
const { reorderProvidersById, reorderPresetsById } = require('../src/main/ai');
const presets = require('../src/shared/ai-providers.json');
const { t } = require('../src/main/i18n');

const providers = [
  { id: 'a', name: 'A' },
  { id: 'b', name: 'B' },
  { id: 'c', name: 'C' },
];
const snapshot = providers.map(item => item.id);

// 1) 合法排列
const moved = reorderProvidersById(providers, ['c', 'a', 'b']);
assert.deepStrictEqual(moved.map(item => item.id), ['c', 'a', 'b']);
assert.strictEqual(moved[0], providers[2], '应保留原对象引用');
assert.deepStrictEqual(providers.map(item => item.id), snapshot, '不应修改入参顺序');
assert.deepStrictEqual(reorderProvidersById(providers, ['a', 'b', 'c']).map(item => item.id), ['a', 'b', 'c'], '原顺序应合法');

// 2) 空列表
assert.deepStrictEqual(reorderProvidersById([], []), []);

// 3) 非法输入
const invalid = [
  undefined,
  null,
  'a,b,c',
  ['a', 'b'],
  ['a', 'b', 'c', 'd'],
  ['a', 'a', 'b'],
  ['a', 'b', 1],
  ['a', 'b', ''],
  ['a', 'b', null],
];
for (const ids of invalid) {
  assert.throws(
    () => reorderProvidersById(providers, ids),
    error => error instanceof Error && error.message === t('ai.error.invalidProviderAction'),
    `应拒绝非法 ids: ${JSON.stringify(ids)}`
  );
}

// 4) 未知 id
assert.throws(
  () => reorderProvidersById(providers, ['a', 'x', 'c']),
  error => error instanceof Error && error.message === t('ai.error.providerRemoved')
);

// 5) 未配置预设顺序
const presetIds = presets.filter(item => item.id !== 'custom').map(item => item.id);
const reversedPresets = [...presetIds].reverse();
const presetResult = reorderPresetsById(reversedPresets);
assert.deepStrictEqual(presetResult, reversedPresets, '合法排列应按原样返回');
assert.notStrictEqual(presetResult, reversedPresets, '应返回新数组，避免共享入参引用');
assert.deepStrictEqual(presetIds, presets.filter(item => item.id !== 'custom').map(item => item.id), '不应修改预设定义');
assert.deepStrictEqual(reorderPresetsById(presetIds), presetIds, '默认顺序应合法');

const invalidPresets = [
  undefined,
  null,
  'openai,deepseek',
  presetIds.slice(1),
  [...presetIds, 'custom'],
  presetIds.map((id, index) => index === 0 ? 'custom' : id),
  presetIds.map((id, index) => index === 0 ? presetIds[1] : id),
  presetIds.map((id, index) => index === 0 ? 'unknown' : id),
  presetIds.map((id, index) => index === 0 ? 1 : id),
  presetIds.map((id, index) => index === 0 ? '' : id),
];
for (const ids of invalidPresets) {
  assert.throws(
    () => reorderPresetsById(ids),
    error => error instanceof Error && error.message === t('ai.error.invalidProviderAction'),
    `应拒绝非法预设顺序: ${JSON.stringify(ids)}`
  );
}

console.log('ai-provider-reorder: ok');
