# Cloudflare Worker WebSocket → TCP 代理

把 Cloudflare Workers 当作 WebSocket 到 TCP 的转发器，用于在受限网络环境下转发 TCP 流量（例如 Telegram MTProto）。

```
客户端 → SOCKS5 → 路由器代理程序 → WebSocket → Worker → TCP → 目标服务器
                      ↑
                 这里才是 WS 客户端
```

TG 客户端只看到 SOCKS5 流，看不到 WebSocket 层。认证、握手、失败处理全部由路由器代理程序完成。

---

## 快速开始

### 1. 创建 Worker

```bash
npm create cloudflare@latest -- my-ws-proxy
cd my-ws-proxy
```

把 `src/index.js` 替换成本仓库的版本。

### 2. 设置密码

密码**只从 Secret 读取**，代码里没有任何明文：

```bash
npx wrangler secret put PASSWORD
```

输入你的密码。**没有配置 `PASSWORD` 时，所有请求都会返回 404 伪装页。**

### 3. 部署

```bash
npx wrangler deploy
```

### 4. 绑定自定义域名

在 Worker 设置页 → 触发器 → 自定义域名，添加一个域名（例如 `mtg.example.com`）。

Cloudflare 会自动创建 DNS 记录。

### 5. 客户端配置

路由器代理程序需要发送两个请求头：

| 请求头 | 值 | 说明 |
|---|---|---|
| `X-Password` | 你的密码 | 与 Secret `PASSWORD` 一致 |
| `X-Target` | `目标地址:端口` | 见下方格式说明 |

---

## 协议

### X-Target 支持的格式

```
example.com:443                 ✓ 域名
1.2.3.4:443                     ✓ IPv4
[2001:b28:f23f:f005::a]:443     ✓ IPv6（RFC 3986 方括号写法）
2001:b28:f23f:f005::a:443       ✓ IPv6（裸地址，按最后一个冒号拆分）
```

IPv6 的两种写法都支持。Worker 内部会统一转成方括号形式传给 `connect()`。

> **为什么必须处理方括号**：`host:port` 这个记法在 host 含 `:` 时有歧义。RFC 3986 规定 IPv6 必须写成 `[addr]:port`。`connect()` 也只接受方括号形式，裸地址会被判为非法 hostname 并同步抛错。

### 响应行为

| 场景 | 响应 |
|---|---|
| 密码错误 / 目标非法 / 非 WebSocket 请求 | `404` 伪装页 |
| 校验通过 | `101` 立即返回 |
| TCP 连接成功 | 正常双向转发 |
| TCP 连接失败或 5 秒超时 | `ws.close(1011, "tcp open failed: ...")` |

**为什么 101 先于 TCP 连接返回**

WebSocket 的客户端是路由器代理程序，不是 TG。它预期的正常响应只有 `101`。失败通过 WS close 表达——这是标准生命周期事件，任何 WS 客户端都必须处理。

如果改成「先连目标再回 101」，连接失败时会返回 `404`，这属于 WS 升级的异常路径，部分客户端库会抛异常甚至崩溃。保持 101 先返回，可以让每一层都用自己最擅长的方式表达状态。

---

## 配置参数

全部在 `src/index.js` 顶部：

| 常量 | 默认值 | 说明 |
|---|---|---|
| `CONNECT_TIMEOUT_MS` | `7000` | TCP 连接超时。低于常见客户端握手超时，避免客户端先放弃 |
| `WS_QUEUE_HWM` | `4MB` | WebSocket 队列高水位，超过后 `desiredSize` 转负 |
| `WS_BACKLOG_MAX` | `32MB` | 积压上限，超过则主动断开连接 |
| `DECOY_TTL_MS` | `10 分钟` | 伪装页正缓存时长 |
| `DECOY_FAIL_TTL_MS` | `30 秒` | 伪装页拉取失败后的负缓存时长 |
| `DECOY_TIMEOUT_MS` | `2000` | 伪装页拉取超时 |
| `DECOY_MAX_BYTES` | `64KB` | 伪装页响应体上限 |
| `PASSWORD_MAX_LEN` | `256` | 密码长度上限 |

### 可选环境变量

| 变量 | 说明 |
|---|---|
| `DECOY_URL` | 自定义伪装页地址。**不配置时使用内置静态页，零网络请求** |

配置 `DECOY_URL` 后，Worker 会带 2 秒超时拉取，并做 10 分钟正缓存、30 秒负缓存、并发去重。拉取失败自动回退到内置静态页。

---

## 关键实现说明

### 1. WebSocket 消息类型

```js
ws.binaryType = "arraybuffer";
```

Workers 的 WebSocket 消息默认可能以 `Blob` 形式到达。如果只判断 `ArrayBuffer`，数据会被静默丢弃——表现是「握手成功但完全没有流量」。

代码同时兼容三种类型：

- `ArrayBuffer` → 直接转 `Uint8Array`
- `string` → UTF-8 编码
- `Blob` → `arrayBuffer()` 异步转换（兜底）

### 2. 消息顺序

所有消息类型共用一条 Promise 链：

```js
chain = chain.then(() => enqueue(bytes));
```

`Blob` 的 `arrayBuffer()` 是异步的。如果不串行化，后续的 `ArrayBuffer` 消息会插到未 resolve 的 `Blob` 前面，导致二进制流错序——MTProto 这类有状态协议会直接失效。

### 3. 背压保护

```js
new ByteLengthQueuingStrategy({ highWaterMark: WS_QUEUE_HWM })
```

`ByteLengthQueuingStrategy` 让 `controller.desiredSize` 反映**积压的字节数**而非条数。超过 `WS_BACKLOG_MAX` 时主动断开，避免内存无限增长。

**为什么是断开而不是丢数据**：MTProto 是有状态的二进制协议，丢一个字节整条连接就废了。断开让客户端重连，比静默损坏安全。

### 4. 常量时间密码比较

```js
let diff = A.length ^ B.length;
for (let i = 0; i < PASSWORD_MAX_LEN; i++) {
  diff |= (A.charCodeAt(i) || 0) ^ (B.charCodeAt(i) || 0);
}
```

固定 256 次循环，不随输入长度变化。超过 256 字符的输入直接判否，避免只比较前 256 位造成误判。

### 5. 伪装响应

所有拒绝路径返回同一个 404 页面。默认使用内置静态页，**不发起任何网络请求**——扫描器打多少都不会影响延迟。

---

## 已知限制

| 限制 | 说明 |
|---|---|
| 无法连接 Cloudflare 自有 IP | 平台限制。`1.1.1.1`、`1.0.0.1` 等地址的 `connect()` 会失败 |
| `ws.send()` 无背压 | Workers 的 WebSocket API 不提供发送缓冲区的反压信号。`TCP → WS` 方向无法限速 |
| 128MB 内存上限 | 每个 isolate 的总内存。`WS_BACKLOG_MAX` 设为 64MB 时，2 条连接同时积压就会撞上限 |
| 免费版每日 10 万请求 | 超出返回 Error 1027，UTC 0 点重置 |
| 无单 IP 并发限制 | 需要计数器或 Durable Object。目前依赖密码保护 |

---

## 排错

| 现象 | 可能原因 |
|---|---|
| 返回 404 | 密码错误、`X-Target` 格式非法、或未配置 `PASSWORD` |
| 101 后立刻断开 | 目标 TCP 连不上，日志里会有 `[dispatch] TCP连接失败` |
| 握手成功但没有流量 | 检查 `ws.binaryType` 是否生效，以及消息类型是否被正确识别 |
| 日志出现 `积压超限，主动断开` | 调大 `WS_BACKLOG_MAX`，或检查目标端是否读得太慢 |
| 日志出现 `1102` | isolate 内存超限，调小 `WS_BACKLOG_MAX` |
| 请求量异常增长 | 检查是否有客户端把 DNS/DoH 请求也走了代理 |

### 日志标记

| 标记 | 含义 |
|---|---|
| `[dispatch] TCP已建立` | TCP 连接成功 |
| `[dispatch] TCP连接失败` | TCP 连接失败或超时 |
| `[dispatch] 管道错误` | 转发过程中断 |
| `[dispatch] 积压超限，主动断开` | 触发背压保护 |
| `[dispatch] 内部异常` | 未预期的异常 |

拒绝路径（密码错误、目标非法等）**不打日志**，避免扫描器刷屏。

---

## 安全建议

1. **密码只放 Secret**，不要写进代码或提交到仓库
2. 定期更换密码，更换后所有客户端需同步更新
3. 如果发现陌生 IP 在使用，说明密码已泄露
4. 建议在 Cloudflare 侧配置 WAF 规则，拦截异常的 `X-Target` 值（例如 DoH 解析器地址）

---

## 变更记录

| # | 内容 |
|---|---|
| 1 | `testAddr` 支持 IPv6（`[addr]:port` 与 `addr:port`） |
| 2 | 目标拆分改用 `parseTarget()`，不再用 `split(":")` |
| 3 | `connect()` 的 IPv6 目标自动加方括号 |
| 4 | `ws.binaryType = "arraybuffer"`，兼容 `ArrayBuffer` / `string` / `Blob` |
| 5 | 统一 `safeClose()`，避免重复 `close()` 抛异常 |
| 6 | 外层异常返回 `String(error)`，不再把 Error 对象当响应体 |
| 7 | 密码改为从 Secret `PASSWORD` 读取 |
| 8 | 所有拒绝路径返回统一 404 伪装页 |
| 9 | 伪装页默认零网络请求，带超时、正负缓存、并发去重 |
| 10 | 密码比较改为常量时间 |
| 11 | TCP 连接增加 5 秒超时 |
| 12 | 超时定时器在连接成功后立即清理 |
| 13 | 消息顺序串行化，修复 Blob 乱序 |
| 14 | 背压保护，64MB 积压上限 |
| 15 | 保持 101 先返回，失败用 `ws.close(1011)` 表达 |

---

## License

MIT
