/**
 * Self-contained OPFS I/O worker. Must not close over module state:
 * the function body is stringified into a Blob Worker at runtime.
 */
export function runOpfsWorker() {
  const FILE_PREFIX = 'k_'
  const HEADER_SIZE = 9
  const MAGIC0 = 0x55
  const MAGIC1 = 0x58
  const MAGIC2 = 0x57
  const MAGIC3 = 0x53
  const dirCache: Record<string, any> = Object.create(null)
  const decoder = new TextDecoder()
  const workerSelf = self as unknown as {
    onmessage: ((event: MessageEvent) => void) | null
    postMessage: (message: any, transfer?: Transferable[]) => void
  }

  function isNotFound(err: unknown) {
    return !!err && typeof err === 'object' && (err as { name?: string }).name === 'NotFoundError'
  }

  function cacheKey(parts: string[]) {
    return parts.join('\0')
  }

  function invalidatePrefix(parts: string[]) {
    const prefix = cacheKey(parts)
    const nested = `${prefix}\0`
    for (const key in dirCache) {
      if (key === prefix || key.indexOf(nested) === 0)
        delete dirCache[key]
    }
  }

  async function resolveDir(parts: string[], create: boolean) {
    const key = cacheKey(parts)
    if (dirCache[key])
      return dirCache[key]

    let dir = await navigator.storage.getDirectory()
    for (let i = 0; i < parts.length; i++)
      dir = await dir.getDirectoryHandle(parts[i], { create })

    dirCache[key] = dir
    return dir
  }

  async function collectNames(dir: any): Promise<string[]> {
    const names: string[] = []
    const iterator = typeof dir.keys === 'function'
      ? dir.keys()
      : (typeof dir.entries === 'function' ? dir.entries() : null)
    if (!iterator)
      throw new Error('OPFS directory iteration is not supported.')

    const entries = typeof dir.keys !== 'function'
    while (true) {
      const step = await iterator.next()
      if (step.done)
        break
      names.push(entries ? step.value[0] : step.value)
    }
    return names
  }

  async function writeAllPositioned(access: any, bytes: Uint8Array, at: number) {
    let offset = 0
    while (offset < bytes.byteLength) {
      const written = await Promise.resolve(access.write(bytes.subarray(offset), { at: at + offset }))
      if (!written)
        throw new Error('OPFS write returned 0 bytes')
      offset += written
    }
  }

  async function writeAllAppend(access: any, bytes: Uint8Array) {
    let offset = 0
    while (offset < bytes.byteLength) {
      const written = await Promise.resolve(access.write(bytes.subarray(offset)))
      if (!written)
        throw new Error('OPFS write returned 0 bytes')
      offset += written
    }
  }

  async function readInto(access: any, view: Uint8Array, at: number) {
    let offset = 0
    while (offset < view.byteLength) {
      let n: number
      try {
        n = await Promise.resolve(access.read(view.subarray(offset), { at: at + offset }))
      }
      catch (err) {
        // Cursor reads only work safely from file start.
        if (at !== 0 || offset !== 0)
          throw err
        while (offset < view.byteLength) {
          n = await Promise.resolve(access.read(view.subarray(offset)))
          if (!n)
            return offset
          offset += n
        }
        return offset
      }
      if (!n)
        break
      offset += n
    }
    return offset
  }

  async function withAccess<T>(file: any, fn: (access: any) => Promise<T>): Promise<T> {
    if (typeof file.createSyncAccessHandle !== 'function')
      throw new Error('createSyncAccessHandle is not available')

    const access = await file.createSyncAccessHandle()
    try {
      return await fn(access)
    }
    finally {
      await Promise.resolve(access.close())
    }
  }

  async function writeFile(dir: any, fileName: string, chunks: ArrayBuffer[]) {
    const file = await dir.getFileHandle(fileName, { create: true })
    await withAccess(file, async (access) => {
      await Promise.resolve(access.truncate(0))

      try {
        let at = 0
        for (let i = 0; i < chunks.length; i++) {
          const bytes = new Uint8Array(chunks[i])
          await writeAllPositioned(access, bytes, at)
          at += bytes.byteLength
        }
      }
      catch {
        // Some environments reject positioned writes; rewrite via append cursor.
        await Promise.resolve(access.truncate(0))
        for (let i = 0; i < chunks.length; i++)
          await writeAllAppend(access, new Uint8Array(chunks[i]))
      }

      if (typeof access.flush === 'function')
        await Promise.resolve(access.flush())
    })
  }

  async function readFile(dir: any, fileName: string): Promise<ArrayBuffer | null> {
    try {
      const file = await dir.getFileHandle(fileName)
      return await withAccess(file, async (access) => {
        const size = Number(await Promise.resolve(access.getSize()))
        const buffer = new ArrayBuffer(size)
        if (size)
          await readInto(access, new Uint8Array(buffer), 0)
        return buffer
      })
    }
    catch (err) {
      if (isNotFound(err))
        return null
      throw err
    }
  }

  function decodeFileName(name: string) {
    if (name.indexOf(FILE_PREFIX) !== 0)
      return null
    try {
      return decodeURIComponent(name.slice(FILE_PREFIX.length))
    }
    catch {
      return null
    }
  }

  function isBinaryHead(bytes: Uint8Array) {
    return bytes.length >= HEADER_SIZE
      && bytes[0] === MAGIC0
      && bytes[1] === MAGIC1
      && bytes[2] === MAGIC2
      && bytes[3] === MAGIC3
  }

  async function inspectExpire(dir: any, fileName: string, now: number): Promise<'keep' | 'purge' | 'skip'> {
    try {
      const file = await dir.getFileHandle(fileName)
      return await withAccess(file, async (access) => {
        const size = Number(await Promise.resolve(access.getSize()))
        if (!size)
          return 'purge'

        const headLen = Math.min(size, 4096)
        const head = new Uint8Array(headLen)
        await readInto(access, head, 0)

        if (isBinaryHead(head)) {
          const metaLen = new DataView(head.buffer, head.byteOffset, head.byteLength).getUint32(5, true)
          const metaEnd = HEADER_SIZE + metaLen
          if (metaEnd > size)
            return 'skip'

          let metaBytes = head
          if (metaEnd > headLen) {
            metaBytes = new Uint8Array(metaEnd)
            metaBytes.set(head)
            await readInto(access, metaBytes.subarray(headLen), headLen)
          }

          const meta = JSON.parse(decoder.decode(metaBytes.subarray(HEADER_SIZE, metaEnd)))
          if (meta.expire && meta.expire <= now)
            return 'purge'
          return 'keep'
        }

        let text = decoder.decode(head)
        if (size > headLen) {
          try {
            JSON.parse(text)
          }
          catch {
            const full = new Uint8Array(size)
            full.set(head)
            await readInto(access, full.subarray(headLen), headLen)
            text = decoder.decode(full)
          }
        }

        const record = JSON.parse(text)
        if (record.expire && record.expire <= now)
          return 'purge'
        return 'keep'
      })
    }
    catch (err) {
      if (isNotFound(err))
        return 'skip'
      // Corrupt / unreadable records should not linger forever.
      return 'purge'
    }
  }

  async function removeFile(dir: any, fileName: string) {
    try {
      await dir.removeEntry(fileName)
    }
    catch (err) {
      if (!isNotFound(err))
        throw err
    }
  }

  async function listValid(dirParts: string[]) {
    const dir = await resolveDir(dirParts, true)
    const names = await collectNames(dir)
    const now = Date.now()
    const keys: string[] = []
    const purged: string[] = []

    await Promise.all(names.map(async (name: string) => {
      const key = decodeFileName(name)
      if (key == null)
        return

      const status = await inspectExpire(dir, name, now)
      if (status === 'purge') {
        await removeFile(dir, name)
        purged.push(key)
        return
      }
      if (status === 'keep')
        keys.push(key)
    }))

    return { keys, purged }
  }

  async function clearStore(dirParts: string[]) {
    if (!dirParts.length)
      throw new Error('Invalid OPFS store path.')

    const name = dirParts[dirParts.length - 1]
    const parentParts = dirParts.slice(0, -1)
    const parent = await resolveDir(parentParts, true)
    try {
      await parent.removeEntry(name, { recursive: true })
    }
    catch (err) {
      if (!isNotFound(err)) {
        const dir = await resolveDir(dirParts, true)
        const names = await collectNames(dir)
        await Promise.all(names.map((fileName: string) => removeFile(dir, fileName)))
        invalidatePrefix(dirParts)
        return
      }
    }
    invalidatePrefix(dirParts)
    await resolveDir(dirParts, true)
  }

  async function handle(data: any) {
    const dirParts: string[] = data.dirParts || []

    if (data.op === 'write') {
      const dir = await resolveDir(dirParts, true)
      await writeFile(dir, data.fileName, data.chunks || [])
      return {}
    }

    if (data.op === 'writeMany') {
      const dir = await resolveDir(dirParts, true)
      const files = data.files || []
      await Promise.all(files.map((item: any) => writeFile(dir, item.fileName, item.chunks || [])))
      return {}
    }

    if (data.op === 'read') {
      const dir = await resolveDir(dirParts, true)
      const buffer = await readFile(dir, data.fileName)
      if (!buffer)
        return { missing: true }
      return { buffer }
    }

    if (data.op === 'readMany') {
      const dir = await resolveDir(dirParts, true)
      const fileNames: string[] = data.fileNames || []
      const items = await Promise.all(fileNames.map(async (fileName) => {
        const buffer = await readFile(dir, fileName)
        if (!buffer)
          return { fileName, missing: true }
        return { fileName, buffer }
      }))
      return { items }
    }

    if (data.op === 'remove') {
      const dir = await resolveDir(dirParts, true)
      await removeFile(dir, data.fileName)
      return {}
    }

    if (data.op === 'removeMany') {
      const dir = await resolveDir(dirParts, true)
      const fileNames: string[] = data.fileNames || []
      await Promise.all(fileNames.map(fileName => removeFile(dir, fileName)))
      return {}
    }

    if (data.op === 'listValid')
      return await listValid(dirParts)

    if (data.op === 'clear') {
      await clearStore(dirParts)
      return {}
    }

    throw new Error(`Unknown OPFS worker op "${data.op}"`)
  }

  workerSelf.onmessage = (event: MessageEvent) => {
    const data = event.data || {}
    const id = data.id
    handle(data).then((result: any) => {
      const buffer = result && result.buffer
      const items = result && result.items
      const transfer: Transferable[] = []
      if (buffer)
        transfer.push(buffer)
      if (items) {
        for (let i = 0; i < items.length; i++) {
          if (items[i].buffer)
            transfer.push(items[i].buffer)
        }
      }
      workerSelf.postMessage(Object.assign({ id, ok: true }, result), transfer)
    }, (err) => {
      workerSelf.postMessage({
        id,
        ok: false,
        error: String((err && err.message) ? err.message : err),
      })
    })
  }
}
