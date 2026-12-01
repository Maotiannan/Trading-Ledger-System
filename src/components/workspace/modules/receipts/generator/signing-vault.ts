// Ciphertext is account scoped. The server only issues this non-authenticating key for
// the signed-in account; logout removes it, including across browser tabs.
import { apiCall } from '@/components/workspace/api/client';

export function vaultIdentity() {
  const value = document.cookie.match(/(?:^|; *)ledger_signing=([^;]+)/)?.[1];
  const match = value?.match(/^([\w-]+)\.([a-f0-9]{64})$/);
  return match ? { owner: match[1], secret: match[2] } : null;
}
export async function openVault() {
  let identity = vaultIdentity();
  if (!identity && navigator.onLine) {
    await apiCall('receipt-generator?action=offline-access');
    identity = vaultIdentity();
  }
  if (!identity) throw new Error('Please sign in online before opening this receipt.');
  const { owner, secret } = identity;
  const key = await crypto.subtle.importKey('raw', Uint8Array.from(secret.match(/../g)!, p => parseInt(p,16)), 'AES-GCM', false, ['encrypt','decrypt']);
  const prefix = 'ledger-signing:v1:' + owner + ':';
  const assertOwner = () => { if (vaultIdentity()?.secret !== secret) throw new Error('Account changed. Sign in again.'); };
  const ivParams = (iv: Uint8Array<ArrayBuffer>, name: string) => ({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(prefix + name) });
  return { owner, assertOwner,
    keys(starts: string) { assertOwner(); return Object.keys(localStorage).filter(k => k.startsWith(prefix + starts)).map(k => k.slice(prefix.length)); },
    async get<T>(name: string): Promise<T | null> {
      assertOwner(); const item = localStorage.getItem(prefix + name);
      if (!item) return null;
      const [iv, ciphertext] = item.split('.');
      const bytes = (b64: string) => Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      const plain = await crypto.subtle.decrypt(ivParams(bytes(iv), name), key, bytes(ciphertext));
      assertOwner(); return JSON.parse(new TextDecoder().decode(plain));
    },
    async put(name: string, value: unknown) {
      assertOwner(); const iv = crypto.getRandomValues(new Uint8Array(12));
      const bytes = new Uint8Array(await crypto.subtle.encrypt(ivParams(iv,name), key, new TextEncoder().encode(JSON.stringify(value))));
      let bin = ''; for(let i=0;i<bytes.length;i+=8192) bin += String.fromCharCode(...bytes.subarray(i,i+8192));
      assertOwner(); localStorage.setItem(prefix + name, btoa(String.fromCharCode(...iv)) + '.' + btoa(bin));
    },
    remove(name: string) { assertOwner(); localStorage.removeItem(prefix + name); },
  };
}
export type SigningVault = Awaited<ReturnType<typeof openVault>>;
