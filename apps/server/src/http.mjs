// HTTP 工具：统一错误格式、请求体读取（带大小上限）、Bearer 令牌、客户端 IP。
import { Buffer } from 'node:buffer';

export class HttpError extends Error {
  /**
   * @param {number} status HTTP 状态码
   * @param {string} code 稳定的英文错误码
   * @param {string} message 面向用户的中文说明
   * @param {object} [extra] 附加字段，合并进 error 对象
   */
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
    this.headers = {};
  }
}

export function errorBody(code, message, extra = {}) {
  return { error: { code, message, ...extra } };
}

export function sendJson(res, status, body, headers = {}) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': data.length,
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(data);
}

export function sendError(res, err) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const status = err instanceof HttpError ? err.status : 500;
  const body = err instanceof HttpError
    ? errorBody(err.code, err.message, err.extra)
    : errorBody('internal_error', '服务器内部错误');
  const headers = err instanceof HttpError ? { ...err.headers } : {};
  sendJson(res, status, body, headers);
}

const DRAIN_MAX = 8 * 1024 * 1024;

/**
 * 超限后丢弃剩余请求体（最多 DRAIN_MAX 字节，再多就断开）。
 * 直接关闭连接会让仍在发送的客户端收到 RST 而读不到 413 响应。
 */
function drain(req, already) {
  let n = already;
  if (n > DRAIN_MAX) {
    req.destroy();
    return;
  }
  req.on('data', (c) => {
    n += c.length;
    if (n > DRAIN_MAX) req.destroy();
  });
  req.resume();
}

/** 读取请求体；超过 limit 字节立即以 413 拒绝。 */
export function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      drain(req, 0);
      reject(new HttpError(413, 'body_too_large', `请求体过大（上限 ${limit} 字节）`));
      return;
    }
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      fn(v);
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) {
        drain(req, size);
        finish(reject, new HttpError(413, 'body_too_large', `请求体过大（上限 ${limit} 字节）`));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => finish(resolve, Buffer.concat(chunks, size));
    const onError = () => finish(reject, new HttpError(400, 'bad_request', '请求读取失败'));
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

export async function readJson(req, limit) {
  const buf = await readBody(req, limit);
  if (buf.length === 0) throw new HttpError(400, 'bad_json', '请求体为空，需要 JSON');
  let value;
  try {
    value = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, 'bad_json', '请求体不是合法的 JSON');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'bad_json', '请求体必须是 JSON 对象');
  }
  return value;
}

export function getBearer(req) {
  const h = req.headers.authorization;
  if (typeof h !== 'string') return null;
  const m = /^Bearer\s+(\S{8,256})$/i.exec(h);
  return m ? m[1] : null;
}

export function clientIp(req, trustProxy = false) {
  let ip = req.socket?.remoteAddress ?? 'unknown';
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.length > 0) ip = xff.split(',')[0].trim();
  }
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}
