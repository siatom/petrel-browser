'use strict';

// C3 稳定前缀与 Prompt 缓存单测：技能站点匹配 / 技能段裁剪与预算 / 系统提示段顺序与字节稳定 / LRU 摘要缓存 / 前缀哈希。
const assert = require('node:assert');
const { TOKEN_BUDGET } = require('../src/shared/agent-budget');
const { estimateTextTokens } = require('../src/main/agent-budget');
const {
  SKILLS_SECTION_MAX_CHARS,
  SKILLS_SECTION_MAX_TOKENS,
  SKILLS_EMPTY_HINT,
  SKILL_DESCRIPTION_MAX_CHARS,
  SKILL_OTHER_DESCRIPTION_MAX_CHARS,
  DEFAULT_MAX_OTHERS,
  TRUNCATE_MARKER,
  SYSTEM_SECTIONS,
  DEFAULT_PROMPT_CACHE_MAX_ENTRIES,
  normalizeSite,
  matchSkillUrl,
  buildSkillsSection,
  composeSystemPrompt,
  createPromptCache,
  promptPrefixHash,
  truncateChars,
} = require('../src/main/agent-prompt');

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

function skill(partial) {
  return {
    name: 'S',
    enabled: true,
    description: '',
    instructions: 'do something',
    sites: [],
    ...partial,
  };
}

function countOccurrences(text, sub) {
  let count = 0;
  let index = 0;
  while ((index = text.indexOf(sub, index)) !== -1) {
    count++;
    index += sub.length;
  }
  return count;
}

// ---------------------------------------------------------------------------
// matchSkillUrl
// ---------------------------------------------------------------------------

function testMatchSkillUrl() {
  // 仅启用技能可匹配
  assert.strictEqual(matchSkillUrl(skill({ enabled: false, sites: ['example.com'] }), 'https://example.com/'), false);
  assert.strictEqual(matchSkillUrl(null, 'https://example.com/'), false);
  assert.strictEqual(matchSkillUrl(undefined, 'https://example.com/'), false);

  // `*.example.com`：含自身与子域，不含同名后缀伪造域
  const wildcard = skill({ sites: ['*.example.com'] });
  assert.strictEqual(matchSkillUrl(wildcard, 'https://example.com/'), true, '*.example.com 应匹配 example.com 自身');
  assert.strictEqual(matchSkillUrl(wildcard, 'https://example.com/a/b?x=1'), true);
  assert.strictEqual(matchSkillUrl(wildcard, 'https://sub.example.com/'), true, '应匹配子域');
  assert.strictEqual(matchSkillUrl(wildcard, 'https://a.b.example.com/x'), true, '应匹配多级子域');
  assert.strictEqual(matchSkillUrl(wildcard, 'https://notexample.com/'), false);
  assert.strictEqual(matchSkillUrl(wildcard, 'https://example.com.evil.com/'), false);
  assert.strictEqual(matchSkillUrl(wildcard, 'https://example.org/'), false);

  // `example.com`：主机匹配（含子域）
  const hostOnly = skill({ sites: ['example.com'] });
  assert.strictEqual(matchSkillUrl(hostOnly, 'https://example.com/'), true);
  assert.strictEqual(matchSkillUrl(hostOnly, 'https://sub.example.com/path'), true);
  assert.strictEqual(matchSkillUrl(hostOnly, 'http://example.com:8080/'), true, '规则不带端口时应忽略 URL 端口');
  assert.strictEqual(matchSkillUrl(hostOnly, 'https://example.org/'), false);
  assert.strictEqual(matchSkillUrl(hostOnly, 'https://notexample.com/'), false);
  // 规则显式带端口时按 host:port 匹配
  const portSkill = skill({ sites: ['localhost:3000'] });
  assert.strictEqual(matchSkillUrl(portSkill, 'http://localhost:3000/dashboard'), true);
  assert.strictEqual(matchSkillUrl(portSkill, 'http://localhost:3001/dashboard'), false);
  assert.strictEqual(matchSkillUrl(portSkill, 'http://sub.localhost:3000/'), true, '带端口的主机规则同样按 host:port 后缀匹配子域');

  // `example.com/path`：路径前缀匹配（该路径自身及其子路径），不得前缀误匹配同前缀其他路径
  const pathSkill = skill({ sites: ['example.com/path'] });
  assert.strictEqual(matchSkillUrl(pathSkill, 'https://example.com/path'), true);
  assert.strictEqual(matchSkillUrl(pathSkill, 'https://example.com/path/'), true, '尾斜杠应归一化');
  assert.strictEqual(matchSkillUrl(pathSkill, 'https://example.com/path/deep/page'), true, '子路径应匹配');
  assert.strictEqual(matchSkillUrl(pathSkill, 'https://example.com/path?q=1#hash'), true, '查询串/哈希应忽略');
  assert.strictEqual(matchSkillUrl(pathSkill, 'https://example.com/other'), false);
  assert.strictEqual(matchSkillUrl(pathSkill, 'https://example.com/pathology'), false, '不得按字符串前缀误匹配');
  assert.strictEqual(matchSkillUrl(pathSkill, 'https://example.com/'), false);
  assert.strictEqual(matchSkillUrl(pathSkill, 'https://sub.example.com/path'), false, '带路径规则不做子域匹配');
  assert.strictEqual(matchSkillUrl(pathSkill, 'https://example.com:8443/path/x'), true, '路径规则同样忽略 URL 端口');

  // 大小写不敏感
  const upper = skill({ sites: ['Example.COM/Path'] });
  assert.strictEqual(matchSkillUrl(upper, 'https://example.com/path'), true);
  assert.strictEqual(matchSkillUrl(upper, 'https://EXAMPLE.com/PATH/Sub'), true);
  assert.strictEqual(matchSkillUrl(skill({ sites: ['EXAMPLE.COM'] }), 'https://example.com/'), true);

  // 规则写法容错：协议前缀 / 尾斜杠 / 查询串 / 空白
  assert.strictEqual(matchSkillUrl(skill({ sites: ['  https://example.com/path/?x=1#y  '] }), 'https://example.com/path'), true);
  assert.strictEqual(matchSkillUrl(skill({ sites: ['HTTPS://WWW.Example.com/'] }), 'https://www.example.com/'), true);

  // 多站点规则：任一命中即可
  const multi = skill({ sites: ['foo.com', 'example.com/docs'] });
  assert.strictEqual(matchSkillUrl(multi, 'https://foo.com/'), true);
  assert.strictEqual(matchSkillUrl(multi, 'https://example.com/docs/intro'), true);
  assert.strictEqual(matchSkillUrl(multi, 'https://example.com/'), false);

  // 空规则 / 非法输入
  assert.strictEqual(matchSkillUrl(skill({ sites: [] }), 'https://example.com/'), false);
  assert.strictEqual(matchSkillUrl(skill({ sites: undefined }), 'https://example.com/'), false);
  assert.strictEqual(matchSkillUrl(skill({ sites: ['   '] }), 'https://example.com/'), false);
  assert.strictEqual(matchSkillUrl(hostOnly, 'not a url'), false);
  assert.strictEqual(matchSkillUrl(hostOnly, ''), false);
  assert.strictEqual(matchSkillUrl(hostOnly, null), false);
  assert.strictEqual(matchSkillUrl(hostOnly, undefined), false);

  // normalizeSite 规则
  assert.strictEqual(normalizeSite(' HTTPS://Example.com/Path/?a=1#b '), 'example.com/path');
  assert.strictEqual(normalizeSite('example.com///'), 'example.com');
  assert.strictEqual(normalizeSite(null), '');
}

// ---------------------------------------------------------------------------
// buildSkillsSection
// ---------------------------------------------------------------------------

function testSkillsSectionEmpty() {
  assert.strictEqual(SKILLS_SECTION_MAX_CHARS, 7500);
  assert.strictEqual(SKILLS_SECTION_MAX_TOKENS, TOKEN_BUDGET.segments.systemSkills);
  assert.strictEqual(SKILLS_SECTION_MAX_TOKENS, 2500);
  assert.strictEqual(SKILL_DESCRIPTION_MAX_CHARS, 400);
  assert.strictEqual(SKILL_OTHER_DESCRIPTION_MAX_CHARS, 80);
  assert.strictEqual(DEFAULT_MAX_OTHERS, 20);

  const empty = buildSkillsSection({ skills: [], pageInfo: { url: 'https://example.com/' } });
  assert.strictEqual(empty, SKILLS_EMPTY_HINT);
  assert.ok(empty.includes('save_skill'), '无技能提示应包含 save_skill 引导');

  // 默认参数 / 非数组 / 仅禁用技能 → 同一提示
  assert.strictEqual(buildSkillsSection(), SKILLS_EMPTY_HINT);
  assert.strictEqual(buildSkillsSection(null), SKILLS_EMPTY_HINT);
  assert.strictEqual(buildSkillsSection({ skills: 'oops' }), SKILLS_EMPTY_HINT);
  const disabledOnly = buildSkillsSection({
    skills: [skill({ name: 'D1', enabled: false, sites: ['example.com'], instructions: 'secret' })],
    pageInfo: { url: 'https://example.com/' },
  });
  assert.strictEqual(disabledOnly, SKILLS_EMPTY_HINT, '只有禁用技能时等同无技能');
}

function testSkillsInjectionAndTruncation() {
  // 4 个匹配当前页面的技能，正文均超过 1500 字符（ASCII，避免 token 预算先于字符截断生效）
  const bodyLong = 'step open dashboard and click export button then wait for download finish. '.repeat(80); // ~4200 字符
  assert.ok(bodyLong.length > 3000);
  const descLong = 'D'.repeat(600);
  const skills = [
    skill({ name: 'Alpha', description: descLong, instructions: bodyLong, sites: ['example.com'] }),
    skill({ name: 'Beta', description: 'beta desc', instructions: bodyLong, sites: ['*.example.com'] }),
    skill({ name: 'Gamma', instructions: bodyLong, sites: ['example.com/path'] }),
    skill({ name: 'Delta', description: 'delta desc', instructions: 'short delta body', sites: ['example.com'] }),
  ];
  const section = buildSkillsSection({ skills, pageInfo: { url: 'https://example.com/path/x' } });

  // 注入 ≤ maxInjected（默认 3）个：只有前 3 个匹配技能以 ### 标题注入正文
  assert.strictEqual(countOccurrences(section, '\n### '), 3, '匹配技能注入应 ≤ 3 个\n' + section.slice(0, 300));
  assert.ok(section.includes('### Alpha — '));
  assert.ok(section.includes('### Beta — beta desc'));
  assert.ok(section.includes('### Gamma\n'));
  assert.ok(!section.includes('### Delta'), '第 4 个匹配技能不应注入正文');
  // 超出注入上限的匹配技能退化为「其余启用技能」列表项（仅名称+描述+站点）
  assert.ok(section.includes('- Delta：delta desc（example.com）'), '超出注入上限的匹配技能应退化为简短列表项');
  assert.ok(section.includes('其他已启用技能：'), '存在超限匹配技能时使用通用「其他已启用技能」标题');
  assert.ok(!section.includes('当前页面未匹配'), '不存在未匹配技能时不应出现「未匹配」标题');

  // 每个注入正文 ≤ 1500 字符（截断标记计入上限），源正文被截断并带标记
  // 注：截断标记以换行开头，因此按「适用站点：<...>\n」到下一个空行之间提取完整正文（含标记）
  const bodies = [];
  let cursor = 0;
  while ((cursor = section.indexOf('适用站点：', cursor)) !== -1) {
    const lineEnd = section.indexOf('\n', cursor);
    const bodyStart = lineEnd + 1;
    const bodyEnd = section.indexOf('\n\n', bodyStart);
    bodies.push(section.slice(bodyStart, bodyEnd));
    cursor = bodyEnd;
  }
  assert.strictEqual(bodies.length, 3, '应有 3 个注入技能正文');
  for (const body of bodies) {
    assert.ok(body.length <= TOKEN_BUDGET.skills.maxCharsPerSkill, `注入正文长度 ${body.length} 应 ≤ 1500`);
    assert.strictEqual(body.length, TOKEN_BUDGET.skills.maxCharsPerSkill, '超长正文应截断到恰好 1500 字符（含标记）');
    assert.ok(body.endsWith(TRUNCATE_MARKER), '截断正文应以截断标记结尾');
  }

  // 描述截断 400 字符（标题行内截断标记同样含换行，用区间提取）
  const headingStart = section.indexOf('### Alpha — ');
  const headingEnd = section.indexOf('\n适用站点：', headingStart);
  const descPart = section.slice(headingStart + '### Alpha — '.length, headingEnd);
  assert.ok(descPart.length <= SKILL_DESCRIPTION_MAX_CHARS, `描述 ${descPart.length} 应 ≤ 400`);
  assert.strictEqual(descPart.length, SKILL_DESCRIPTION_MAX_CHARS);
  assert.ok(descPart.endsWith(TRUNCATE_MARKER));

  // 站点展示
  assert.ok(section.includes('适用站点：example.com\n'), 'Alpha 站点应展示');
  assert.ok(section.includes('适用站点：*.example.com\n'));
  assert.ok(section.includes('适用站点：example.com/path\n'));
  // 未匹配标题说明存在时正确
  const withUnmatched = buildSkillsSection({
    skills: [
      skill({ name: 'M', instructions: 'match', sites: ['example.com'] }),
      skill({ name: 'U', instructions: 'unmatched', sites: ['other.com'] }),
    ],
    pageInfo: { url: 'https://example.com/' },
  });
  assert.ok(withUnmatched.includes('当前页面匹配的技能：'));
  assert.ok(withUnmatched.includes('其他已启用技能（当前页面未匹配）：'));
  assert.ok(withUnmatched.includes('- U（other.com）'), '无描述技能列表项格式');

  // 整段预算内
  assert.ok(section.length <= SKILLS_SECTION_MAX_CHARS);
  assert.ok(estimateTextTokens(section) <= SKILLS_SECTION_MAX_TOKENS);
}

function testSkillsInjectedCountOption() {
  const skills = [
    skill({ name: 'A', instructions: 'body a', sites: ['example.com'] }),
    skill({ name: 'B', instructions: 'body b', sites: ['example.com'] }),
    skill({ name: 'C', instructions: 'body c', sites: ['example.com'] }),
    skill({ name: 'D', instructions: 'body d', sites: ['example.com'] }),
  ];
  const one = buildSkillsSection({ skills, pageInfo: { url: 'https://example.com/' }, maxInjected: 1 });
  assert.strictEqual(countOccurrences(one, '\n### '), 1);
  assert.ok(one.includes('### A'));
  assert.ok(!one.includes('### B'));
  assert.ok(one.includes('- B（example.com）') && one.includes('- C（example.com）') && one.includes('- D（example.com）'), '其余匹配技能应退化为列表项');

  const none = buildSkillsSection({ skills, pageInfo: { url: 'https://example.com/' }, maxInjected: 0 });
  assert.strictEqual(countOccurrences(none, '\n### '), 0, 'maxInjected=0 不注入任何正文');
  assert.ok(none.includes('其他已启用技能：'));
  assert.ok(none.includes('- A（example.com）') && none.includes('- D（example.com）'));

  // 每个正文 ≤ maxCharsPerSkill 自定义值
  const tiny = buildSkillsSection({ skills, pageInfo: { url: 'https://example.com/' }, maxCharsPerSkill: 4 });
  const bodyLine = tiny.split('\n')[tiny.split('\n').indexOf('适用站点：example.com') + 1];
  assert.ok(bodyLine.length <= 4, `maxCharsPerSkill=4 时正文长度 ${bodyLine.length} 应 ≤ 4`);

  // 非法 maxInjected / maxCharsPerSkill 回退默认
  const fallbackInjected = buildSkillsSection({ skills, pageInfo: { url: 'https://example.com/' }, maxInjected: 'x', maxCharsPerSkill: NaN });
  assert.strictEqual(countOccurrences(fallbackInjected, '\n### '), 3, '非法 maxInjected 回退默认 3');
}

function testSkillsOthersList() {
  const skills = [];
  for (let i = 0; i < 30; i++) {
    skills.push(skill({ name: 'K' + String(i).padStart(2, '0'), description: 'x', instructions: 'do', sites: ['other.com'] }));
  }
  const listed = buildSkillsSection({ skills, pageInfo: { url: 'https://example.com/' } });
  const itemLines = listed.split('\n').filter(line => line.startsWith('- '));
  assert.strictEqual(itemLines.length, 20, '其余启用技能列表应 ≤ 20 个');
  assert.strictEqual(DEFAULT_MAX_OTHERS, 20);
  assert.ok(listed.includes('- K00：x（other.com）'));
  assert.ok(listed.includes('- K19：x（other.com）'));
  assert.ok(!listed.includes('K20'), '超出 20 个的技能不应出现');
  assert.ok(listed.includes('其他已启用技能（当前页面未匹配）：'));

  const three = buildSkillsSection({ skills, pageInfo: { url: 'https://example.com/' }, maxOthers: 3 });
  assert.strictEqual(three.split('\n').filter(line => line.startsWith('- ')).length, 3, 'maxOthers=3 时列表应只有 3 项');
  assert.ok(three.includes('- K02：x（other.com）'));
  assert.ok(!three.includes('K03'));

  const zero = buildSkillsSection({ skills, pageInfo: { url: 'https://example.com/' }, maxOthers: 0 });
  assert.strictEqual(zero.split('\n').filter(line => line.startsWith('- ')).length, 0);
  assert.ok(zero.includes('## 技能（Skills）'));

  // 其他技能描述截断 80 字符
  const longDesc = buildSkillsSection({
    skills: [
      skill({ name: 'M', instructions: 'm', sites: ['example.com'] }),
      skill({ name: 'O', description: 'z'.repeat(200), instructions: 'o', sites: ['other.com'] }),
    ],
    pageInfo: { url: 'https://example.com/' },
  });
  const otherStart = longDesc.indexOf('- O：');
  const otherEnd = longDesc.indexOf('（other.com）', otherStart);
  const desc = longDesc.slice(otherStart + '- O：'.length, otherEnd);
  assert.ok(desc.length <= 80, `其他技能描述长度 ${desc.length} 应 ≤ 80`);
  assert.strictEqual(desc.length, 80);
  assert.ok(desc.endsWith(TRUNCATE_MARKER));

  // 缺省站点展示「不限」，无描述时省略描述
  const plain = buildSkillsSection({ skills: [skill({ name: 'NoSite', description: '', instructions: 'x', sites: [] })], pageInfo: null });
  assert.ok(plain.includes('- NoSite（不限）'));
  // pageInfo 为 null 时不注入匹配技能
  assert.ok(!plain.includes('当前页面匹配的技能'));
  assert.strictEqual(countOccurrences(plain, '\n### '), 0);
}

function testSkillsBudgetCaps() {
  // 1) 默认预算：中文长技能触发 token 上限（2500 tokens）且不超过字符上限
  const zhBody = '中文技能说明步骤'.repeat(1200); // 9600 字符
  const zhSkills = [];
  for (let i = 0; i < 3; i++) {
    zhSkills.push(skill({ name: '中文技能' + i, description: '描述'.repeat(300), instructions: zhBody, sites: ['example.com'] }));
  }
  for (let i = 0; i < 25; i++) {
    zhSkills.push(skill({ name: '其他' + i, description: '说明'.repeat(100), instructions: zhBody, sites: ['other.com'] }));
  }
  deepFreeze(zhSkills);
  const snapshot = JSON.stringify(zhSkills);
  const heavy = buildSkillsSection({ skills: zhSkills, pageInfo: { url: 'https://example.com/' } });
  assert.ok(heavy.length <= SKILLS_SECTION_MAX_CHARS, `中文重负载段落长度 ${heavy.length} 应 ≤ ${SKILLS_SECTION_MAX_CHARS}`);
  assert.ok(estimateTextTokens(heavy) <= SKILLS_SECTION_MAX_TOKENS, `中文重负载段落 tokens ${estimateTextTokens(heavy)} 应 ≤ ${SKILLS_SECTION_MAX_TOKENS}`);
  assert.ok(heavy.endsWith(TRUNCATE_MARKER), '总长超预算时应带截断标记');
  assert.ok(heavy.startsWith('## 技能（Skills）'), '保留段落头部');
  assert.strictEqual(JSON.stringify(zhSkills), snapshot, '不得修改入参 skills');

  // 2) 字符上限路径：ASCII 内容（token 密度低），总长超 7500 字符触发字符截断
  const asciiBody = 'export the report and wait for the download to finish. '.repeat(40); // ~2080 字符
  const asciiSkills = [];
  for (let i = 0; i < 3; i++) {
    asciiSkills.push(skill({ name: 'LongName' + i, description: '', instructions: asciiBody, sites: ['example.com'] }));
  }
  const longName = 'N'.repeat(120);
  for (let i = 0; i < 25; i++) {
    asciiSkills.push(skill({ name: longName + i, description: longName, instructions: 'x', sites: ['other.com'] }));
  }
  const charCapped = buildSkillsSection({ skills: asciiSkills, pageInfo: { url: 'https://example.com/' } });
  assert.strictEqual(charCapped.length, SKILLS_SECTION_MAX_CHARS, 'ASCII 重负载应先触发 7500 字符上限');
  assert.ok(estimateTextTokens(charCapped) <= SKILLS_SECTION_MAX_TOKENS);
  assert.ok(charCapped.endsWith(TRUNCATE_MARKER));

  // 3) 自定义更小预算（maxChars / maxTokens）
  const customChars = buildSkillsSection({ skills: zhSkills, pageInfo: { url: 'https://example.com/' }, maxChars: 300, maxTokens: 1000000 });
  assert.ok(customChars.length <= 300, `maxChars=300 时段落长度 ${customChars.length} 应 ≤ 300`);
  assert.ok(customChars.endsWith(TRUNCATE_MARKER));
  const customTokens = buildSkillsSection({ skills: zhSkills, pageInfo: { url: 'https://example.com/' }, maxTokens: 80, maxChars: 100000 });
  assert.ok(estimateTextTokens(customTokens) <= 80, `maxTokens=80 时段落 tokens ${estimateTextTokens(customTokens)} 应 ≤ 80`);
  // 极端预算：连标记都放不下
  const extreme = buildSkillsSection({ skills: zhSkills, pageInfo: { url: 'https://example.com/' }, maxTokens: 1, maxChars: 100000 });
  assert.ok(estimateTextTokens(extreme) <= 1);
  assert.ok(extreme.length < 10);

  // 4) 预算内的普通段落不受影响（不出现截断标记）
  const normal = buildSkillsSection({
    skills: [skill({ name: 'N', description: 'd', instructions: 'open page and click login', sites: ['example.com'] })],
    pageInfo: { url: 'https://example.com/' },
  });
  assert.ok(!normal.endsWith(TRUNCATE_MARKER));
  assert.ok(normal.includes('open page and click login'));
}

function testSkillsDeterminismAndDisabled() {
  const skills = [
    skill({ name: 'On1', description: 'd1', instructions: 'i1', sites: ['example.com'] }),
    skill({ name: 'Off', enabled: false, description: 'off-desc', instructions: 'off-body', sites: ['example.com'] }),
    skill({ name: 'On2', description: 'd2', instructions: 'i2', sites: ['other.com'] }),
  ];
  const pageInfo = { url: 'https://example.com/a', title: 'Title' };
  deepFreeze(skills);
  deepFreeze(pageInfo);
  const first = buildSkillsSection({ skills, pageInfo });
  const second = buildSkillsSection({ skills, pageInfo });
  assert.strictEqual(first, second, '相同入参应逐字节一致');
  assert.ok(!first.includes('Off'), '禁用技能不应注入或列出');
  assert.ok(!first.includes('off-body'));
  assert.ok(first.includes('On1') && first.includes('On2'));
  // 顺序不随对象键序/额外字段变化
  const reordered = skills.map(item => ({ sites: item.sites, instructions: item.instructions, description: item.description, enabled: item.enabled, name: item.name }));
  assert.strictEqual(buildSkillsSection({ skills: reordered, pageInfo }), first, '技能对象键序不影响输出');
}

// ---------------------------------------------------------------------------
// composeSystemPrompt
// ---------------------------------------------------------------------------

function testComposeSystemPrompt() {
  assert.deepStrictEqual(Array.from(SYSTEM_SECTIONS), ['core', 'skills', 'autoContext', 'volatile']);
  assert.ok(Object.isFrozen(SYSTEM_SECTIONS));

  const core = 'CORE 规则';
  const skills = 'SKILLS 段';
  const autoContext = 'AUTO 上下文';
  const volatile = '当前页面：标题 / URL';

  const prompt = composeSystemPrompt({ core, skills, autoContext, volatile });
  assert.strictEqual(prompt, [core, skills, autoContext, volatile].join('\n\n'), '段顺序应为 core → skills → autoContext → volatile，段间 \\n\\n');
  assert.ok(prompt.startsWith(core + '\n\n' + skills + '\n\n' + autoContext + '\n\n' + volatile));

  // 空段省略：'', 纯空白, null, undefined, 非字符串
  assert.strictEqual(composeSystemPrompt({ core: 'A', skills: '', autoContext: '   ', volatile: 'B' }), 'A\n\nB');
  assert.strictEqual(composeSystemPrompt({ core: 'A' }), 'A');
  assert.strictEqual(composeSystemPrompt({ skills: 'S', volatile: 'V' }), 'S\n\nV');
  assert.strictEqual(composeSystemPrompt({ core: 'A', autoContext: '\n\t ', volatile: null }), 'A');
  assert.strictEqual(composeSystemPrompt({ core: 123, skills: { a: 1 }, autoContext: 'C' }), 'C', '非字符串段忽略');
  assert.strictEqual(composeSystemPrompt(), '');
  assert.strictEqual(composeSystemPrompt(null), '');
  assert.strictEqual(composeSystemPrompt({}), '');

  // 相同入参逐字节一致
  const a = composeSystemPrompt({ core, skills, autoContext, volatile });
  const b = composeSystemPrompt({ core, skills, autoContext, volatile });
  assert.strictEqual(a, b);
  assert.strictEqual(Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')), 0);
  // 键顺序不影响输出
  assert.strictEqual(composeSystemPrompt({ volatile, autoContext, skills, core }), a);

  // volatile 变化不影响稳定前缀（前段为完全一致的前缀子串）
  const stablePrefix = composeSystemPrompt({ core, skills, autoContext });
  assert.ok(a.startsWith(stablePrefix), '稳定前缀应为 core+skills+autoContext');
  const p1 = composeSystemPrompt({ core, skills, autoContext, volatile: '页面 A https://a.example.com' });
  const p2 = composeSystemPrompt({ core, skills, autoContext, volatile: '页面 B https://b.example.com?t=12345' });
  assert.notStrictEqual(p1, p2);
  assert.ok(p1.startsWith(stablePrefix) && p2.startsWith(stablePrefix), 'volatile 变化后稳定前缀必须逐字节不变');
  assert.strictEqual(p1.slice(0, stablePrefix.length), p2.slice(0, stablePrefix.length));
  assert.strictEqual(promptPrefixHash(p1.slice(0, stablePrefix.length)), promptPrefixHash(p2.slice(0, stablePrefix.length)), '稳定前缀 hash 应一致');
  assert.notStrictEqual(promptPrefixHash(p1), promptPrefixHash(p2), '含 volatile 的完整提示 hash 应随动态内容变化');

  // 稳定前缀 + volatile 组合：与完整 compose 结果一致
  const combined = composeSystemPrompt({
    core,
    skills,
    autoContext,
    volatile: '页面 A https://a.example.com',
  });
  assert.strictEqual(combined, stablePrefix + '\n\n' + '页面 A https://a.example.com');
}

// ---------------------------------------------------------------------------
// createPromptCache
// ---------------------------------------------------------------------------

function testPromptCacheBasics() {
  const cache = createPromptCache();
  assert.deepStrictEqual(cache.stats(), { size: 0, hits: 0, misses: 0, evictions: 0, maxEntries: DEFAULT_PROMPT_CACHE_MAX_ENTRIES });
  assert.strictEqual(DEFAULT_PROMPT_CACHE_MAX_ENTRIES, 8);

  assert.strictEqual(cache.has('a'), false);
  assert.strictEqual(cache.get('a'), undefined);
  assert.deepStrictEqual(cache.stats(), { size: 0, hits: 0, misses: 1, evictions: 0, maxEntries: 8 });

  assert.strictEqual(cache.set('a', 'A'), 'A');
  assert.strictEqual(cache.has('a'), true);
  assert.strictEqual(cache.get('a'), 'A');
  assert.deepStrictEqual(cache.stats(), { size: 1, hits: 1, misses: 1, evictions: 0, maxEntries: 8 });

  // has 不计入命中/未命中，也不改变 LRU 顺序
  assert.strictEqual(cache.has('a'), true);
  assert.strictEqual(cache.has('zzz'), false);
  assert.strictEqual(cache.stats().hits, 1);
  assert.strictEqual(cache.stats().misses, 1);

  // stats 返回副本
  const stats = cache.stats();
  stats.size = 999;
  stats.hits = 999;
  assert.strictEqual(cache.stats().size, 1);
  assert.strictEqual(cache.stats().hits, 1);
}

function testPromptCacheLRU() {
  const cache = createPromptCache({ maxEntries: 2 });
  cache.set('a', 1);
  cache.set('b', 2);
  // 访问 a 刷新为最近使用，b 变为最旧
  assert.strictEqual(cache.get('a'), 1);
  cache.set('c', 3);
  assert.deepStrictEqual(cache.stats(), { size: 2, hits: 1, misses: 0, evictions: 1, maxEntries: 2 });
  assert.strictEqual(cache.has('a'), true, '被访问过的 a 应保留');
  assert.strictEqual(cache.has('b'), false, '最旧的 b 应被淘汰');
  assert.strictEqual(cache.has('c'), true);
  assert.strictEqual(cache.get('b'), undefined);
  assert.strictEqual(cache.stats().misses, 1);

  // set 已存在键刷新顺序且不触发淘汰
  const c2 = createPromptCache({ maxEntries: 2 });
  c2.set('a', 1);
  c2.set('b', 2);
  c2.set('a', 10);
  assert.strictEqual(c2.stats().evictions, 0);
  assert.strictEqual(c2.get('a'), 10);
  c2.set('c', 3);
  assert.strictEqual(c2.has('b'), false, 'b 最旧应被淘汰');
  assert.strictEqual(c2.has('a'), true);
  assert.deepStrictEqual(c2.stats(), { size: 2, hits: 1, misses: 0, evictions: 1, maxEntries: 2 });

  // maxEntries=1：每次新键都淘汰旧键
  const c1 = createPromptCache({ maxEntries: 1 });
  c1.set('x', 1);
  c1.set('y', 2);
  assert.strictEqual(c1.stats().size, 1);
  assert.strictEqual(c1.stats().evictions, 1);
  assert.strictEqual(c1.has('x'), false);
  assert.strictEqual(c1.has('y'), true);

  // 命中刷新 LRU：a,b,c 容量 2，交替访问保持存活
  const c3 = createPromptCache({ maxEntries: 2 });
  c3.set('a', 1);
  c3.set('b', 2);
  assert.strictEqual(c3.get('a'), 1); // a 最新
  assert.strictEqual(c3.get('b'), 2); // b 最新，a 最旧
  c3.set('c', 3); // 淘汰 a
  assert.strictEqual(c3.has('a'), false);
  assert.strictEqual(c3.has('b'), true);
  assert.strictEqual(c3.has('c'), true);
  assert.strictEqual(c3.stats().evictions, 1);
}

function testPromptCacheGetOrBuild() {
  const cache = createPromptCache({ maxEntries: 4 });
  let calls = 0;
  const seenArgs = [];
  const builder = key => {
    calls++;
    seenArgs.push(key);
    return 'built:' + key;
  };
  assert.strictEqual(cache.getOrBuild('k1', builder), 'built:k1');
  assert.strictEqual(cache.getOrBuild('k1', builder), 'built:k1');
  assert.strictEqual(cache.getOrBuild('k1', builder), 'built:k1');
  assert.strictEqual(calls, 1, '命中后不应再次调用 builder');
  assert.deepStrictEqual(seenArgs, ['k1'], 'builder 应只收到规范化后的 key');
  assert.deepStrictEqual(cache.stats(), { size: 1, hits: 2, misses: 1, evictions: 0, maxEntries: 4 });

  // key 规范化：数字与字符串视为同一 key
  assert.strictEqual(cache.getOrBuild(7, builder), 'built:7');
  assert.strictEqual(cache.getOrBuild('7', builder), 'built:7');
  assert.strictEqual(calls, 2);
  assert.strictEqual(cache.stats().size, 2);

  // builder 返回 undefined 也被缓存（has 为 true，不重复构建）
  let undefCalls = 0;
  const undefBuilder = () => {
    undefCalls++;
    return undefined;
  };
  assert.strictEqual(cache.getOrBuild('undef', undefBuilder), undefined);
  assert.strictEqual(cache.getOrBuild('undef', undefBuilder), undefined);
  assert.strictEqual(undefCalls, 1);
  assert.strictEqual(cache.has('undef'), true);

  // 超出 maxEntries 时 getOrBuild 也触发淘汰
  const small = createPromptCache({ maxEntries: 2 });
  small.getOrBuild('a', () => 1);
  small.getOrBuild('b', () => 2);
  small.getOrBuild('c', () => 3);
  assert.strictEqual(small.stats().evictions, 1);
  assert.strictEqual(small.has('a'), false);
  assert.strictEqual(small.has('c'), true);

  // builder 抛错：不缓存、向上抛、仍计为未命中；再次调用会重新执行 builder
  let failCalls = 0;
  const failing = () => {
    failCalls++;
    throw new Error('build failed');
  };
  assert.throws(() => cache.getOrBuild('bad', failing), /build failed/);
  assert.strictEqual(cache.has('bad'), false, 'builder 抛错不得缓存');
  const before = cache.stats();
  assert.throws(() => cache.getOrBuild('bad', failing), /build failed/);
  assert.strictEqual(failCalls, 2);
  assert.strictEqual(cache.stats().hits, before.hits, '抛错不增加命中');
  assert.strictEqual(cache.stats().misses, before.misses + 1);
  // builder 非函数
  assert.throws(() => cache.getOrBuild('nofn', 'not a function'), TypeError);
  assert.strictEqual(cache.has('nofn'), false);
  // builder 抛错时不影响已有条目
  assert.strictEqual(cache.get('k1'), 'built:k1');
}

function testPromptCacheKeysAndMaintenance() {
  const cache = createPromptCache({ maxEntries: 4 });
  // key 规范化为字符串
  cache.set(1, 'number-one');
  assert.strictEqual(cache.has('1'), true);
  assert.strictEqual(cache.get('1'), 'number-one');
  cache.set(null, 'null-value');
  assert.strictEqual(cache.get('null'), 'null-value');
  assert.strictEqual(cache.has(null), true);
  cache.set(true, 'bool');
  assert.strictEqual(cache.get('true'), 'bool');
  assert.strictEqual(cache.stats().size, 3);

  // delete
  assert.strictEqual(cache.delete(1), true, 'delete 数字 key 等价于删除字符串 key');
  assert.strictEqual(cache.has('1'), false);
  assert.strictEqual(cache.delete('1'), false, '重复删除返回 false');
  assert.strictEqual(cache.stats().size, 2);

  // clear 清空条目但保留累计计数
  cache.get('missing');
  const before = cache.stats();
  cache.clear();
  assert.strictEqual(cache.stats().size, 0);
  assert.strictEqual(cache.has('null'), false);
  assert.strictEqual(cache.has('true'), false);
  assert.strictEqual(cache.stats().hits, before.hits);
  assert.strictEqual(cache.stats().misses, before.misses);
  assert.strictEqual(cache.stats().evictions, before.evictions);
  // clear 后可继续使用
  cache.set('again', 1);
  assert.strictEqual(cache.get('again'), 1);

  // set(undefined key) 也要可缓存（key 规范化为 'undefined'）
  cache.set(undefined, 'u');
  assert.strictEqual(cache.has('undefined'), true);
  assert.strictEqual(cache.get(undefined), 'u');

  // 对象 key 规范化为 String(key)
  cache.set({ toString: () => 'custom-key' }, 'obj');
  assert.strictEqual(cache.get('custom-key'), 'obj');
}

function testPromptCacheMaxEntriesClamp() {
  const cases = [
    [undefined, 8],
    [null, 8],
    [NaN, 8],
    [Infinity, 8],
    ['4', 8],
    [{}, 8],
    [0, 1],
    [-1, 1],
    [-100, 1],
    [0.9, 1],
    [1, 1],
    [1.9, 1],
    [2, 2],
    [2.9, 2],
    [8, 8],
    [32, 32],
  ];
  for (const [input, expected] of cases) {
    const stats = createPromptCache({ maxEntries: input }).stats();
    assert.strictEqual(stats.maxEntries, expected, `maxEntries=${String(input)} 应规范化为 ${expected}`);
  }
  assert.strictEqual(createPromptCache().stats().maxEntries, 8);
  assert.strictEqual(createPromptCache(null).stats().maxEntries, 8);
  // clamp 到 1 后只保留最近一个
  const clamped = createPromptCache({ maxEntries: -5 });
  clamped.set('a', 1);
  clamped.set('b', 2);
  assert.strictEqual(clamped.stats().size, 1);
  assert.strictEqual(clamped.has('b'), true);
  assert.strictEqual(clamped.has('a'), false);
  assert.strictEqual(clamped.stats().evictions, 1);
  // 默认容量 8：第 9 个淘汰最旧
  const full = createPromptCache();
  for (let i = 0; i < 9; i++) full.set('k' + i, i);
  assert.strictEqual(full.stats().size, 8);
  assert.strictEqual(full.stats().evictions, 1);
  assert.strictEqual(full.has('k0'), false);
  assert.strictEqual(full.has('k8'), true);
}

// ---------------------------------------------------------------------------
// promptPrefixHash
// ---------------------------------------------------------------------------

function testPromptPrefixHash() {
  // FNV-1a 32bit 标准向量（ASCII 与字节实现一致）
  assert.strictEqual(promptPrefixHash(''), '811c9dc5');
  assert.strictEqual(promptPrefixHash('hello'), '4f9f2cab');
  assert.strictEqual(promptPrefixHash('hello world'), 'd58b3fa7');
  assert.strictEqual(promptPrefixHash('a'), 'e40c292c');

  // 确定性 + 格式
  for (const text of ['你是 Petrel 浏览器内置的 Agent 助手', '混合 mixed 文本 123', 'x'.repeat(10000), '\n\n']) {
    const first = promptPrefixHash(text);
    assert.ok(/^[0-9a-f]{8}$/.test(first), `hash 格式错误: ${first}`);
    assert.strictEqual(promptPrefixHash(text), first, '相同输入应得到相同 hash');
  }

  // 不同输入不同 hash（含长度延长、顺序变化）
  const samples = ['', 'a', 'b', 'ab', 'ba', 'abc', 'abc\n\n', 'hello', 'hello ', 'Hello', '中文', '中文。', 'a'.repeat(100), 'a'.repeat(101)];
  const seen = new Set();
  for (const sample of samples) {
    const hash = promptPrefixHash(sample);
    assert.ok(!seen.has(hash), `样本 ${JSON.stringify(sample)} 的 hash ${hash} 发生碰撞`);
    seen.add(hash);
  }

  // 长文本前缀稳定性：追加尾部只改变尾部之后的 hash 值，前缀本身 hash 不变
  const stable = 'STABLE-PREFIX-'.repeat(200);
  const withDynamic = stable + '\n\n当前页面：https://example.com/?t=' + Date.now();
  assert.strictEqual(promptPrefixHash(stable + 'A'), promptPrefixHash(stable + 'A'));
  assert.notStrictEqual(promptPrefixHash(stable), promptPrefixHash(withDynamic));
  assert.strictEqual(promptPrefixHash(withDynamic.slice(0, stable.length)), promptPrefixHash(stable));

  // 非字符串输入安全
  assert.strictEqual(promptPrefixHash(undefined), '811c9dc5');
  assert.strictEqual(promptPrefixHash(null), '811c9dc5');
  assert.strictEqual(promptPrefixHash(123), promptPrefixHash('123'));
}

// ---------------------------------------------------------------------------
// truncateChars（内部工具，公开导出便于复用与断言）
// ---------------------------------------------------------------------------

function testTruncateChars() {
  assert.strictEqual(truncateChars('abcdef', 10), 'abcdef');
  assert.strictEqual(truncateChars('abcdef', 6), 'abcdef');
  const cut = truncateChars('abcdefghijkl', 10);
  assert.strictEqual(cut.length, 10, `截断长度 ${cut.length} 应恰好为 10（含标记）`);
  assert.ok(cut.startsWith('abc'));
  assert.ok(cut.endsWith(TRUNCATE_MARKER));
  // limit 小于标记长度：硬切不加标记
  assert.strictEqual(truncateChars('abcdefghij', 3), 'abc');
  assert.strictEqual(truncateChars('abcdefghij', 0), '');
  assert.strictEqual(truncateChars('abcdefghij', -5), '');
  assert.strictEqual(truncateChars('', 10), '');
  assert.strictEqual(truncateChars(null, 10), '');
  // 不拆 UTF-16 代理对
  const emoji = '😀😀😀😀😀😀😀😀😀😀'; // 10 个代理对 = 20 码元
  for (const limit of [8, 9, 10, 11, 15]) {
    const out = truncateChars(emoji, limit);
    assert.ok(out.length <= limit, `代理对截断长度 ${out.length} 应 ≤ ${limit}`);
    const body = out.endsWith(TRUNCATE_MARKER) ? out.slice(0, out.length - TRUNCATE_MARKER.length) : out;
    assert.strictEqual(body.length % 2, 0, '不应拆开代理对');
  }
}

function main() {
  testMatchSkillUrl();
  console.log('[ok] matchSkillUrl / normalizeSite');
  testSkillsSectionEmpty();
  console.log('[ok] 技能段空提示');
  testSkillsInjectionAndTruncation();
  console.log('[ok] 匹配技能注入与正文/描述截断');
  testSkillsInjectedCountOption();
  console.log('[ok] maxInjected / maxCharsPerSkill 选项');
  testSkillsOthersList();
  console.log('[ok] 其余启用技能列表与 maxOthers');
  testSkillsBudgetCaps();
  console.log('[ok] 技能段字符/token 预算上限');
  testSkillsDeterminismAndDisabled();
  console.log('[ok] 技能段确定性、禁用技能过滤、不改入参');
  testComposeSystemPrompt();
  console.log('[ok] composeSystemPrompt 段顺序与稳定前缀');
  testPromptCacheBasics();
  console.log('[ok] createPromptCache 基础与统计');
  testPromptCacheLRU();
  console.log('[ok] createPromptCache LRU 淘汰');
  testPromptCacheGetOrBuild();
  console.log('[ok] createPromptCache getOrBuild 与抛错');
  testPromptCacheKeysAndMaintenance();
  console.log('[ok] createPromptCache key 规范化 / delete / clear');
  testPromptCacheMaxEntriesClamp();
  console.log('[ok] createPromptCache maxEntries clamp');
  testPromptPrefixHash();
  console.log('[ok] promptPrefixHash');
  testTruncateChars();
  console.log('[ok] truncateChars');
  console.log('agent-prompt tests passed');
}

main();
