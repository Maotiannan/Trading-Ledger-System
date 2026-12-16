import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Agent, RequestInit as PrivateInit } from 'undici';

const origin = 'https://ledger-link:8444';
let client: { pin: string; agent: Agent } | undefined;

// Next's patched fetch need not propagate a custom dispatcher. Keep trust local
// to this one outbound origin; never change process-wide TLS or proxy defaults.
export async function contFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(input);
  const pin = process.env.MUCONT_LINK_CA_SHA256;
  const options = { ...init, redirect: 'error', cache: 'no-store' } as const;
  if (pin === undefined && url.hostname !== 'ledger-link') return fetch(input, options);
  if (url.origin !== origin || url.username || url.password || !url.pathname.startsWith('/integrations/muledger/') ||
      !pin || !/^[a-f0-9]{64}$/.test(pin)) throw new Error('Invalid private integration configuration');
  const { Agent, fetch: privateFetch } = await import('undici');
  if (!client) {
    const ca = readFileSync('/run/secrets/ledger-link-ca.pem');
    if (createHash('sha256').update(ca).digest('hex') !== pin) throw new Error('Private integration CA mismatch');
    client = { pin, agent: new Agent({ connect: { ca, rejectUnauthorized: true } }) };
  }
  if (client.pin !== pin) throw new Error('Restart required for private CA rotation');
  return privateFetch(url, { ...options as PrivateInit, dispatcher: client.agent }) as unknown as Promise<Response>;
}
