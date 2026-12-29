import { connect } from 'cloudflare:sockets';

/**
 * ============================================================
 * Cloudflare Worker WebSocket → TCP 代理
 *
 * 必需 Secret:  PASSWORD
 * 可选变量:     DECOY_URL（自定义伪装页，不配置则使用内置静态页）
 *
 * 详细说明见 README.md
 * ============================================================
 */

// ---------- 复用对象 ----------

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

// ---------- 伪装响应 ----------

const FALLBACK_404 = "2233娘提醒 认真你就输了 非常抱歉 你要找的页面不见了";

// 统一的伪装页缓存（DeepSeek 版两个 decoyCache 重复声明会导致 SyntaxError，已合并）
let decoyCache = { body: null, type: null, ts: 0, failedUntil: 0 };
let decoyPending = null;

const DECOY_TTL_MS = 10 * 60 * 1000;
const DECOY_FAIL_TTL_MS = 30 * 1000;
const DECOY_TIMEOUT_MS = 2000;
const DECOY_MAX_BYTES = 64 * 1024;

function staticDecoy() {
  return new Response(FALLBACK_404, {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}


function cachedDecoy() {
  return new Response(decoyCache.body, {
    status: 404,
    headers: {
      "Content-Type": decoyCache.type || "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

async function decoyResponse(env) {
  // 未配置 DECOY_URL：直接返回内置静态页，不发任何网络请求
  if (!env.DECOY_URL) return staticDecoy();

  const now = Date.now();

  if (decoyCache.body && now - decoyCache.ts <= DECOY_TTL_MS) {
    return cachedDecoy();
  }

  if (now < decoyCache.failedUntil) return staticDecoy();

  if (!decoyPending) {
    decoyPending = (async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), DECOY_TIMEOUT_MS);
      try {
        const resp = await fetch(env.DECOY_URL, {
          cf: { cacheTtl: 600, cacheEverything: true },
          signal: ctrl.signal,
        });
        if (resp.status < 500) {
          const body = await resp.arrayBuffer();
          if (body.byteLength > 0 && body.byteLength <= DECOY_MAX_BYTES) {
            const type = resp.headers.get("content-type") || "application/octet-stream";
            decoyCache = { body, type, ts: Date.now(), failedUntil: 0 };
            return true;
          }
        }
        throw new Error("bad decoy response: " + resp.status);
      } catch (e) {
        decoyCache.failedUntil = Date.now() + DECOY_FAIL_TTL_MS;
        return false;
      } finally {
        clearTimeout(timer);
        decoyPending = null;
      }
    })();
  }

  await decoyPending;

  return decoyCache.body ? cachedDecoy() : staticDecoy();
}

/** 兜底：伪装页自身出错时也要返回 404，不能变成 500 */
async function safeReject(env) {
  try {
    return await decoyResponse(env);
  } catch (e) {
    return staticDecoy();
  }
}

// ---------- 常量时间密码比较 ----------

const PASSWORD_MAX_LEN = 256;

function safeEqual(a, b) {
  const A = typeof a === "string" ? a : "";
  const B = typeof b === "string" ? b : "";

  // 超长输入直接判否，避免只比较前 256 位造成误判
  if (A.length > PASSWORD_MAX_LEN || B.length > PASSWORD_MAX_LEN) return false;

  let diff = A.length ^ B.length;
  for (let i = 0; i < PASSWORD_MAX_LEN; i++) {
    diff |= (A.charCodeAt(i) || 0) ^ (B.charCodeAt(i) || 0);
  }
  return diff === 0;
}

// ---------- 超时工具 ----------

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error(label || "timeout")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ---------- 地址解析 ----------

function isValidPort(p) {
  if (!/^\d{1,5}$/.test(p)) return false;
  const n = Number(p);
  return n >= 1 && n <= 65535;
}

function isValidIPv4(s) {
  const parts = s.split(".");
  if (parts.length !== 4) return false;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return false;
    if (Number(p) > 255) return false;
  }
  return true;
}

function isValidHostname(s) {
  if (s === "localhost") return true;
  if (s.length > 253) return false;
  const labels = s.split(".");
  if (labels.length < 2) return false;
  for (const l of labels) {
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(l)) return false;
  }
  return /^[A-Za-z]{2,63}$/.test(labels[labels.length - 1]);
}

function isValidIPv6(s) {
  if (!/^[0-9A-Fa-f:.]+$/.test(s)) return false;
  if (s.indexOf(":") < 0) return false;
  const parts = s.split("::");
  if (parts.length > 2) return false;
  const compressed = parts.length === 2;

  function groups(str) {
    if (str === "") return [];
    const list = str.split(":");
    const last = list[list.length - 1];
    if (last.indexOf(".") >= 0) {
      if (!isValidIPv4(last)) return null;
      list.pop();
      list.push("0", "0");
    }
    for (const g of list) {
      if (!/^[0-9A-Fa-f]{1,4}$/.test(g)) return null;
    }
    return list;
  }

  const head = groups(parts[0]);
  const tail = compressed ? groups(parts[1]) : [];
  if (head === null || tail === null) return false;
  const total = head.length + tail.length;
  return compressed ? total <= 7 : total === 8;
}

/**
 * 解析目标地址，返回 { host, port, isV6 } 或 null
 * 支持：example.com:443 / 1.2.3.4:443 / [2001:db8::1]:443 / 2001:db8::1:443
 */
function parseTarget(addr) {
  if (typeof addr !== "string" || addr.length === 0) return null;
  let host, port, isV6 = false;

  if (addr.charAt(0) === "[") {
    const end = addr.indexOf("]");
    if (end < 0) return null;
    host = addr.slice(1, end);
    const rest = addr.slice(end + 1);
    if (rest.charAt(0) !== ":") return null;
    port = rest.slice(1);
    if (!isValidIPv6(host)) return null;
    isV6 = true;
  } else {
    const i = addr.lastIndexOf(":");
    if (i <= 0) return null;
    host = addr.slice(0, i);
    port = addr.slice(i + 1);

    if (isValidIPv4(host)) {
      // IPv4
    } else if (isValidIPv6(host)) {
      // 裸 IPv6 + 端口
      isV6 = true;
    } else if (isValidHostname(host)) {
      // 域名
    } else {
      return null;
    }
  }

  if (!isValidPort(port)) return null;
  return { host: host, port: Number(port), isV6: isV6 };
}

// ---------- 主入口 ----------

const CONNECT_TIMEOUT_MS = 7000;              // TCP 连接超时
const WS_QUEUE_HWM = 4 * 1024 * 1024;         // 队列高水位 4MB
const WS_BACKLOG_MAX = 32 * 1024 * 1024;      // 允许积压上限

export default {

  async fetch(request, env, ctx) {
    try {
      const reject = () => safeReject(env);

      const passwd = env.PASSWORD;
      if (!passwd) return reject();

      const pwd = request.headers.get("X-Password");
      if (!safeEqual(passwd, pwd || "")) return reject();

      const targetAddr = request.headers.get("X-Target");
      const target = targetAddr ? parseTarget(targetAddr) : null;
      if (!target) return reject();

      const upgrade = request.headers.get('Upgrade')?.toLowerCase();
      if (upgrade !== 'websocket' || request.method !== "GET") return reject();

      const hostname = target.isV6 ? "[" + target.host + "]" : target.host;

      const pair = new WebSocketPair();
      const [client, ws] = [pair[0], pair[1]];

      let socket;
      const safeClose = () => {
        try { ws.close() } catch { }
        try {
          const p = socket?.close();
          if (p && typeof p.catch === "function") p.catch(() => { });
        } catch { }
      };

      try {
        // 先发起连接，但不等待；立刻接受握手返回 101
        socket = connect({ hostname: hostname, port: target.port });
        ws.accept();
        try { ws.binaryType = "arraybuffer" } catch { }

        const wsReader = new ReadableStream({
          start(controller) {
            // 所有消息共用一条 Promise 链，保证严格顺序
            let chain = Promise.resolve();

            const enqueue = (bytes) => {
              // 背压保护：积压超过上限直接断开，避免内存无限增长
              const ds = controller.desiredSize;
              if (typeof ds === "number" && ds < -WS_BACKLOG_MAX) {
                console.log("[dispatch] 积压超限，主动断开:", -ds);
                safeClose();
                return;
              }
              try { controller.enqueue(bytes); } catch { }
            };

            ws.addEventListener("message", event => {
              const d = event.data;

              if (d instanceof ArrayBuffer) {
                const bytes = new Uint8Array(d);
                chain = chain.then(() => enqueue(bytes));
                return;
              }

              if (typeof d === "string") {
                const bytes = TEXT_ENCODER.encode(d);
                chain = chain.then(() => enqueue(bytes));
 return;
              }

 if (d && typeof d.arrayBuffer === "function") {
 chain = chain
                  .then(() => d.arrayBuffer())
                  .then((ab) => enqueue(new Uint8Array(ab)))
                  .catch(() => { });
 return;
              }
 });

 ws.addEventListener("close", () => { try { controller.close() } catch { } });
 ws.addEventListener("error", () => { try { controller.error("Websocket出错") } catch { } });
          }
 }, new ByteLengthQueuingStrategy({ highWaterMark: WS_QUEUE_HWM }));

 ctx.waitUntil(
 wsReader.pipeTo(socket.writable).catch(err => {
 console.log("[dispatch] 管道错误:", err && err.message ? err.message : String(err));
 safeClose();
          })
 );

        // TCP 连接：失败时用 WS close 表达（1011 内部错误）
 ctx.waitUntil(
 withTimeout(socket.opened, CONNECT_TIMEOUT_MS, "connect timeout")
            .then(() => console.log("[dispatch] TCP已建立:", hostname, target.port))
            .catch(err => {
 const msg = err && err.message ? err.message : String(err);
 console.log("[dispatch] TCP连接失败:", hostname, target.port, msg);
 const reason = TEXT_DECODER.decode(TEXT_ENCODER.encode("tcp open failed: " + msg).slice(0, 100));
 try { ws.close(1011, reason) } catch { }
 try { socket?.close() } catch { }
            })
 );

 ctx.waitUntil(
 socket.readable.pipeTo(new WritableStream({
 write(chunk) {
 try { ws.send(chunk); } catch (e) {
                // ws 已关时不再制造 close 风暴，直接让管道结束
 throw new Error("ws already closed");
              }
 },
 close() { safeClose(); },
 abort() { safeClose(); },
 })).catch(err => {
 console.log("[dispatch] 管道错误:", err && err.message ? err.message : String(err));
 safeClose();
          })
 );

 ws.addEventListener("close", safeClose);
 ws.addEventListener("error", safeClose);

 return new Response(null, {
 status: 101,
 webSocket: client
 });
 } catch (err) {
 console.log("[dispatch] 转发建立失败:", err && err.message ? err.message : String(err));
 safeClose();
 return reject();
      }

 } catch (error) {
 console.log("[dispatch] 内部异常:", error && error.message ? error.message : String(error));
 return safeReject(env);
    }
  }
}
