// Browsers can persist a non-exportable CryptoKey by structured clone. Only
// the public key and a signature over a server challenge leave this origin.
export function base64url(bytes: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export async function newCloudKey() {
  if (!globalThis.crypto?.subtle || !globalThis.indexedDB) return null
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])
  return { privateKey: keys.privateKey, publicKey: base64url(await crypto.subtle.exportKey('spki', keys.publicKey)) }
}

function keyStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('ekko-studio-cloud', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('keys')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      try {
        const tx = db.transaction('keys', mode)
        const request = run(tx.objectStore('keys'))
        tx.oncomplete = () => resolve(request.result)
        tx.onabort = () => reject(tx.error)
      } catch (err) { reject(err) }
      finally { db.close() }
    }
  })
}

export const saveCloudKey = (viewer: string, key: CryptoKey) =>
  keyStore('readwrite', store => store.put(key, viewer))
export const deleteCloudKey = (viewer: string) =>
  keyStore('readwrite', store => store.delete(viewer))

export async function signCloudChallenge(viewer: string, nonce: string) {
  const key = await keyStore<CryptoKey | undefined>('readonly', store => store.get(viewer))
  if (!key) throw new Error('cloud_login_required')
  const content = new TextEncoder().encode('studio-cloud-v1.' + viewer + '.' + nonce)
  return base64url(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, content))
}
