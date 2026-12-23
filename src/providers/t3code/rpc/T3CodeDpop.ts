import { Buffer } from 'node:buffer';

const KEY_STORE = 'keys';
const DEVICE_KEY = 't3code-device';

function openDeviceKeyStore(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('claudian-t3code-device-keys', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(KEY_STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Could not open the T3 Code key database.'));
  });
}

async function accessDeviceKey(candidate?: CryptoKeyPair): Promise<CryptoKeyPair | undefined> {
  const database = await openDeviceKeyStore();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(KEY_STORE, candidate ? 'readwrite' : 'readonly');
      const store = transaction.objectStore(KEY_STORE);
      const request = store.get(DEVICE_KEY) as IDBRequest<CryptoKeyPair | undefined>;
      let key: CryptoKeyPair | undefined;
      request.onsuccess = () => {
        key = request.result ?? candidate;
        if (!request.result && candidate) {
          store.add(candidate, DEVICE_KEY);
        }
      };
      transaction.oncomplete = () => resolve(key);
      transaction.onabort = () => reject(transaction.error ?? new Error('Could not access the T3 Code device key.'));
    });
  } finally {
    database.close();
  }
}

export async function loadT3DeviceKey(create: boolean): Promise<CryptoKeyPair | undefined> {
  const key = await accessDeviceKey();
  if (key || !create) {
    return key;
  }

  // Persist the non-exportable key in Obsidian's local profile, outside vault sync.
  const candidate = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify'],
  );
  return accessDeviceKey(candidate);
}

const encodeJSON = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

export async function createT3DpopProof(
  key: CryptoKeyPair,
  method: 'GET' | 'POST',
  rawUrl: string,
  accessToken?: string,
): Promise<string> {
  const url = new URL(rawUrl);
  url.search = '';
  url.hash = '';
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', key.publicKey);
  const header = encodeJSON({ typ: 'dpop+jwt', alg: 'ES256', jwk: { kty, crv, x, y } });
  const payload = encodeJSON({
    jti: crypto.randomUUID(),
    htm: method,
    htu: url.href,
    iat: Math.floor(Date.now() / 1000),
    ...(accessToken ? {
      ath: Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(accessToken)))
        .toString('base64url'),
    } : {}),
  });
  const data = `${header}.${payload}`;
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key.privateKey,
    new TextEncoder().encode(data),
  );
  return `${data}.${Buffer.from(signature).toString('base64url')}`;
}
