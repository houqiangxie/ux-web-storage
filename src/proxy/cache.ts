const EXPIRE_HEADER = 'x-ux-web-storage-expire'

export type CacheStrategy =
  | 'cache-first'
  | 'network-first'
  | 'network-only'
  | 'cache-only'

export interface CacheFetchOptions extends RequestInit {
  /** Default: `cache-first` */
  strategy?: CacheStrategy
  /** TTL in milliseconds. Omit to keep forever. Pass `0` to clear expire on put. */
  expire?: number
}

export interface CacheInstance {
  match: (request: RequestInfo | URL) => Promise<Response | undefined>
  put: (request: RequestInfo | URL, response: Response, expire?: number) => Promise<void>
  del: (request: RequestInfo | URL) => Promise<boolean>
  keys: () => Promise<ReadonlyArray<Request>>
  clear: () => Promise<void>
  fetch: (input: RequestInfo | URL, init?: CacheFetchOptions) => Promise<Response>
}

interface CacheContext {
  cacheName: string
  getCache: () => Promise<globalThis.Cache>
}

const cacheInstanceRegistry = new Map<string, CacheInstance>()
const namedCacheRegistry = new Map<string, CacheInstance>()

let defaultCacheName = 'ux-web-storage-cache'
let defaultUsed = false

/**
 * Whether the current environment supports Cache Storage.
 */
export function isSupported() {
  return typeof caches !== 'undefined' && typeof caches.open === 'function'
}

function assertSupported() {
  if (!isSupported())
    throw new Error('[ux-web-storage] Cache Storage is not supported in this environment.')
}

function createCacheLoader(cacheName: string) {
  let cachePromise: Promise<globalThis.Cache> | null = null
  return () => {
    assertSupported()
    if (!cachePromise) {
      cachePromise = caches.open(cacheName)
      cachePromise.catch(() => {
        cachePromise = null
      })
    }
    return cachePromise
  }
}

/**
 * Configure the default cache used by `cache.match/put/fetch/...`.
 * Must be called before the first default cache operation.
 */
export function configureDefaultStore(cacheName: string) {
  if (defaultUsed) {
    console.warn(
      '[ux-web-storage] cache.configureDefaultStore() called after the default cache was already used. '
      + 'Use getCache() for additional caches, or call configureDefaultStore() earlier.',
    )
    return
  }
  defaultCacheName = cacheName
}

/**
 * Get a shared cache instance for the given Cache Storage name.
 * The same `cacheName` always returns the same instance.
 */
export function getCache(cacheName: string): CacheInstance {
  let instance = cacheInstanceRegistry.get(cacheName)
  if (!instance) {
    const ctx: CacheContext = {
      cacheName,
      getCache: createCacheLoader(cacheName),
    }
    instance = createCacheContext(ctx)
    cacheInstanceRegistry.set(cacheName, instance)
  }
  if (cacheName === defaultCacheName)
    defaultUsed = true
  return instance
}

/**
 * Alias of `getCache()`.
 */
export function createCache(cacheName: string): CacheInstance {
  return getCache(cacheName)
}

/**
 * Register a cache instance under a short name for cross-module access.
 *
 * @example
 * // init.ts
 * cache.registerCache('assets', 'my-app-assets')
 *
 * // any module
 * await cache.useCache('assets').fetch('/logo.png')
 */
export function registerCache(name: string, cacheName: string): CacheInstance {
  const instance = getCache(cacheName)
  namedCacheRegistry.set(name, instance)
  return instance
}

/**
 * Get a previously registered cache instance by name.
 */
export function useCache(name: string): CacheInstance {
  const instance = namedCacheRegistry.get(name)
  if (!instance) {
    throw new Error(
      `[ux-web-storage] Cache "${name}" is not registered. Call registerCache("${name}", cacheName) first.`,
    )
  }
  return instance
}

function getDefaultCache(): CacheInstance {
  return getCache(defaultCacheName)
}

function toRequest(input: RequestInfo | URL): Request {
  if (input instanceof Request)
    return input
  return new Request(input)
}

/** `undefined` = keep forever / leave header; `null` = clear expire; number = absolute timestamp */
function resolveExpireAt(expire: number | undefined): number | null | undefined {
  if (expire === undefined)
    return undefined
  return expire > 0 ? expire + Date.now() : null
}

async function withExpireHeader(
  response: Response,
  expire?: number,
): Promise<Response> {
  const expireAt = resolveExpireAt(expire)
  if (expireAt === undefined)
    return response

  // Response constructor only allows status 200–599; opaque / error responses
  // (status 0) cannot be rebuilt with custom headers.
  if (response.status < 200 || response.status > 599)
    return response

  const headers = new Headers(response.headers)
  if (expireAt === null)
    headers.delete(EXPIRE_HEADER)
  else
    headers.set(EXPIRE_HEADER, String(expireAt))

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function isExpired(response: Response): boolean {
  const raw = response.headers.get(EXPIRE_HEADER)
  if (!raw)
    return false
  const expireAt = Number(raw)
  if (!Number.isFinite(expireAt))
    return false
  return expireAt < Date.now()
}

function stripExpireHeader(response: Response): Response {
  if (!response.headers.has(EXPIRE_HEADER))
    return response

  if (response.status < 200 || response.status > 599)
    return response

  const headers = new Headers(response.headers)
  headers.delete(EXPIRE_HEADER)
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

async function matchWithContext(
  request: RequestInfo | URL,
  ctx: CacheContext,
): Promise<Response | undefined> {
  const store = await ctx.getCache()
  const req = toRequest(request)
  const cached = await store.match(req)
  if (!cached)
    return undefined

  if (isExpired(cached)) {
    await store.delete(req)
    return undefined
  }

  return stripExpireHeader(cached)
}

async function putWithContext(
  request: RequestInfo | URL,
  response: Response,
  expire: number | undefined,
  ctx: CacheContext,
): Promise<void> {
  const store = await ctx.getCache()
  const req = toRequest(request)
  const toStore = await withExpireHeader(response, expire)
  await store.put(req, toStore)
}

async function delWithContext(
  request: RequestInfo | URL,
  ctx: CacheContext,
): Promise<boolean> {
  const store = await ctx.getCache()
  return store.delete(toRequest(request))
}

async function keysWithContext(ctx: CacheContext): Promise<ReadonlyArray<Request>> {
  const store = await ctx.getCache()
  const requests = await store.keys()
  const alive: Request[] = []

  for (const req of requests) {
    const cached = await store.match(req)
    if (!cached) {
      await store.delete(req)
      continue
    }
    if (isExpired(cached)) {
      await store.delete(req)
      continue
    }
    alive.push(req)
  }

  return alive
}

async function clearWithContext(ctx: CacheContext): Promise<void> {
  const store = await ctx.getCache()
  const requests = await store.keys()
  await Promise.all(requests.map(req => store.delete(req)))
}

async function networkFetch(
  input: RequestInfo | URL,
  init?: CacheFetchOptions,
): Promise<Response> {
  if (!init)
    return globalThis.fetch(input)

  const { strategy: _strategy, expire: _expire, ...requestInit } = init
  return globalThis.fetch(input, requestInit)
}

async function fetchWithContext(
  input: RequestInfo | URL,
  init: CacheFetchOptions | undefined,
  ctx: CacheContext,
): Promise<Response> {
  const strategy = init?.strategy ?? 'cache-first'
  const expire = init?.expire
  const req = toRequest(input)

  if (strategy === 'network-only') {
    const response = await networkFetch(input, init)
    if (response.ok)
      await putWithContext(req, response.clone(), expire, ctx)
    return response
  }

  if (strategy === 'cache-only') {
    const cached = await matchWithContext(req, ctx)
    if (!cached)
      throw new Error(`[ux-web-storage] cache-only miss: ${req.url}`)
    return cached
  }

  if (strategy === 'network-first') {
    try {
      const response = await networkFetch(input, init)
      if (response.ok) {
        await putWithContext(req, response.clone(), expire, ctx)
        return response
      }
      const cached = await matchWithContext(req, ctx)
      if (cached)
        return cached
      return response
    }
    catch (error) {
      const cached = await matchWithContext(req, ctx)
      if (cached)
        return cached
      throw error
    }
  }

  // cache-first (default)
  const cached = await matchWithContext(req, ctx)
  if (cached)
    return cached

  const response = await networkFetch(input, init)
  if (response.ok)
    await putWithContext(req, response.clone(), expire, ctx)
  return response
}

function createCacheContext(ctx: CacheContext): CacheInstance {
  return {
    match: request => matchWithContext(request, ctx),
    put: (request, response, expire) => putWithContext(request, response, expire, ctx),
    del: request => delWithContext(request, ctx),
    keys: () => keysWithContext(ctx),
    clear: () => clearWithContext(ctx),
    fetch: (input, init) => fetchWithContext(input, init, ctx),
  }
}

/**
 * Read a cached Response by URL / Request.
 * Expired entries are deleted and treated as miss.
 */
export function match(request: RequestInfo | URL): Promise<Response | undefined> {
  return getDefaultCache().match(request)
}

/**
 * Store a Response for the given URL / Request.
 */
export function put(
  request: RequestInfo | URL,
  response: Response,
  expire?: number,
): Promise<void> {
  return getDefaultCache().put(request, response, expire)
}

/**
 * Delete a cached entry.
 */
export function del(request: RequestInfo | URL): Promise<boolean> {
  return getDefaultCache().del(request)
}

/**
 * List non-expired Request keys in the default cache.
 */
export function keys(): Promise<ReadonlyArray<Request>> {
  return getDefaultCache().keys()
}

/**
 * Clear the default cache.
 */
export function clear(): Promise<void> {
  return getDefaultCache().clear()
}

/**
 * Fetch a URL with Cache Storage.
 * Default strategy is `cache-first`: use cache when present, otherwise network then put.
 */
export function fetch(
  input: RequestInfo | URL,
  init?: CacheFetchOptions,
): Promise<Response> {
  return getDefaultCache().fetch(input, init)
}
