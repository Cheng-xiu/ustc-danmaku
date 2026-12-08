// 复算工作线程：加载 verifier 模块，逐个处理主线程发来的任务。
import { parentPort, workerData } from 'node:worker_threads';

let verify = null;
try {
  const mod = await import(workerData.modulePath);
  verify = mod.verify ?? mod.default?.verify ?? (typeof mod.default === 'function' ? mod.default : null);
  if (typeof verify !== 'function') throw new Error('verifier 模块未导出 verify');
  if (typeof mod.init === 'function') await mod.init(workerData);
  parentPort.postMessage({ type: 'ready' });
} catch (e) {
  parentPort.postMessage({ type: 'initError', message: String(e?.message ?? e) });
}

parentPort.on('message', async (msg) => {
  if (msg?.type !== 'job' || verify === null) return;
  try {
    const result = await verify(msg.job);
    parentPort.postMessage({ type: 'result', id: msg.id, result });
  } catch (e) {
    parentPort.postMessage({ type: 'result', id: msg.id, error: String(e?.message ?? e) });
  }
});
