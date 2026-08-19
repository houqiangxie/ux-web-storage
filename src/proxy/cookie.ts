import type { StorageLike } from '@/types'

export interface CookieStorageOptions {
  path?: string
  domain?: string
  secure?: boolean
  sameSite?: 'Strict' | 'Lax' | 'None'
}

const METHOD_KEYS = new Set([
  'clear',
  'getItem',
  'setItem',
  'removeItem',
  'key',
  'length',
  'configure',
  'getOptions',
])

function readCookies(): Map<string, string> {
  const map = new Map<string, string>()
  if (typeof document === 'undefined')
    return map

  const raw = document.cookie
  if (!raw)
    return map

  raw.split(';').forEach((part) => {
    const index = part.indexOf('=')
    if (index === -1)
      return
    try {
      const key = decodeURIComponent(part.slice(0, index).trim())
      const value = decodeURIComponent(part.slice(index + 1))
      if (key)
        map.set(key, value)
    }
    catch {
      // Skip malformed cookie segments (invalid % encoding).
    }
  })
  return map
}

function buildCookieAttributes(
  options: CookieStorageOptions,
  maxAge?: number,
): string {
  const parts: string[] = []
  const path = options.path ?? '/'
  parts.push(`path=${path}`)
  if (options.domain)
    parts.push(`domain=${options.domain}`)
  if (options.secure)
    parts.push('secure')
  if (options.sameSite)
    parts.push(`SameSite=${options.sameSite}`)
  if (maxAge !== undefined)
    parts.push(`Max-Age=${Math.max(0, Math.floor(maxAge))}`)
  return parts.join('; ')
}

/**
 * Cookie-backed Storage adapter for createProxyStorage.
 */
export class CookieStorage implements StorageLike {
  private options: CookieStorageOptions

  constructor(options: CookieStorageOptions = {}) {
    this.options = { path: '/', sameSite: 'Lax', ...options }
  }

  configure(options: CookieStorageOptions) {
    this.options = { ...this.options, ...options }
  }

  getOptions(): CookieStorageOptions {
    return { ...this.options }
  }

  get length(): number {
    return readCookies().size
  }

  clear(): void {
    readCookies().forEach((_, key) => this.removeItem(key))
  }

  getItem(key: string): string | null {
    return readCookies().get(key) ?? null
  }

  key(index: number): string | null {
    return [...readCookies().keys()][index] ?? null
  }

  removeItem(key: string): void {
    if (typeof document === 'undefined')
      return
    const attrs = buildCookieAttributes(this.options, 0)
    document.cookie = `${encodeURIComponent(key)}=; ${attrs}`
  }

  setItem(key: string, value: string): void {
    if (typeof document === 'undefined')
      return

    let maxAge: number | undefined
    try {
      const parsed = JSON.parse(value) as { options?: { expires?: number | string | Date } }
      const expires = parsed?.options?.expires
      if (expires !== undefined && expires !== null) {
        const expireAt = new Date(+expires).getTime()
        if (!Number.isNaN(expireAt))
          maxAge = Math.max(0, Math.ceil((expireAt - Date.now()) / 1000))
      }
    }
    catch {
      // plain string value
    }

    const attrs = buildCookieAttributes(this.options, maxAge)
    document.cookie = `${encodeURIComponent(key)}=${encodeURIComponent(value)}; ${attrs}`
  }
}

/**
 * Wrap CookieStorage so property access / Reflect.set works like Web Storage.
 */
export function createCookieStorage(options?: CookieStorageOptions): StorageLike & CookieStorage {
  const storage = new CookieStorage(options)

  return new Proxy(storage, {
    get(target, prop, receiver) {
      if (typeof prop === 'symbol' || METHOD_KEYS.has(prop))
        return Reflect.get(target, prop, receiver)

      const value = target.getItem(prop)
      return value === null ? undefined : value
    },
    set(target, prop, value) {
      if (typeof prop === 'symbol' || METHOD_KEYS.has(prop))
        return Reflect.set(target, prop, value)

      target.setItem(prop, String(value))
      return true
    },
    deleteProperty(target, prop) {
      if (typeof prop === 'symbol')
        return Reflect.deleteProperty(target, prop)
      target.removeItem(prop)
      return true
    },
    has(target, prop) {
      if (typeof prop === 'symbol' || METHOD_KEYS.has(prop))
        return Reflect.has(target, prop)
      return target.getItem(prop) !== null
    },
    ownKeys(target) {
      const keys: string[] = []
      for (let i = 0; i < target.length; i++) {
        const key = target.key(i)
        if (key)
          keys.push(key)
      }
      return keys
    },
    getOwnPropertyDescriptor(target, prop) {
      if (typeof prop === 'symbol' || METHOD_KEYS.has(prop))
        return Reflect.getOwnPropertyDescriptor(target, prop)

      const value = target.getItem(prop)
      if (value === null)
        return undefined

      return {
        configurable: true,
        enumerable: true,
        writable: true,
        value,
      }
    },
  }) as StorageLike & CookieStorage
}
