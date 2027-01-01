const assert = require('node:assert/strict');
const zh = require('../src/shared/i18n/zh-CN.json');
const { address, searchUrl } = require('../src/main/address');
const { matchAddressCommands, addressCommands } = require('../src/main/address-commands');
const {
  tabSearchMode,
  matchTabSuggestions,
  suggestionEngineKind,
  fetchSearchSuggestions,
  matchAddressSuggestions,
} = require('../src/main/address-suggestions');

function main() {
  assert.deepStrictEqual(tabSearchMode('@tab example'), { active: true, term: 'example' });
  assert.deepStrictEqual(tabSearchMode('@TAB'), { active: true, term: '' });
  assert.deepStrictEqual(tabSearchMode('%docs'), { active: true, term: 'docs' });
  assert.deepStrictEqual(tabSearchMode('example'), { active: false, term: '' });
  assert.deepStrictEqual(tabSearchMode('@tabs example'), { active: false, term: '' });

  const tabs = [
    { id: 1, title: 'Example Domain', url: 'https://example.com/' },
    { id: 2, title: 'Docs', url: 'https://docs.example.org/guide' },
    { id: 3, title: 'News', url: 'https://news.test/' },
  ];
  assert.deepStrictEqual(matchTabSuggestions('example', tabs).map(row => [row.type, row.tabId, row.title]), [
    ['tab', 1, 'Example Domain'],
    ['tab', 2, 'Docs'],
  ]);
  assert.strictEqual(matchTabSuggestions('', tabs).length, 3);
  assert.deepStrictEqual(matchTabSuggestions('missing', tabs), []);

  assert.strictEqual(suggestionEngineKind({ id: 'google', kind: 'search', template: 'https://www.google.com/search?q={query}' }), 'google');
  assert.strictEqual(suggestionEngineKind({ id: 'bing', kind: 'search', template: 'https://www.bing.com/search?q={query}' }), 'bing');
  assert.strictEqual(suggestionEngineKind({ id: 'chatgpt', kind: 'ai', template: 'https://chatgpt.com/?q={query}' }), '');
  assert.strictEqual(suggestionEngineKind({ id: 'custom', kind: 'search', template: 'https://search.example/?q={query}' }), '');

  const commandMatches = matchAddressCommands('设置', key => zh[key] ?? key);
  assert.ok(commandMatches.some(command => command.id === 'open-settings'));
  assert.strictEqual(matchAddressCommands('', key => zh[key] ?? key).length, addressCommands.length);
  assert.ok(matchAddressCommands('cache', key => zh[key] ?? key).some(command => command.id === 'clear-cache'));

  assert.strictEqual(searchUrl('a b', { template: 'https://www.google.com/search?q={query}' }), 'https://www.google.com/search?q=a%20b');
  assert.strictEqual(searchUrl('a b', 'Bing'), 'https://www.bing.com/search?q=a%20b');
  assert.strictEqual(address('example.com'), 'https://example.com/');
  assert.strictEqual(address('hello world'), 'https://www.google.com/search?q=hello%20world');

  const local = matchAddressSuggestions({
    query: 'example',
    history: { suggest: () => [{ title: 'Example', url: 'https://example.com/', visitedAt: 10 }] },
    bookmarks: [],
    internalPages: new Map(),
    resolveAddress: value => address(value),
  });
  assert.strictEqual(local[0].type, 'input');

  return (async () => {
    let requested = '';
    const mockFetch = async url => {
      requested = url;
      return { ok: true, json: async () => ['test', ['test one', 'test two', 'test one', '']] };
    };
    const terms = await fetchSearchSuggestions('google', 'test', 'zh-CN', mockFetch);
    assert.deepStrictEqual(terms, ['test one', 'test two']);
    assert.match(requested, /suggestqueries\.google\.com/);
    assert.match(requested, /q=test/);
    assert.match(requested, /hl=zh-CN/);

    const failingFetch = async () => ({ ok: false, json: async () => [] });
    assert.deepStrictEqual(await fetchSearchSuggestions('bing', 'test', 'en-US', failingFetch), []);
    const throwingFetch = async () => { throw new Error('offline'); };
    assert.deepStrictEqual(await fetchSearchSuggestions('bing', 'test', 'en-US', throwingFetch), []);
    assert.deepStrictEqual(await fetchSearchSuggestions('', 'test', 'en-US', mockFetch), []);
    console.log('address-tools tests passed');
  })();
}

main();
