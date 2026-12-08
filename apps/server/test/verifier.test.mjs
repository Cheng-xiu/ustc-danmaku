import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VerifierPool } from '../src/verifier.mjs';
import { FAKE_VERIFIER, makeRun } from './support/harness.mjs';
import { HOOKS } from './support/fake-verifier.mjs';

const job = (opts) => {
  const r = makeRun(opts);
  return { header: r.header, replayBytes: r.bytes, patch: null, models: { student: null, boss: null } };
};

test('复算池：正常任务返回规范化结果', async (t) => {
  const pool = new VerifierPool({ modulePath: FAKE_VERIFIER, timeoutMs: 3000 });
  t.after(() => pool.close());
  const r = await pool.verify(job({ kills: 6, ticks: 300 }));
  assert.equal(r.ok, true);
  assert.equal(r.kills, 6);
  assert.equal(r.ticks, 300);
  assert.equal(r.endStatus, 2);
  assert.ok(r.extStats && r.extStats.patterns.length === 4);
  assert.equal(r.configHash, 0xabc, '初始配置哈希透传');
});

test('复算池：拒绝路径（坏回放、配置哈希、崩溃）原样透传稳定原因码', async (t) => {
  const pool = new VerifierPool({ modulePath: FAKE_VERIFIER, timeoutMs: 3000 });
  t.after(() => pool.close());
  const bad = job();
  bad.replayBytes = new Uint8Array(5);
  assert.deepEqual(await pool.verify(bad), { ok: false, reason: 'bad_replay' });
  const thrown = await pool.verify(job({ seedLo: HOOKS.THROW }));
  assert.deepEqual(thrown, { ok: false, reason: 'sim_error' });
  const noModel = job({ flags: 4, studentModelHash: 5 });
  assert.deepEqual(await pool.verify(noModel), { ok: false, reason: 'model_hash_mismatch' });
  // 崩溃后池仍可继续使用
  assert.equal((await pool.verify(job())).ok, true);
  // worker 线程直接退出：本任务 sim_error，下一个任务自动重建 worker
  assert.deepEqual(await pool.verify(job({ seedLo: HOOKS.CRASH })), { ok: false, reason: 'sim_error' });
  assert.equal((await pool.verify(job({ seedLo: 77 }))).ok, true);
});

test('复算池：串行执行（慢任务不重叠）、队列上限返回 busy', async (t) => {
  const pool = new VerifierPool({ modulePath: FAKE_VERIFIER, timeoutMs: 5000, maxQueue: 3 });
  t.after(() => pool.close());
  await pool.verify(job()); // 预热 worker，排除启动时间
  const t0 = Date.now();
  const ps = [1, 2, 3].map(() => pool.verify(job({ seedLo: HOOKS.SLOW })));
  assert.equal(pool.pending, 3);
  const over = await pool.verify(job());
  assert.deepEqual(over, { ok: false, reason: 'busy' });
  const rs = await Promise.all(ps);
  const dt = Date.now() - t0;
  assert.ok(rs.every((r) => r.ok));
  assert.ok(dt >= 140 * 3, `三个 150ms 任务应串行，实际 ${dt}ms`);
  assert.equal(pool.pending, 0);
});

test('复算池：超时后终止并重建 worker，队列中的后续任务继续', async (t) => {
  const pool = new VerifierPool({ modulePath: FAKE_VERIFIER, timeoutMs: 400 });
  t.after(() => pool.close());
  const hung = pool.verify(job({ seedLo: HOOKS.HANG }));
  const next = pool.verify(job({ seedLo: 3 }));
  assert.deepEqual(await hung, { ok: false, reason: 'timeout' });
  assert.equal((await next).ok, true);
});

test('复算池：同步死循环（不让出事件循环）也能按时终止，worker 重建后继续服务', async (t) => {
  const pool = new VerifierPool({ modulePath: FAKE_VERIFIER, timeoutMs: 300 });
  t.after(() => pool.close());
  const t0 = Date.now();
  const spin = pool.verify(job({ seedLo: HOOKS.SPIN }));
  const next = pool.verify(job({ seedLo: 4 }));
  assert.deepEqual(await spin, { ok: false, reason: 'timeout' });
  const r = await next;
  assert.equal(r.ok, true);
  assert.ok(Date.now() - t0 < 5000, `超时后应很快恢复，实际 ${Date.now() - t0} ms`);
  assert.equal(pool.pending, 0);
});

test('复算池：模块不存在或加载失败 → verifier_unavailable；非法返回值被拒', async (t) => {
  const missing = new VerifierPool({ modulePath: join(tmpdir(), 'no-such-verifier.mjs'), timeoutMs: 2000 });
  t.after(() => missing.close());
  assert.deepEqual(await missing.verify(job()), { ok: false, reason: 'verifier_unavailable' });

  const dir = mkdtempSync(join(tmpdir(), 'danmaku-vp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const garbage = join(dir, 'garbage.mjs');
  writeFileSync(garbage, 'export async function verify(){ return { ok: true, kills: -1, ticks: 1, endStatus: 2 }; }');
  const g = new VerifierPool({ modulePath: garbage, timeoutMs: 2000 });
  t.after(() => g.close());
  assert.deepEqual(await g.verify(job()), { ok: false, reason: 'bad_verifier_result' });

  const failInit = join(dir, 'failinit.mjs');
  writeFileSync(failInit, 'export async function init(){ throw new Error("wasm missing"); }\nexport async function verify(){ return { ok: true }; }');
  const f = new VerifierPool({ modulePath: failInit, timeoutMs: 2000 });
  t.after(() => f.close());
  assert.deepEqual(await f.verify(job()), { ok: false, reason: 'verifier_unavailable' });
});

test('复算池：真实复算器找不到 wasm 时明确报告不可用，而不是放行', async (t) => {
  const real = new URL('../src/verifier-wasm.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const pool = new VerifierPool({ modulePath: real, workerData: { wasmPath: join(tmpdir(), 'nope.wasm') }, timeoutMs: 3000 });
  t.after(() => pool.close());
  assert.deepEqual(await pool.verify(job()), { ok: false, reason: 'verifier_unavailable' });
});

test('复算池：close 让排队中的任务以 verifier_unavailable 结束', async () => {
  const pool = new VerifierPool({ modulePath: FAKE_VERIFIER, timeoutMs: 5000 });
  const a = pool.verify(job({ seedLo: HOOKS.SLOW }));
  const b = pool.verify(job());
  await pool.close();
  assert.equal((await a).ok, false);
  assert.deepEqual(await b, { ok: false, reason: 'verifier_unavailable' });
  assert.deepEqual(await pool.verify(job()), { ok: false, reason: 'verifier_unavailable' });
});
