function httpUrl(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function address(value, engine) {
  const input = value.trim();
  if (!input) return null;
  const query = encodeURIComponent(input);
  if (/^petrel:/i.test(input)) return input;
  const direct = httpUrl(input);
  if (direct) return direct;
  if (/^(localhost|\[[\da-f:]+\]|[^\s/:]+\.[^\s/:]+)(:\d+)?([/?#].*)?$/i.test(input)) {
    const protocol = /^(localhost|127\.0\.0\.1|\[::1\])(?=[:/?#]|$)/i.test(input) ? 'http://' : 'https://';
    const host = httpUrl(protocol + input);
    if (host) return host;
  }
  if (engine && typeof engine === 'object' && typeof engine.template === 'string' && /^https?:\/\//i.test(engine.template)) {
    return engine.template.split('{query}').join(query);
  }
  if (engine === 'ChatGPT') return 'https://chatgpt.com/?q=' + query;
  if (engine === 'DeepSeek') return 'https://chat.deepseek.com/?autosend=1&q=' + query;
  if (engine === '豆包') return 'https://www.doubao.com/chat/';
  return (engine === 'Bing' ? 'https://www.bing.com/search?q=' : 'https://www.google.com/search?q=') + query;
}

function searchUrl(value, engine) {
  const input = typeof value === 'string' ? value.trim() : '';
  if (!input) return null;
  const query = encodeURIComponent(input);
  if (engine && typeof engine === 'object' && typeof engine.template === 'string' && /^https?:\/\//i.test(engine.template)) {
    return engine.template.includes('{query}') ? engine.template.split('{query}').join(query) : engine.template;
  }
  if (engine === 'ChatGPT') return 'https://chatgpt.com/?q=' + query;
  if (engine === 'DeepSeek') return 'https://chat.deepseek.com/?autosend=1&q=' + query;
  if (engine === '豆包') return 'https://www.doubao.com/chat/';
  return (engine === 'Bing' ? 'https://www.bing.com/search?q=' : 'https://www.google.com/search?q=') + query;
}

module.exports = { httpUrl, address, searchUrl };
