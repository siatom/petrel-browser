// 密码 CSV 导入导出：导出格式兼容 Chrome/Edge/Brave（name,url,username,password,note）。
const HEADER = 'name,url,username,password,note';
const URL_COLUMNS = ['url', 'origin', 'website', 'site', 'login_uri', 'web site', 'link', 'uri'];
const USER_COLUMNS = ['username', 'user', 'login', 'login_username', 'account', 'email', 'user name'];
const PASS_COLUMNS = ['password', 'pass', 'pwd', 'passwd', 'login_password'];

function csvField(value) {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

function passwordName(origin) {
  try {
    return new URL(origin).hostname;
  } catch {
    return origin;
  }
}

function exportPasswordsCsv(entries) {
  const rows = [HEADER];
  for (const item of entries) {
    rows.push([passwordName(item.origin), item.origin, item.username, item.password, ''].map(csvField).join(','));
  }
  return '\uFEFF' + rows.join('\r\n') + '\r\n';
}

function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let index = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index++;
        } else quoted = false;
      } else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') index++;
      row.push(field);
      field = '';
      if (row.some(cell => cell !== '')) rows.push(row);
      row = [];
    } else field += char;
  }
  if (field !== '' || row.length) {
    row.push(field);
    if (row.some(cell => cell !== '')) rows.push(row);
  }
  return rows;
}

function findColumn(header, candidates) {
  const normalized = header.map(cell => cell.trim().toLowerCase());
  for (const name of candidates) {
    const index = normalized.indexOf(name);
    if (index >= 0) return index;
  }
  return -1;
}

// 返回 { origin, username, password } 列表；表头无法识别时返回 null。
function parsePasswordsCsv(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const rows = parseCsvRows(text);
  if (!rows.length) return null;
  const header = rows[0];
  const urlIndex = findColumn(header, URL_COLUMNS);
  const passwordIndex = findColumn(header, PASS_COLUMNS);
  if (urlIndex < 0 || passwordIndex < 0) return null;
  const userIndex = findColumn(header, USER_COLUMNS);
  const entries = [];
  for (let index = 1; index < rows.length; index++) {
    const row = rows[index];
    entries.push({
      origin: (row[urlIndex] ?? '').trim(),
      username: userIndex >= 0 ? row[userIndex] ?? '' : '',
      password: row[passwordIndex] ?? '',
    });
  }
  return entries;
}

module.exports = { exportPasswordsCsv, parsePasswordsCsv };
