import { emit } from '@/extends/watch'
import { invalidateCache } from '@/cache'
import { decode } from '@/proxy/transform'
import { createProxyStorage, purgeExpiredStorage } from '@/proxy/storage'
import { type CookieStorageOptions, createCookieStorage } from '@/proxy/cookie'
import { activeEffect, deleteFunc, getPrefix, proxyMap } from '@/shared'
import { isObject } from '@/utils'
import type { StorageValue } from '@/types'

export { setPrefix } from './shared'
export * as db from '@/proxy/db'
export * as opfs from '@/proxy/opfs'
export * as cache from '@/proxy/cache'
export type { CookieStorageOptions } from '@/proxy/cookie'
export const local: any = createProxyStorage(localStorage)
export const session: any = createProxyStorage(sessionStorage)

const cookieBackend = createCookieStorage()
export const cookie: any = createProxyStorage(cookieBackend)

/** Configure default cookie path / domain / secure / sameSite. */
export function configureCookie(options: CookieStorageOptions) {
  cookieBackend.configure(options)
}

if (typeof window !== 'undefined') {
  purgeExpiredStorage(localStorage)
  purgeExpiredStorage(sessionStorage)
  purgeExpiredStorage(cookieBackend)

  window.addEventListener('storage', (e: StorageEvent) => {
    if (e.key && e.key.startsWith(getPrefix())) {
      const property = e.key.slice(getPrefix().length)
      invalidateCache(localStorage, property)

      let newValue: StorageValue = e.newValue
      let oldValue: StorageValue = e.oldValue
      if (e.newValue) {
        // Bind nested proxies created during decode to this key.
        activeEffect.storage = localStorage
        activeEffect.key = property
        activeEffect.proxy = local
        // Expire-only purge; do not consume disposable on cross-tab events.
        newValue = decode(e.newValue, deleteFunc(localStorage, e.key), { purgeDisposable: false })
        if (isObject(newValue))
          newValue = proxyMap.get(newValue) || newValue
      }
      if (e.oldValue) {
        // Never pass deleteFunc: old snapshots must not mutate current storage.
        oldValue = decode(e.oldValue)
        if (isObject(oldValue))
          oldValue = proxyMap.get(oldValue) || oldValue
      }

      emit(localStorage, property, newValue, oldValue)
    }
  })
}
