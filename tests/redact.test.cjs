'use strict';

// S3/S4 脱敏内核单测：
// 1) 旧 API 回归（网络抓包既有行为，输出 [已脱敏]）；
// 2) 新 API（<已脱敏:类别#序号> 占位符：页面正文 / 表单 / URL / 嵌套对象 / 工具结果）；
// 3) 边界与性能（大文本单遍扫描耗时、循环引用、超深对象）。

const assert = require('node:assert');
const { formatPlaceholder } = require('../src/shared/agent-policy');
const networkCapture = require('../src/main/network-capture');
const redact = require('../src/main/redact');

const LEGACY = '[已脱敏]';
const ENC_LEGACY = encodeURIComponent(LEGACY);
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';

function testLegacyRegression() {
  // network-capture 保持向后兼容的导出。
  assert.deepStrictEqual(
    Object.keys(networkCapture).sort(),
    ['createNetworkCapture', 'redactBody', 'redactHeaders', 'redactUrl'],
  );
  assert.strictEqual(networkCapture.createNetworkCapture().isActive(), false);

  // JSON 体：敏感键脱敏，SAFE_KEY（元信息）保留原值。
  const jsonRaw = JSON.stringify({
    user: 'alice',
    password: 'hunter2',
    token: 'tok123',
    token_type: 'bearer',
    nested: { api_key: 'k-123', ok: 1 },
    list: [{ cookie: 'sid=1', token_count: 5 }],
  });
  assert.strictEqual(
    networkCapture.redactBody(jsonRaw, 'application/json'),
    '{"user":"alice","password":"[已脱敏]","token":"[已脱敏]","token_type":"bearer","nested":{"api_key":"[已脱敏]","ok":1},"list":[{"cookie":"[已脱敏]","token_count":5}]}',
  );

  // 表单体：敏感键编码脱敏，SAFE_PARAM 保留。
  assert.strictEqual(
    networkCapture.redactBody(
      'user=alice&password=hunter2&csrf_token=abc&grant_type=password&code=xyz&key=mykey',
      'application/x-www-form-urlencoded',
    ),
    ['user=alice', 'password=' + ENC_LEGACY, 'csrf_token=' + ENC_LEGACY, 'grant_type=password', 'code=' + ENC_LEGACY, 'key=' + ENC_LEGACY].join('&'),
  );

  // 纯文本：key=value / key: value 都脱敏为带引号的旧标记。
  assert.strictEqual(
    networkCapture.redactBody('hello password=abc123 and token: xyz end', 'text/plain'),
    'hello password="[已脱敏]" and token: "[已脱敏]" end',
  );
  // 非法 JSON 退回文本脱敏。
  assert.strictEqual(
    networkCapture.redactBody('{"password":"p@ss"} not json', 'text/plain'),
    '{"password":"[已脱敏]"} not json',
  );
  assert.strictEqual(networkCapture.redactBody('{"a":1', 'application/json'), '{"a":1');
  assert.strictEqual(networkCapture.redactBody('', 'application/json'), '');
  assert.strictEqual(networkCapture.redactBody(null, 'application/json'), null);

  // URL：去 userinfo、敏感 query 参数编码脱敏、SAFE_PARAM 保留。
  assert.strictEqual(
    networkCapture.redactUrl('https://user:pass@example.com/a?token=abc&page=2&code_challenge=xyz&code=secret'),
    'https://example.com/a?token=' + ENC_LEGACY + '&page=2&code_challenge=xyz&code=' + ENC_LEGACY,
  );
  assert.strictEqual(
    networkCapture.redactUrl('not a url token=abc'),
    'not a url token="[已脱敏]"',
  );

  // 请求头：敏感头整值脱敏，其余截断到 400 字符。
  assert.deepStrictEqual(
    networkCapture.redactHeaders({
      Authorization: 'Bearer abc',
      'Content-Type': 'application/json',
      Cookie: 'a=b',
      'X-Api-Key': 'k',
      'X-Long': 'x'.repeat(500),
    }),
    {
      Authorization: '[已脱敏]',
      'Content-Type': 'application/json',
      Cookie: '[已脱敏]',
      'X-Api-Key': '[已脱敏]',
      'X-Long': 'x'.repeat(400),
    },
  );
  assert.deepStrictEqual(networkCapture.redactHeaders(null), {});

  // redact.js 旧 API 与 network-capture 导出的行为一致，且仍输出旧标记。
  assert.strictEqual(redact.redactText('password=abc'), 'password="[已脱敏]"');
  assert.strictEqual(redact.redactUrl('https://u:p@a.com/?token=1'), 'https://a.com/?token=' + ENC_LEGACY);
  assert.deepStrictEqual(redact.redactValue({ password: 'x', token_type: 'bearer' }), { password: '[已脱敏]', token_type: 'bearer' });
  assert.strictEqual(redact.redactParamString('a=1&grant_type=password&ticket=t'), 'a=1&grant_type=password&ticket=' + ENC_LEGACY);
  assert.strictEqual(redact.redactBody('{"password":"x"}', 'application/json'), '{"password":"[已脱敏]"}');
  assert.deepStrictEqual(redact.redactHeaders({ Cookie: 'a=b', Accept: '*/*' }), { Cookie: '[已脱敏]', Accept: '*/*' });
}

function testPlaceholderContract() {
  // 占位符格式来自共享契约 formatPlaceholder。
  assert.strictEqual(formatPlaceholder('password', 1), '<已脱敏:password#1>');
  const ctx = redact.createRedactionContext();
  assert.strictEqual(ctx.placeholder('password'), '<已脱敏:password#1>');
  assert.strictEqual(ctx.placeholder('email'), '<已脱敏:email#1>');
  assert.strictEqual(ctx.placeholder('password'), '<已脱敏:password#2>');
  assert.deepStrictEqual(ctx.counts(), { password: 2, email: 1 });

  // 类别覆盖 L3_KINDS 与 PII。
  for (const kind of ['password', 'cookie', 'authorization', 'token', 'apikey', 'privateKey', 'idNumber', 'bankCard', 'email', 'phone', 'address']) {
    assert.ok(redact.PLACEHOLDER_KINDS.includes(kind), '缺少占位符类别: ' + kind);
  }

  // 同一次调用内同一类别序号递增，不同类别独立计数。
  const text = redact.redactPageText('a@b.com c@d.com token=abc password=p1 token=def password=p2');
  assert.strictEqual(
    text,
    '<已脱敏:email#1> <已脱敏:email#2> token=<已脱敏:token#1> password=<已脱敏:password#1> token=<已脱敏:token#2> password=<已脱敏:password#2>',
  );
}

function testPageText() {
  // 邮箱 / 手机号 / 身份证 / 银行卡。
  const secrets = ['support@example.com', '13800138000', '11010119900307001X', '6222021234567890'];
  const text = redact.redactPageText('联系我 support@example.com 或 13800138000，身份证 11010119900307001X，卡号 6222021234567890');
  assert.strictEqual(text, '联系我 <已脱敏:email#1> 或 <已脱敏:phone#1>，身份证 <已脱敏:idNumber#1>，卡号 <已脱敏:bankCard#1>');
  for (const secret of secrets) assert.ok(!text.includes(secret), '敏感原文泄露: ' + secret);

  // 带区号/分隔符的手机号，以及 13-15 位需 Luhn 校验的卡号。
  assert.strictEqual(redact.redactPageText('电话 +86 138 0013 8000 与 138-0013-8000'), '电话 <已脱敏:phone#1> 与 <已脱敏:phone#2>');
  assert.strictEqual(redact.redactPageText('卡 4111 1111 1111 1111'), '卡 <已脱敏:bankCard#1>');
  assert.strictEqual(redact.redactPageText('卡 378282246310005'), '卡 <已脱敏:bankCard#1>');

  // 密钥 / 令牌 / Authorization / Cookie / JWT / PEM。
  assert.strictEqual(
    redact.redactPageText('Authorization: Bearer ' + JWT + ' and sk-proj-abcdefghijklmnopqrstuvwx'),
    'Authorization: <已脱敏:authorization#1> and <已脱敏:apikey#1>',
  );
  assert.strictEqual(redact.redactPageText('Authorization: Basic dXNlcjpwYXNz'), 'Authorization: <已脱敏:authorization#1>');
  assert.strictEqual(redact.redactPageText('standalone Bearer abc123def456'), 'standalone Bearer <已脱敏:authorization#1>');
  // 纯说明文字不误伤。
  assert.strictEqual(redact.redactPageText('Basic Authentication guide'), 'Basic Authentication guide');
  assert.strictEqual(redact.redactPageText('Bearer authentication guide'), 'Bearer authentication guide');

  const keys = [
    ['sk-abcdefghijklmnopqrstuvwx', 'sk-abcdefghijklmnopqrstuvwx'],
    ['ghp_abcdefghijklmnopqrstuvwxyz012345', 'ghp_abcdefghijklmnopqrstuvwxyz012345'],
    ['AKIAIOSFODNN7EXAMPLE', 'AKIAIOSFODNN7EXAMPLE'],
    ['AIzaSyA1234567890abcdefghijklmnop', 'AIzaSyA1234567890abcdefghijklmnop'],
    ['sk_live_1234567890abcdef', 'sk_live_1234567890abcdef'],
  ];
  for (const [secret] of keys) {
    const out = redact.redactPageText('key=' + secret + ' end');
    assert.ok(out.includes('<已脱敏:apikey#1>'), 'API Key 未脱敏: ' + secret + ' -> ' + out);
    assert.ok(!out.includes(secret), 'API Key 原文泄露: ' + secret);
  }

  const jwtOut = redact.redactPageText('standalone ' + JWT + ' end');
  assert.strictEqual(jwtOut, 'standalone <已脱敏:token#1> end');
  assert.ok(!jwtOut.includes(JWT));

  assert.strictEqual(redact.redactPageText('Cookie: sid=abc; theme=dark'), 'Cookie: <已脱敏:cookie#1>');
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234abcd\n-----END RSA PRIVATE KEY-----';
  const pemOut = redact.redactPageText('私钥：\n' + pem);
  assert.strictEqual(pemOut, '私钥：\n<已脱敏:privateKey#1>');
  assert.ok(!pemOut.includes('MIIEowIBAAKCAQEA1234abcd'));

  // 表单字段名敏感值形式。
  assert.strictEqual(
    redact.redactPageText('email=a%40b.com&phone=13800138000&password=secret&user=bob'),
    'email=<已脱敏:email#1>&phone=<已脱敏:phone#1>&password=<已脱敏:password#1>&user=bob',
  );

  // 带引号的 JSON 文本：保持合法 JSON，结构可读。
  const jsonText = '{"password":"hunter2","user":"bob","email":"a@b.com","address":"1 Main St"}';
  const redactedJson = redact.redactPageText(jsonText);
  assert.strictEqual(redactedJson, '{"password":"<已脱敏:password#1>","user":"bob","email":"<已脱敏:email#1>","address":"<已脱敏:address#1>"}');
  assert.strictEqual(JSON.parse(redactedJson).user, 'bob');
  for (const secret of ['hunter2', 'a@b.com', '1 Main St']) assert.ok(!redactedJson.includes(secret));

  // 中文标签：密码 / 邮箱 / 手机 / 地址 / 电话。
  const cn = redact.redactPageText('密码：MyPass123 邮箱：a.b@c.com 手机号：13912345678 地址：北京市朝阳区建国路88号 电话：13800138000');
  assert.strictEqual(
    cn,
    '密码：<已脱敏:password#1> 邮箱：<已脱敏:email#1> 手机号：<已脱敏:phone#1> 地址：<已脱敏:address#1> 电话：<已脱敏:phone#2>',
  );
  for (const secret of ['MyPass123', 'a.b@c.com', '13912345678', '建国路88号', '13800138000']) assert.ok(!cn.includes(secret), '中文标签漏网: ' + secret);

  // 普通正文不误伤：版本号、时间戳（13 位毫秒）、日期、普通长数字。
  const plain = '普通正文，没有敏感信息。版本号 v1.2.3，时间戳 1700000000000，订单号 2024-01-01。';
  assert.strictEqual(redact.redactPageText(plain), plain);
  assert.strictEqual(redact.redactPageText('token_type=bearer&code_challenge=abc&grant_type=password'), 'token_type=bearer&code_challenge=abc&grant_type=password');

  // 重复脱敏保持幂等（已生成的占位符不被二次替换）。
  const once = redact.redactPageText('密码：secret 邮箱 a@b.com Authorization: Bearer abc12345');
  assert.strictEqual(redact.redactPageText(once), once);
}

function testPageUrl() {
  // 去 userinfo + 敏感 query 参数占位 + 路径/参数值中的 PII 模式脱敏 + hash 令牌。
  const url = 'https://user:pass@shop.example.com/order/13800138000?token=abc&email=foo%40bar.com&page=2&code_challenge=xyz&code=secret#access_token=zzz';
  const out = redact.redactPageUrl(url);
  assert.strictEqual(
    out,
    'https://shop.example.com/order/<已脱敏:phone#1>?token=<已脱敏:token#1>&email=<已脱敏:email#1>&page=2&code_challenge=xyz&code=<已脱敏:token#2>#access_token=<已脱敏:token#3>',
  );
  for (const secret of ['user:pass', 'abc', 'foo@bar.com', 'foo%40bar.com', 'secret', 'zzz', '13800138000']) {
    assert.ok(!out.includes(secret), 'URL 敏感原文泄露: ' + secret);
  }

  // 相对 URL 与无敏感参数的 URL。
  assert.strictEqual(redact.redactPageUrl('/api/login?password=123&next=/home'), '/api/login?password=<已脱敏:password#1>&next=/home');
  assert.strictEqual(redact.redactPageUrl('https://example.com/docs?page=2'), 'https://example.com/docs?page=2');
  assert.strictEqual(redact.redactPageUrl('about:blank'), 'about:blank');
  assert.strictEqual(redact.redactPageUrl(''), '');

  // 非法 URL 字符串按文本脱敏。
  assert.strictEqual(redact.redactPageUrl('not a url token=abc'), 'not a url token=<已脱敏:token#1>');
  // 敏感值已是占位符时保持幂等。
  assert.strictEqual(redact.redactPageUrl('https://a.com/?token=<已脱敏:token#1>'), 'https://a.com/?token=<已脱敏:token#1>');
}

function testRedactData() {
  const input = {
    user: 'alice',
    password: 'p1',
    nested: {
      password: 'p2',
      token_type: 'bearer',
      has_password: true,
      apiKey: 'k-1',
      authorization: 'Bearer xyz',
      cookie: 'sid=1',
      privateKey: '-----BEGIN PRIVATE KEY-----',
      list: [{ password: 'p3' }, { access_token: 't-1' }],
    },
    email: 'a@b.com',
    phone: '13800138000',
    idCard: '11010119900307001X',
    bankCard: '6222021234567890',
    address: '北京市朝阳区建国路88号',
    freeText: '联系 user@example.com 或 13912345678',
    createdAt: 1700000000000,
  };
  const snapshot = JSON.stringify(input);
  const out = redact.redactData(input);

  // 不修改入参。
  assert.strictEqual(JSON.stringify(input), snapshot);
  assert.notStrictEqual(out, input);
  assert.notStrictEqual(out.nested, input.nested);

  assert.strictEqual(out.user, 'alice');
  assert.strictEqual(out.password, '<已脱敏:password#1>');
  assert.strictEqual(out.nested.password, '<已脱敏:password#2>');
  assert.strictEqual(out.nested.list[0].password, '<已脱敏:password#3>');
  assert.strictEqual(out.nested.token_type, 'bearer');
  assert.strictEqual(out.nested.has_password, true);
  assert.strictEqual(out.nested.apiKey, '<已脱敏:apikey#1>');
  assert.strictEqual(out.nested.authorization, '<已脱敏:authorization#1>');
  assert.strictEqual(out.nested.cookie, '<已脱敏:cookie#1>');
  assert.strictEqual(out.nested.privateKey, '<已脱敏:privateKey#1>');
  assert.strictEqual(out.nested.list[1].access_token, '<已脱敏:token#1>');
  assert.strictEqual(out.email, '<已脱敏:email#1>');
  assert.strictEqual(out.phone, '<已脱敏:phone#1>');
  assert.strictEqual(out.idCard, '<已脱敏:idNumber#1>');
  assert.strictEqual(out.bankCard, '<已脱敏:bankCard#1>');
  assert.strictEqual(out.address, '<已脱敏:address#1>');
  assert.strictEqual(out.freeText, '联系 <已脱敏:email#2> 或 <已脱敏:phone#2>');
  assert.strictEqual(out.createdAt, 1700000000000);

  // 元素对象：type === 'password' 的 value 一律替换为密码占位符（即使值看起来普通）。
  const elements = redact.redactData({
    elements: [
      { ref: '1', tag: 'input', type: 'password', name: 'pwd', value: 'hunter2' },
      { ref: '2', tag: 'input', type: 'password', name: 'user_visible', value: '' },
      { ref: '3', tag: 'input', type: 'email', name: 'mail', value: 'foo@bar.com' },
      { ref: '4', tag: 'input', type: 'text', autocomplete: 'current-password', value: 'x' },
      { ref: '5', tag: 'textarea', name: 'address', value: '上海市浦东新区世纪大道1号' },
    ],
  });
  assert.strictEqual(elements.elements[0].value, '<已脱敏:password#1>');
  assert.strictEqual(elements.elements[1].value, '<已脱敏:password#2>');
  assert.strictEqual(elements.elements[2].value, '<已脱敏:email#1>');
  assert.strictEqual(elements.elements[3].value, '<已脱敏:password#3>');
  assert.strictEqual(elements.elements[4].value, '<已脱敏:address#1>');

  // URL 字段走 URL 脱敏。
  const withUrl = redact.redactData({ href: 'https://x.com/u/13800138000?token=abc', pageUrl: 'https://x.com/?email=a%40b.com' });
  assert.strictEqual(withUrl.href, 'https://x.com/u/<已脱敏:phone#1>?token=<已脱敏:token#1>');
  assert.strictEqual(withUrl.pageUrl, 'https://x.com/?email=<已脱敏:email#1>');

  // 非对象/标量原样返回。
  assert.strictEqual(redact.redactData(null), null);
  assert.strictEqual(redact.redactData(undefined), undefined);
  assert.strictEqual(redact.redactData(42), 42);
  assert.strictEqual(redact.redactData(true), true);
  assert.deepStrictEqual(redact.redactData([1, 'a', { password: 'p' }]), [1, 'a', { password: '<已脱敏:password#1>' }]);
  assert.deepStrictEqual(redact.redactData({ empty: null, zero: 0, flag: false }), { empty: null, zero: 0, flag: false });
}

function testToolOutput() {
  // read_page：标题/正文/URL/元素全部脱敏，且输出仍是合法 JSON。
  const readPage = {
    title: '登录 - 联系 a@b.com',
    url: 'https://x.com/login?token=abc',
    text: '密码：secret 手机 13800138000 邮箱 foo@bar.com',
    elements: [
      { ref: '1', tag: 'input', type: 'password', name: 'pwd', value: 'hunter2' },
      { ref: '2', tag: 'input', type: 'text', name: 'email', value: 'foo@bar.com' },
      { ref: '3', tag: 'a', text: '联系 13912345678', href: 'https://x.com/u/13800138000?token=zzz' },
    ],
  };
  const raw = JSON.stringify(readPage);
  const out = redact.redactToolOutput('read_page', raw);
  const parsed = JSON.parse(out);
  assert.strictEqual(parsed.title, '登录 - 联系 <已脱敏:email#1>');
  assert.strictEqual(parsed.url, 'https://x.com/login?token=<已脱敏:token#1>');
  assert.strictEqual(parsed.text, '密码：<已脱敏:password#1> 手机 <已脱敏:phone#1> 邮箱 <已脱敏:email#2>');
  assert.strictEqual(parsed.elements[0].value, '<已脱敏:password#2>');
  assert.strictEqual(parsed.elements[1].value, '<已脱敏:email#3>');
  assert.strictEqual(parsed.elements[2].text, '联系 <已脱敏:phone#2>');
  assert.strictEqual(parsed.elements[2].href, 'https://x.com/u/<已脱敏:phone#3>?token=<已脱敏:token#2>');
  assert.strictEqual(parsed.elements[0].ref, '1');
  for (const secret of ['hunter2', 'a@b.com', 'foo@bar.com', 'secret', '13800138000', '13912345678', 'token=abc', 'token=zzz']) {
    assert.ok(!out.includes(secret), 'read_page 工具结果泄露: ' + secret);
  }

  // run_page_script：任意嵌套对象/数组/字符串都脱敏。
  const scriptResult = {
    ok: true,
    data: {
      password: 'p1',
      user: { email: 'a@b.com', phone: '13912345678', address: '北京市海淀区中关村大街1号' },
      values: ['plain', JWT],
      headers: { Authorization: 'Bearer abc123def456', Cookie: 'sid=xyz' },
      note: 'reach me at dev@example.com / 11010119900307001X / 6222021234567890',
    },
  };
  const scriptOut = redact.redactToolOutput('run_page_script', JSON.stringify(scriptResult));
  const scriptParsed = JSON.parse(scriptOut);
  assert.strictEqual(scriptParsed.data.password, '<已脱敏:password#1>');
  assert.strictEqual(scriptParsed.data.user.email, '<已脱敏:email#1>');
  assert.strictEqual(scriptParsed.data.user.phone, '<已脱敏:phone#1>');
  assert.strictEqual(scriptParsed.data.user.address, '<已脱敏:address#1>');
  assert.strictEqual(scriptParsed.data.values[0], 'plain');
  assert.strictEqual(scriptParsed.data.values[1], '<已脱敏:token#1>');
  assert.strictEqual(scriptParsed.data.headers.Authorization, '<已脱敏:authorization#1>');
  assert.strictEqual(scriptParsed.data.headers.Cookie, '<已脱敏:cookie#1>');
  assert.strictEqual(scriptParsed.data.note, 'reach me at <已脱敏:email#2> / <已脱敏:idNumber#1> / <已脱敏:bankCard#1>');
  for (const secret of ['p1', 'a@b.com', '13912345678', '北京市海淀区', JWT, 'abc123def456', 'sid=xyz', 'dev@example.com', '11010119900307001X', '6222021234567890']) {
    assert.ok(!scriptOut.includes(secret), 'run_page_script 结果泄露: ' + secret);
  }

  // 标量结果。
  assert.strictEqual(redact.redactToolOutput('run_page_script', '42'), '42');
  assert.strictEqual(redact.redactToolOutput('run_page_script', 'null'), 'null');
  assert.strictEqual(redact.redactToolOutput('run_page_script', '"contact a@b.com"'), '"contact <已脱敏:email#1>"');

  // json() 截断包装 { truncated: true, content: "..." }：content 字符串按文本脱敏。
  const truncated = JSON.stringify({ truncated: true, content: '{"password":"hunter2","text":"mail a@b.com phone 13800138000 ...' });
  const truncatedOut = redact.redactToolOutput('run_page_script', truncated);
  const truncatedParsed = JSON.parse(truncatedOut);
  assert.strictEqual(truncatedParsed.truncated, true);
  assert.strictEqual(truncatedParsed.content, '{"password":"<已脱敏:password#1>","text":"mail <已脱敏:email#1> phone <已脱敏:phone#1> ...');
  assert.ok(!truncatedOut.includes('hunter2'));

  // 不可解析（半个 JSON/纯文本）时按文本脱敏。
  const broken = '{"password":"p1", "email":"a@b.com", broken';
  const brokenOut = redact.redactToolOutput('run_page_script', broken);
  assert.strictEqual(brokenOut, '{"password":"<已脱敏:password#1>", "email":"<已脱敏:email#1>", broken');

  // 空值与重复脱敏幂等。
  assert.strictEqual(redact.redactToolOutput('read_page', ''), '');
  assert.strictEqual(redact.redactToolOutput('read_page', null), null);
  assert.strictEqual(redact.redactToolOutput('read_page', out), out);
}

function testBoundaries() {
  // 非字符串输入不崩溃。
  assert.strictEqual(redact.redactPageText(null), '');
  assert.strictEqual(redact.redactPageText(undefined), '');
  assert.strictEqual(redact.redactPageText(123), '123');
  assert.strictEqual(redact.redactPageText(''), '');
  assert.strictEqual(redact.redactPageText({}), '');

  // 循环引用不崩溃，且敏感字段仍被替换。
  const cyclic = { name: 'root', token: 'tok' };
  cyclic.self = cyclic;
  const cyclicOut = redact.redactData(cyclic);
  assert.strictEqual(cyclicOut.token, '<已脱敏:token#1>');
  assert.strictEqual(cyclicOut.self.token, '<已脱敏:token#2>');
  let cursor = cyclicOut;
  let depth = 0;
  while (cursor && typeof cursor === 'object' && depth < 100) {
    cursor = cursor.self;
    depth++;
  }
  assert.ok(depth <= 25, '循环引用应在深度上限处截断，实际深度 ' + depth);
  assert.ok(JSON.stringify(cyclicOut).length > 0);

  // 超深对象在深度上限截断，不抛栈溢出。
  const deep = {};
  let node = deep;
  for (let index = 0; index < 300; index++) {
    node.next = {};
    node = node.next;
  }
  node.password = 'deep-secret';
  const deepOut = redact.redactData(deep);
  const deepText = JSON.stringify(deepOut);
  assert.ok(deepText.includes('嵌套过深已截断'), '超深对象应输出深度截断标记');
  assert.ok(!deepText.includes('deep-secret'), '超深对象的敏感字段不应泄露');
}

function testPerformance() {
  // 大文本（约 200KB，含密集敏感信息）：单次脱敏耗时可接受，避免脆弱阈值。
  const chunk = '普通的中文网页正文，介绍产品与功能。Visit our site or call us for details. 联系 a@b.com 或 13800138000，身份证 11010119900307001X，卡号 6222021234567890 password=hunter2 Authorization: Bearer abc123def456 ';
  const big = chunk.repeat(Math.ceil(200000 / chunk.length));
  const started = process.hrtime.bigint();
  const out = redact.redactPageText(big);
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  console.log(`  大文本脱敏：输入 ${big.length} 字符，耗时 ${elapsedMs.toFixed(2)}ms`);
  assert.ok(out.length > 0);
  for (const secret of ['a@b.com', '13800138000', '11010119900307001X', '6222021234567890', 'hunter2', 'abc123def456']) {
    assert.ok(!out.includes(secret), '大文本脱敏泄露: ' + secret);
  }
  assert.ok(elapsedMs < 200, `大文本脱敏耗时过高: ${elapsedMs.toFixed(1)}ms`);

  // 纯正文（约 150KB）几乎无敏感模式，耗时应更低。
  const prose = '这是一段普通的中文网页正文，介绍产品功能、价格与常见问题。'.repeat(4500);
  const proseStart = process.hrtime.bigint();
  const proseOut = redact.redactPageText(prose);
  const proseMs = Number(process.hrtime.bigint() - proseStart) / 1e6;
  console.log(`  纯正文脱敏：输入 ${prose.length} 字符，耗时 ${proseMs.toFixed(2)}ms`);
  assert.strictEqual(proseOut, prose);
  assert.ok(proseMs < 200, `纯正文脱敏耗时过高: ${proseMs.toFixed(1)}ms`);

  // 典型 read_page 输出（约 20KB，80 个元素）连续 30 次取平均。
  const page = {
    title: '登录 - 测试',
    url: 'https://example.com/login?token=abc',
    text: chunk.repeat(30).slice(0, 12000),
    elements: Array.from({ length: 80 }, (_, index) => ({
      ref: String(index),
      tag: 'input',
      type: index % 10 === 0 ? 'password' : 'text',
      name: 'field' + index,
      value: 'val' + index,
      placeholder: '请输入',
      label: 'label',
    })),
  };
  const pageJson = JSON.stringify(page);
  let total = 0;
  for (let index = 0; index < 30; index++) {
    const t0 = process.hrtime.bigint();
    redact.redactToolOutput('read_page', pageJson);
    total += Number(process.hrtime.bigint() - t0) / 1e6;
  }
  const average = total / 30;
  console.log(`  read_page 工具结果脱敏：输入 ${pageJson.length} 字符，平均 ${average.toFixed(2)}ms/次`);
  assert.ok(average < 100, `read_page 脱敏平均耗时过高: ${average.toFixed(1)}ms`);
}

function main() {
  testLegacyRegression();
  testPlaceholderContract();
  testPageText();
  testPageUrl();
  testRedactData();
  testToolOutput();
  testBoundaries();
  testPerformance();
  console.log('redact tests passed');
}

main();
