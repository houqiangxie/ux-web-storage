
# ux-web-storage

增强版 Web Storage 工具库，统一封装多种浏览器存储：

| 导出 | 底层 | API 风格 |
|------|------|----------|
| `local` | localStorage | 同步 Proxy |
| `session` | sessionStorage | 同步 Proxy |
| `cookie` | document.cookie | 同步 Proxy（同 local） |
| `db` | IndexedDB | 异步 KV |
| `opfs` | OPFS | 异步 KV |
| `cache` | Cache Storage | 异步 URL → Response |

## 安装

```shell
npm i ux-web-storage
```

## 快速开始

```js
import {
  cache,
  configureCookie,
  cookie,
  db,
  local,
  opfs,
  session,
  setPrefix,
} from 'ux-web-storage'

// 可选：设置 key 前缀，避免和其他库冲突
setPrefix('my-app')

local.user = { name: 'Tom' }
local.user.name = 'Jerry' // 嵌套修改自动同步

session.token = 'abc'

configureCookie({ path: '/', sameSite: 'Lax' })
cookie.theme = 'dark'

await db.set('config', { theme: 'dark' })
const config = await db.get('config')

await opfs.set('avatar', file)
const avatar = await opfs.get('avatar')

const res = await cache.fetch('https://cdn.example.com/data.json', {
  expire: 60_000,
})
const data = await res.json()
```

---

## local / session / cookie

`local`、`session`、`cookie` API 完全一致，区别仅在于底层存储。

### 基础读写

支持直接赋值、删除，类型保持不变：

```js
local.test = 'hello'
local.test = 0
local.test = false
local.test = null
local.test = undefined
delete local.test

local.test = { hello: 'world' }
local.test.hello = 'world' // 嵌套对象可直接改

local.test = ['a']
local.test.push('b')

local.test = new Date()
local.test = /abc/g
local.test = () => 'hi'
```

也支持原生风格 API：

```js
local.setItem('key', value)
local.getItem('key')
local.removeItem('key')
local.clear()
local.key(0)
local.length
```

### 订阅变更

```js
local.on('user', (newVal, oldVal) => {
  console.log(newVal, oldVal)
})

// 监听嵌套属性
local.on('user.name', (newVal, oldVal) => {})

local.once('token', fn) // 只触发一次
local.off('token', fn) // 取消订阅
local.off('token') // 取消该 key 所有订阅
local.off() // 取消所有订阅
```

### 过期时间

```js
// 10 秒后过期（毫秒）
local.setItem('token', 'xxx', { expires: 10000 })

// 或
local.setExpires('token', 10000)
local.getExpires('token') // => Date
local.removeExpires('token')
```

过期后读取返回 `undefined`，并在读取时自动删除。页面启动时也会扫描清理过期项。

### 一次性读取（disposable）

```js
local.setItem('code', '123456', { disposable: true })

local.code // '123456'
local.code // undefined（第二次读自动删除）
```

### 跨标签页同步

`local` 通过浏览器 `storage` 事件同步，其他标签页修改后会触发 `local.on` 回调。`session` 仅在当前标签页有效。`cookie` 同域下各标签页共享，但不会自动触发其他页的 `on`。

### cookie

基于 `document.cookie`，适合需要随请求发送的小数据（注意体积限制，一般单 cookie ~4KB）：

```js
import { configureCookie, cookie } from 'ux-web-storage'

configureCookie({
  path: '/',
  sameSite: 'Lax',
  // secure: true,
  // domain: '.example.com',
})

cookie.theme = 'dark'
cookie.setItem('token', 'xxx', { expires: 60000 }) // 同时写入 Cookie Max-Age
```

---

## IndexedDB（db）

所有读写方法都是 **异步的**，需要 `await` 或 `.then()`。

### 两种用法

| 场景 | 用法 |
|------|------|
| 整个项目只用一个 store | `configureDefaultStore` + `db.get/set` |
| 多个 store 或跨模块 | `registerDb` + `useDb`（或 `getDb`） |

### 单 store：`configureDefaultStore` + `db.*`

默认使用 `indexdb-store` / `indexdb`，也可在 **第一次读写前** 改成自己的：

```js
import { db } from 'ux-web-storage'

// 可选，入口执行一次
db.configureDefaultStore('my-app', 'main')

await db.set('uid', 1)
await db.set('token', 'abc', 60000) // 第三参数：过期毫秒数

const uid = await db.get('uid')
const list = await db.getMany(['uid', 'token'])

await db.setMany([
  ['a', 1],
  ['b', 2],
])

await db.update('uid', old => (old ?? 0) + 1)

await db.del('token')
await db.delMany(['a', 'b'])
await db.clear()

const allKeys = await db.keys()
const allValues = await db.values()
const allEntries = await db.entries()

db.on('uid', val => console.log(val))
db.off('uid', callback)
```

### 过期时间

```js
// set：第三参数为过期毫秒数
await db.set('token', 'abc', 60000)

// setMany：第二参数为过期毫秒数，作用于本批所有 key
await db.setMany([
  ['a', 1],
  ['b', 2],
], 60000)

// update：第三参数可选
await db.update('uid', old => (old ?? 0) + 1) // 只改值，保留原过期时间
await db.update('token', old => old, 60000) // 改值并重置过期时间
await db.update('token', old => old, 0) // 改值并清除过期（永不过期）

// 过期后 get 返回 undefined，并自动删除
const token = await db.get('token')
```

| 方法 | 过期参数 | 行为 |
|------|----------|------|
| `set(key, val, expire?)` | 第 3 参数 | 设置值 + 过期时间 |
| `setMany(entries, expire?)` | 第 2 参数 | 批量写入，**同一过期时间**作用于所有 key |
| `update(key, fn, expire?)` | 第 3 参数 | 不传：只更新值，**保留**原过期；传毫秒数：重置过期；传 `0`：清除过期 |

### 订阅变更（含过期）

```js
const users = db.useDb('users')

users.on('token', (val) => {
  console.log(val)
})

await users.set('token', 'abc')
// 写入事件 => 'abc'

await users.setMany([['a', 1], ['b', 2]], 60000)
// 写入事件 => 1、2（各 key 的 on 分别触发）

await users.update('a', old => (old ?? 0) + 1)
// 写入事件 => 新值（保留原过期时间）

await users.set('token', 'abc', 1000)
// 写入事件 => 'abc'
// 过期后首次 get / getMany / values / entries 触发清理：
// 过期事件 => null
```

说明：

- **写入类操作**（`set` / `setMany` / `update`）成功后，`on` 触发 **新值**
- **删除 / 过期清理**时，`on` 触发 **`null`**
- `setMany` 会对每个 key 分别触发一次 `on`
- `update` 不传过期参数时 **不会** 改变过期时间，只更新业务值
- 过期仍是 **惰性清理**：到点后不会自动触发，需读取时才清理并通知 `null`

### 跨标签页同步

`db` 通过 `BroadcastChannel` 同步变更通知：其他标签页 `set` / `del` / `clear` 等写操作后，本页的 `db.on` / 实例 `.on()` 会触发。接收方从 IndexedDB 读取最新值后再回调，消息体只含 `{ dbName, storeName, key, action }`，不传大对象。

`local` 见上文「跨标签页同步」；`session` 仅在当前标签页有效。

### 多 store：`registerDb` + `useDb`

#### 方式 1：`getDb()` — 推荐

相同 `(dbName, storeName)` 全局共享同一实例，不同模块直接调用即可，**无需重复初始化**：

```js
// module-a.ts
await db.getDb('my-app', 'users').set('uid', 1)

// module-b.ts
const uid = await db.getDb('my-app', 'users').get('uid')
```

`createDb()` 是 `getDb()` 的别名。

#### 方式 2：`registerDb` + `useDb` — 跨模块更简洁

```js
// main.ts（入口执行一次）
db.registerDb('users', 'my-app', 'users')
db.registerDb('cache', 'my-app', 'cache')

// 任意模块
const users = db.useDb('users') // 同步，不需要 await

await users.set('uid', 1)
const uid = await users.get('uid')

users.on('uid', val => console.log(val))
users.off('uid', callback)
```

### async / await 说明

| 方法 | 是否异步 | 需要 await |
|------|----------|-----------|
| `useDb()` / `getDb()` | 否 | 否 |
| `on()` / `off()` | 否 | 否 |
| `get/set/del/clear/...` | 是 | **是** |

```js
// ✅
const users = db.useDb('users')
await users.set('uid', 1)
const uid = await users.get('uid')

// ❌ uid 是 Promise，不是实际值
const uid = users.get('uid')

// ❌ set 没 await，get 可能读到旧值
users.set('uid', 1)
const uid = await users.get('uid')
```

### 同一数据库多个 Object Store

同一个 database 下可以随意注册多个 store，库会自动检测并创建缺失的 store：

```js
// 任意顺序、任意模块，直接写就行
db.registerDb('users', 'my-app', 'users')
db.registerDb('cache', 'my-app', 'cache')
db.registerDb('logs', 'my-app', 'logs')

await db.useDb('users').set('uid', 1)
await db.useDb('cache').set('theme', 'dark')
```

---

## OPFS（opfs）

基于 [Origin Private File System](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system) 的异步 KV，API 与 `db` 对齐。适合存较大数据、`Blob` / `File` / `ArrayBuffer` 等二进制内容。

所有读写方法都是 **异步的**，需要 `await` 或 `.then()`。

### 两种用法

| 场景 | 用法 |
|------|------|
| 整个项目只用一个 store | `configureDefaultStore` + `opfs.get/set` |
| 多个 store 或跨模块 | `registerOpfs` + `useOpfs`（或 `getOpfs`） |

### 单 store：`configureDefaultStore` + `opfs.*`

默认使用 `opfs-store` / `opfs`，也可在 **第一次读写前** 改成自己的：

```js
import { opfs } from 'ux-web-storage'

// 可选，入口执行一次
opfs.configureDefaultStore('my-app', 'main')

await opfs.set('uid', 1)
await opfs.set('token', 'abc', 60000) // 第三参数：过期毫秒数

const uid = await opfs.get('uid')
const list = await opfs.getMany(['uid', 'token'])

await opfs.setMany([
  ['a', 1],
  ['b', 2],
])

await opfs.update('uid', old => (old ?? 0) + 1)

await opfs.del('token')
await opfs.delMany(['a', 'b'])
await opfs.clear()

const allKeys = await opfs.keys()
const allValues = await opfs.values()
const allEntries = await opfs.entries()

opfs.on('uid', val => console.log(val))
opfs.off('uid', callback)
```

### 过期时间

与 `db` 相同：

```js
await opfs.set('token', 'abc', 60000)
await opfs.setMany([['a', 1], ['b', 2]], 60000)
await opfs.update('uid', old => (old ?? 0) + 1) // 只改值，保留原过期时间
await opfs.update('token', old => old, 60000) // 改值并重置过期时间
await opfs.update('token', old => old, 0) // 改值并清除过期（永不过期）
```

过期后 `get` / `keys` / `values` / `entries` 都会跳过并删除过期项。页面空闲时会对默认 store 做一次扫描清理；读写时也会惰性清理并通知 `null`。

### 二进制

`Blob` / `File` / `ArrayBuffer` / `TypedArray` 按二进制写入，不会走 JSON：

```js
await opfs.set('avatar', file)
const avatar = await opfs.get('avatar') // File

await opfs.set('buffer', new Uint8Array([1, 2, 3]))
const bytes = await opfs.get('buffer') // Uint8Array
```

普通对象、数组、`Date`、`Map`、`Set` 等与 `local` 一样按类型序列化。

### 订阅变更 / 跨标签页同步

`on` / `off` 行为与 `db` 相同：写入后回调新值，删除或过期清理时回调 `null`。

跨标签页通过 `BroadcastChannel` 同步。小数据（约 64KB 以内）会把值一并广播，对端直接回调；大数据 / 二进制只通知 key，对端再从 OPFS 读取。同一 origin 下各标签页共享同一份 OPFS 文件。

### 多 store：`registerOpfs` + `useOpfs`

#### 方式 1：`getOpfs()` — 推荐

相同 `(dirName, storeName)` 全局共享同一实例：

```js
await opfs.getOpfs('my-app', 'files').set('avatar', file)
const avatar = await opfs.getOpfs('my-app', 'files').get('avatar')
```

`createOpfs()` 是 `getOpfs()` 的别名。

#### 方式 2：`registerOpfs` + `useOpfs`

```js
// main.ts（入口执行一次）
opfs.registerOpfs('files', 'my-app', 'files')
opfs.registerOpfs('cache', 'my-app', 'cache')

const files = opfs.useOpfs('files') // 同步，不需要 await
await files.set('avatar', file)
```

数据实际落在 OPFS 目录 `ux-web-storage/{dirName}/{storeName}/` 下。

### 环境检测

```js
if (opfs.isSupported())
  await opfs.set('ok', 1)
```

需要安全上下文（HTTPS 或 localhost）。Chrome 86+、Safari 15.2+、Firefox 111+。所有读写都在专用 Web Worker 内通过 `createSyncAccessHandle` 完成，避免大文件阻塞主线程；不同 key 可并行，`clear` / 目录扫描使用 store 级互斥锁。

---

## cache（Cache Storage）

按 **URL** 缓存 `Response`，适合静态资源、接口 JSON、离线兜底。默认策略是 **cache-first**。

### 基础：`fetch`（推荐）

```js
import { cache } from 'ux-web-storage'

// 有缓存直接返回；没有则请求网络并写入缓存
const res = await cache.fetch('https://cdn.example.com/app.js')
const text = await res.text()

// 60 秒后过期（毫秒）；过期后当作未命中，会重新请求
const jsonRes = await cache.fetch('/api/config', {
  expire: 60_000,
})
const config = await jsonRes.json()
```

`cache.fetch` 的其余参数与原生 `fetch` 的 `RequestInit` 相同（`method` / `headers` / `body` 等）。

### 策略 `strategy`

| 策略 | 行为 |
|------|------|
| `cache-first`（默认） | 命中缓存则返回；否则网络请求，成功后写入 |
| `network-first` | 先网络；失败时回退缓存 |
| `network-only` | 始终走网络；成功后仍写入缓存 |
| `cache-only` | 只用缓存；未命中抛错 |

```js
await cache.fetch(url, { strategy: 'network-first', expire: 30_000 })
```

### 手动 put / match / del

```js
const response = await fetch(url)
await cache.put(url, response.clone(), 60_000)

const cached = await cache.match(url) // Response | undefined
await cache.del(url)
await cache.clear()
const requests = await cache.keys()
```

过期信息写在响应头 `x-ux-web-storage-expire` 中；`match` / `fetch` / `keys` 会自动跳过并清理过期条目。

### 多 cache：`getCache` / `registerCache`

```js
// 相同 cacheName 全局共享同一实例
await cache.getCache('my-app-assets').fetch('/logo.png')

// 或注册短名
cache.registerCache('assets', 'my-app-assets')
await cache.useCache('assets').fetch('/logo.png')
```

默认 cache 名为 `ux-web-storage-cache`，与 `getCache('ux-web-storage-cache')` 互通。可用 `cache.configureDefaultStore(name)` 在首次使用前改名。

### 环境检测

```js
if (cache.isSupported())
  await cache.fetch('/data.json')
```

需要安全上下文（HTTPS 或 localhost）。Chrome / Firefox / Safari 均支持 Cache Storage。

---

## API 一览

### 导出

| 导出 | 说明 |
|------|------|
| `local` | localStorage 代理 |
| `session` | sessionStorage 代理 |
| `cookie` | Cookie 代理 |
| `configureCookie(options)` | 配置 cookie 的 path / domain / secure / sameSite |
| `db` | IndexedDB 模块 |
| `opfs` | OPFS 模块 |
| `cache` | Cache Storage 模块 |
| `setPrefix(prefix)` | 设置 local/session/cookie key 前缀 |

### db / opfs 方法

| 方法 | 说明 |
|------|------|
| `configureDefaultStore(...)` | 配置默认 store |
| `getDb` / `getOpfs` | 获取共享实例 |
| `createDb` / `createOpfs` | 同上别名 |
| `registerDb` / `registerOpfs` | 注册命名实例 |
| `useDb` / `useOpfs` | 获取命名实例 |
| `get/set/setMany/getMany/update` | 默认 store 读写 |
| `del/delMany/clear` | 删除 |
| `keys/values/entries` | 批量查询 |
| `on/off` | 订阅 / 取消订阅 |
| `isSupported()` | opfs 环境检测 |

### cache 方法

| 方法 | 说明 |
|------|------|
| `configureDefaultStore(name)` | 配置默认 cache 名 |
| `getCache` / `createCache` | 获取共享实例 |
| `registerCache` / `useCache` | 注册 / 获取命名实例 |
| `fetch(url, options?)` | 按策略拉取并缓存（默认 cache-first） |
| `match` / `put` / `del` | 读写删除 |
| `keys` / `clear` | 列出 / 清空 |
| `isSupported()` | Cache Storage 环境检测 |

---

## 注意事项

1. **Function / RegExp** 序列化使用 `eval` 还原，仅建议在可信环境使用。
2. **IndexedDB / OPFS** 容量远大于 localStorage / cookie，适合存较大数据。
3. **默认 db 与 getDb 默认 store 互通**：`db.set()` 和 `db.getDb('indexdb-store', 'indexdb').get()` 读写同一数据，`db.on()` 与实例 `.on()` 共享订阅。
4. **不同 store 的 `on` 相互隔离**，相同 key 名不会串扰。
5. **OPFS** 需安全上下文与 Web Worker；`Blob` / `File` / `ArrayBuffer` 以二进制存储。默认 store 为 `opfs-store` / `opfs`，与 `getOpfs('opfs-store', 'opfs')` 互通。若页面 CSP 禁止 `blob:` Worker，OPFS 将无法初始化。
6. **cookie** 有体积与数量限制，且会随 HTTP 请求发送；敏感大数据请用 `db` / `opfs`。
7. **cache** 存的是 `Response`（按 URL），不是任意 JS 对象；跨标签页同一 origin 天然共享。默认 cache 名为 `ux-web-storage-cache`。
