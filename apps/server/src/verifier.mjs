// 成绩复算池：在 worker_threads 里串行执行 verifier.verify，带队列上限、单次超时与空闲回收。
//
// verifier 模块契约（模块路径由 config.verifierModule 指定）：
//   export async function init(workerData)   // 可选；失败即视为 verifier 不可用
//   export async function verify({ header, replayBytes, patch, serverParams, models })
//        → { ok, kills, ticks, endStatus, configHash, studentModelHash, bossModelHash, extStats, reason }
//   header       已校验的回放头（契约 §5，含可选 params）
//   replayBytes  回放 body 字节（Uint8Array，游程编码）
//   patch        库中补丁 { version, params:[[key,value]…] }；基线（6）为 null（仅供参考）
//   serverParams 服务器认可的全部参数（补丁 + 配方，rules.mjs 给出）；期望配置哈希由它算出
//   models       { student: Uint8Array|null, boss: Uint8Array|null }，已按头部哈希从库中取出
//   ok=true 时 configHash 是复算的“初始”配置哈希（= 服务器期望值）；extStats 是终局扩展状态（decodeExtState 形状）
//   ok=false 时 reason 为稳定英文码：bad_replay / config_hash_mismatch / model_hash_mismatch / step_rejected /
//   result_mismatch / ticks_mismatch / bad_params / bad_setup / unknown_model / bad_model / sim_error …
//   worker 崩溃或超时会被终止，下一个任务自动重建 worker。
import { Worker } from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';

const WORKER_FILE = fileURLToPath(new URL('./verifier-worker.mjs', import.meta.url));

function sanitize(r) {
  if (r === null || typeof r !== 'object') return { ok: false, reason: 'bad_verifier_result' };
  if (r.ok !== true) return { ok: false, reason: typeof r.reason === 'string' ? r.reason.slice(0, 64) : 'rejected' };
  const isCount = (v) => Number.isInteger(v) && v >= 0 && v <= 1e9;
  if (!isCount(r.kills) || !isCount(r.ticks) || !Number.isInteger(r.endStatus)) {
    return { ok: false, reason: 'bad_verifier_result' };
  }
  const u32 = (v) => (Number.isInteger(v) && v >= 0 && v <= 0xffffffff ? v : undefined);
  return {
    ok: true, kills: r.kills, ticks: r.ticks, endStatus: r.endStatus,
    configHash: u32(r.configHash), studentModelHash: u32(r.studentModelHash), bossModelHash: u32(r.bossModelHash),
    extStats: r.extStats ?? null,
  };
}

export class VerifierPool {
  /**
   * @param {{modulePath:string, workerData?:object, timeoutMs?:number, maxQueue?:number, idleMs?:number}} o
   */
  constructor({ modulePath, workerData = {}, timeoutMs = 20000, maxQueue = 16, idleMs = 30000 }) {
    this.modulePath = modulePath;
    this.workerData = workerData;
    this.timeoutMs = timeoutMs;
    this.maxQueue = maxQueue;
    this.idleMs = idleMs;
    this.queue = [];
    this.current = null;
    this.worker = null;
    this.ready = null;
    this.idleTimer = null;
    this.closed = false;
    this.nextId = 1;
  }

  get pending() {
    return this.queue.length + (this.current ? 1 : 0);
  }

  /** 排队复算；队列满时立即返回 {ok:false, reason:'busy'}。永不抛异常。 */
  verify(job) {
    if (this.closed) return Promise.resolve({ ok: false, reason: 'verifier_unavailable' });
    if (this.pending >= this.maxQueue) return Promise.resolve({ ok: false, reason: 'busy' });
    return new Promise((resolve) => {
      this.queue.push({ id: this.nextId++, job, resolve });
      this._pump();
    });
  }

  _spawn() {
    if (this.worker) return this.ready;
    const worker = new Worker(WORKER_FILE, {
      workerData: { ...this.workerData, modulePath: pathToFileURL(this.modulePath).href },
      resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 24 },
    });
    this.worker = worker;
    this.ready = new Promise((resolve) => {
      const onMsg = (m) => {
        if (m?.type === 'ready') resolve(true);
        else if (m?.type === 'initError') resolve(false);
        else if (m?.type === 'result') this._onResult(worker, m);
      };
      worker.on('message', onMsg);
      worker.on('error', () => { resolve(false); this._onWorkerGone(worker, 'sim_error'); });
      worker.on('exit', () => { resolve(false); this._onWorkerGone(worker, 'sim_error'); });
    });
    return this.ready;
  }

  async _pump() {
    if (this.current || this.queue.length === 0 || this.closed) return;
    clearTimeout(this.idleTimer);
    const item = this.queue.shift();
    this.current = item;
    const worker = this.worker ?? (this._spawn(), this.worker);
    const ok = await this.ready;
    if (this.current !== item) return; // 已被超时或退出处理
    if (!ok) {
      this._finish(item, { ok: false, reason: 'verifier_unavailable' });
      this._dropWorker(worker);
      return;
    }
    item.timer = setTimeout(() => {
      if (this.current !== item) return;
      this._finish(item, { ok: false, reason: 'timeout' });
      this._dropWorker(worker);
    }, this.timeoutMs);
    worker.postMessage({ type: 'job', id: item.id, job: item.job });
  }

  _onResult(worker, m) {
    const item = this.current;
    if (!item || item.id !== m.id || worker !== this.worker) return;
    this._finish(item, m.error ? { ok: false, reason: 'sim_error' } : sanitize(m.result));
  }

  _onWorkerGone(worker, reason) {
    if (worker !== this.worker) return;
    this.worker = null;
    this.ready = null;
    const item = this.current;
    if (item) this._finish(item, { ok: false, reason });
  }

  _dropWorker(worker) {
    if (worker === this.worker) {
      this.worker = null;
      this.ready = null;
    }
    worker.terminate().catch(() => {});
  }

  _finish(item, result) {
    clearTimeout(item.timer);
    if (this.current === item) this.current = null;
    item.resolve(result);
    if (this.queue.length > 0) {
      setImmediate(() => this._pump());
    } else if (!this.closed && this.worker) {
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => {
        if (!this.current && this.worker) this._dropWorker(this.worker);
      }, this.idleMs);
      this.idleTimer.unref();
    }
  }

  async close() {
    this.closed = true;
    clearTimeout(this.idleTimer);
    for (const item of this.queue.splice(0)) item.resolve({ ok: false, reason: 'verifier_unavailable' });
    if (this.current) this._finish(this.current, { ok: false, reason: 'verifier_unavailable' });
    if (this.worker) {
      const w = this.worker;
      this.worker = null;
      this.ready = null;
      await w.terminate().catch(() => {});
    }
  }
}
