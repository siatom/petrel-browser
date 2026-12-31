// 广告规则解析工作进程：在主进程之外完成耗时的同步解析，避免阻塞界面事件循环。
let Engine = null;

process.parentPort?.on('message', event => {
  const message = event.data;
  if (!message || message.type !== 'parse') return;
  try {
    if (!Engine) Engine = require(message.module).FiltersEngine;
    const engine = Engine.parse(typeof message.text === 'string' ? message.text : '');
    process.parentPort.postMessage({ id: message.id, bytes: engine.serialize() });
  } catch (error) {
    process.parentPort.postMessage({ id: message.id, error: String(error?.message || error) });
  }
});
