// Bundle the real service transports, not the database or the browser.
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { createMuContractClient } from '../../src/lib/integrations/mu-contract-client';
import { invoiceSourceFetch } from '../../src/lib/integrations/mucont-invoice-upstream';
import { callContHandover } from '../../src/lib/staff/handover-client';
import { contFetch } from '../../src/lib/integrations/cont-transport';
import events from '../../tests/fixtures/mu-contract-order-sync/formal-generated.json';
import snapshot from '../../tests/fixtures/mu-contract-order-sync/deactivated.json';

const origin = 'https://ledger-link:8444';
const prefix = '/integrations/muledger/';
const handoverToken = 'synthetic-handover-only-'.repeat(2);
Object.assign(process.env, {
  MU_CONTRACT_SYNC_BASE_URL: origin, MU_CONTRACT_SYNC_TOKEN: 'synthetic-sync',
  MUCONT_INVOICE_BASE_URL: origin, MUCONT_INVOICE_READ_TOKEN: 'synthetic-source',
  MUCONT_HANDOVER_BASE_URL: origin, MUCONT_HANDOVER_SERVICE_TOKEN: handoverToken,
});
const hits = new Map();
const bytes = Buffer.alloc(1024 * 128, 67);
const hash = createHash('sha256').update(bytes).digest('hex');
const server = http.createServer(async (req,res) => {
  assert(req.url.startsWith(prefix));
  const path = req.url.slice(prefix.length);
  hits.set(path,(hits.get(path) ?? 0)+1);
  const token = path.startsWith('v1/') ? handoverToken :
    path.startsWith('order-') ? 'synthetic-sync' : 'synthetic-source';
  assert.equal(req.headers.authorization,'Bearer '+token);
  assert.equal(req.headers.cookie,undefined);
  let body = '';
  for await (const chunk of req) body += chunk;
  if (req.method === 'GET') assert.equal(body,'');
  else {
    assert.equal(req.headers['content-type'],'application/json');
    assert.deepEqual(JSON.parse(body),{transferId:'one'});
  }
  if (path === 'v1/handovers/execute') return res.destroy();
  if (path === 'invoices/redirect/latest-generated') {
    res.writeHead(307,{location:prefix+'invoices/unexpected/latest-generated'});
    return res.end();
  }
  if (path === 'invoices/timeout/latest-generated') return;
  if (path.endsWith('/content')) {
    res.writeHead(200,{'X-Content-SHA256':hash,'X-Mucont-File-Version':'7'});
    res.write(bytes.subarray(0,4096));
    return res.end(bytes.subarray(4096));
  }
  res.setHeader('Content-Type','application/json');
  res.end(JSON.stringify(path.startsWith('order-events') ? events :
    path.startsWith('order-snapshot') ? snapshot : {status:'APPLIED'}));
});

async function check() {
  const orders = createMuContractClient({maxAttempts:1});
  await orders.fetchEvents('1041',100);
  await orders.fetchSnapshot('ZXhhbXBsZQ.Fake_1',25);
  const source = (path,init) => invoiceSourceFetch(prefix+path,init);
  const body = {transferId:'one'};
  for (const path of ['invoices/metadata-query','invoices/transit-dates']) {
    await (await source(path,{method:'POST',body:JSON.stringify(body)})).json();
  }
  for (const path of ['invoice-snapshot?limit=20&after='+encodeURIComponent('x/y+=&'), 'invoices/b-1/latest-generated','invoices/b-1/deletion-evidence']) {
    await (await source(path)).json();
  }
  const file = await source('invoices/b-1/bill-of-lading/current/content');
  assert.equal(file.headers.get('x-mucont-file-version'),'7');
  assert.equal(createHash('sha256').update(Buffer.from(await file.arrayBuffer())).digest('hex'),file.headers.get('x-content-sha256'));
  await callContHandover('preview',body);
  await assert.rejects(callContHandover('execute',body));
  assert.equal((await callContHandover('status',body)).status,'APPLIED');
  assert.equal(hits.size,11);
  assert.equal(hits.get('order-events?after=1041&limit=100'),1);
  assert.equal(hits.get('order-snapshot?after=ZXhhbXBsZQ.Fake_1&limit=25'),1);
  assert.equal(hits.get('invoice-snapshot?limit=20&after=x%2Fy%2B%3D%26'),1);
  assert([...hits.values()].every(n=>n===1));
  await assert.rejects(source('invoices/redirect/latest-generated'));
  await assert.rejects(source('invoices/timeout/latest-generated',{signal:AbortSignal.timeout(300)}));
  assert.equal(hits.size,13);
  await assert.rejects(contFetch('https://ledger-link:8443/'+prefix));
  await assert.rejects(contFetch('https://example.invalid'+prefix));
  process.env.MUCONT_LINK_CA_SHA256='0'.repeat(64);
  await assert.rejects(contFetch(origin+prefix+'order-events?limit=1'));
  console.log('11 real client operations, exact cursors, scoped credentials, stream checksum, dropped execute response, no replay, timeout and no redirect passed.');
}
server.listen(8000,'127.0.0.1',()=>check().finally(()=>{server.close();server.closeAllConnections();}));
