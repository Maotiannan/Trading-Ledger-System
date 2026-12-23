import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import { readFileSync } from "node:fs";
const ca = readFileSync("/ca.pem");
const staff = '/api/integrations/mucont/v1/staff/';
const credit = '/api/integrations/collaboration/v2/credit-records/';
const app = http.createServer((req, res) => {
  req.resume();
  if (req.method === 'GET') assert(!req.headers['transfer-encoding'] && !Number(req.headers['content-length']));
  if (req.url.endsWith('/current/content')) {
    res.setHeader('X-Mucont-File-Version','7');
    res.setHeader('X-Content-SHA256','ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    return res.end('abc');
  }
  if (req.headers.authorization === 'Bearer redirect') {
    res.writeHead(307, {location: 'https://invalid.example.test/'});
    return res.end();
  }
  res.setHeader('Set-Cookie', 'synthetic=filtered');
  res.end(JSON.stringify([req.url, req.method, req.headers.authorization,
    req.headers['x-staff-session'], req.headers['x-staff-owner-id'], req.headers['x-staff-delegation'],req.headers['x-collaboration-session']]));
});

function probe(path, method = 'POST', headers = {}, options = {}) {
  const reverse = options.port === 8444;
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1', port: 8443, servername: 'ledger-link', agent: false,
      ca, path, method, headers: {
        Host: reverse ? 'ledger-link:8444' : 'ledger-link:8443', Authorization: 'Bearer test',
        ...(reverse || headers['X-Staff-Delegation'] || headers['X-Collaboration-Session'] ? {} : {'X-Staff-Session': 'synthetic', 'X-Staff-Owner-Id': 'owner'}), ...headers,
      }, ...options,
    }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          assert(!res.headers['set-cookie']);
          if (res.statusCode === 200 && path.endsWith('/current/content')) {
            assert.equal(body,'abc');
            assert.equal(res.headers['x-mucont-file-version'],'7');
            assert.equal(res.headers['x-content-sha256'],'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
          } else if (res.statusCode === 200) {
            const proof = headers['X-Staff-Delegation'];
            const collaboration = headers['X-Collaboration-Session'];
            assert.deepEqual(JSON.parse(body), [path, method, 'Bearer test', ...(reverse || proof || collaboration ? [null,null] : ['synthetic','owner']), proof ?? null,collaboration ?? null]);
          }
          resolve(res.statusCode);
        } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('timeout')));
    req.end();
  });
}

async function run() {
  const collaboration = {'X-Collaboration-Session':'synthetic'};
  assert.equal(await probe(staff+'collaborationIntrospect','POST',collaboration),200);
  assert.equal(await probe(staff+'collaborationIntrospect','GET',collaboration),403);
  assert.equal(await probe(staff+'introspect','POST',collaboration),403);
  assert.equal(await probe('/api/integrations/collaboration/v1/staff/login'),403);
  for (const action of ['login','password','introspect','logout','customers','customerDetail',
    'orderConflicts','prepaymentPreview','directory','handoverAuthority','delegationCreate','delegationRevoke']) {
    assert.equal(await probe(staff + action), 200, action);
  }
  const delegated = {'X-Staff-Delegation':'synthetic-reference'};
  for (const action of ['introspect', 'customerDetail', 'customers']) {
    assert.equal(await probe(staff+action, 'POST', delegated), 200);
  }
  for (const path of [staff+'login', staff+'delegationCreate', staff+'delegationRevoke', staff+'prepaymentPreview', credit+'x-1/writeback']) {
    assert.equal(await probe(path, 'POST', delegated), 403);
  }
  assert.equal(await probe(credit + 'x-1', 'GET'), 200);
  assert.equal(await probe(credit + 'x-1/writeback'), 200);
  for (const path of ['/', '/api/settings', staff+'exchange', staff+'login?x=1', staff+'../staff/login',
    staff+'%6cogin', staff+'login/', credit+'x-1', credit+'x/y/writeback']) {
    assert.equal(await probe(path), 403, path);
  }
  for (const path of [staff+'login', credit.slice(0,-1), credit+'x/writeback']) {
    assert.equal(await probe(path, 'GET'), 403, path);
  }
  for (const headers of [{Cookie:'test'}, {Origin:'https://example.test'}, {'Sec-Fetch-Site':'cross-site'}, {Authorization:''}]) {
    assert.equal(await probe(staff+'login', 'POST', headers), 403);
  }
  assert.equal(await probe(staff+'login', 'POST', {Authorization:'Bearer redirect'}), 502);
  await assert.rejects(probe(staff+'login','POST',{}, {ca:[]}), /verify|issuer|signed/i);
  await assert.rejects(probe(staff+'login','POST',{}, {servername:'wrong.example.test'}), /hostname|certificate|alert|tls/i);
  const base = '/api/integrations/mucont/';
  for (const v of [1,2,3]) {
    const group = base+'v'+v+'/';
    assert.equal(await probe(group+'invoice-generations'),200);
    if (v === 1) continue;
    for (const path of ['prepayments/preview','prepayment-plans','prepayment-plans/p_1/release']) {
      assert.equal(await probe(group+path),200);
    }
    for (const path of ['prepayment-plans/p_1','prepayment-plans?requestId=req%3A1']) {
      assert.equal(await probe(group+path,'GET'),200,path);
    }
  }
  for (const action of ['preview','commit','receipt']) {
    const path = base+'v1/invoice-cancellations/'+action;
    assert.equal(await probe(path),200);
    assert.equal(await probe(path,'GET'),403);
    assert.equal(await probe(path+'?override=1'),403);
  }
  for (const path of ['v1/invoice-cancellations/delete','v1/customers/marks','v1/invoice-history','v2/order-conflicts','v4/invoice-generations',
    'v2/prepayment-plans/../release','v3/prepayment-plans?requestId=req','v2/prepayment-plans/a%2Fb/release']) {
    assert.equal(await probe(base+path),403,path);
  }
  for (const query of ['', '?requestId=', '?bad=1','?requestId=a&requestId=b','/plan/extra']) {
    assert.equal(await probe(base+'v3/prepayment-plans'+query,'GET'),403);
  }
  console.log('Forward: staff, credit, 3 cancellation and 13 delivery operations passed; legacy and malformed requests denied.');
  const rev = {port:8444,localAddress:'127.0.0.2'};
  const prefix = '/integrations/muledger/';
  const route = (path,method='GET',opts=rev,headers={}) => probe(prefix+path,method,headers,opts);
  if (!process.env.REVERSE) {
    await assert.rejects(route('order-events?limit=1'),{code:'ECONNREFUSED'});
    return;
  }
  for (const path of ['order-events?limit=1','order-snapshot?after=abc.def&limit=10',
    'invoices/id_1/deletion-evidence','invoice-snapshot?limit=10&after=x%2Fy','invoices/id_1/latest-generated','invoices/id_2/bill-of-lading/current/content']) {
    assert.equal(await route(path),200,path);
    assert.equal(await route(path,'POST'),403);
  }
  for (const path of ['invoices/metadata-query','invoices/transit-dates','v1/handovers/preview',
    'v1/handovers/execute','v1/handovers/status']) {
    assert.equal(await route(path,'POST'),200,path);
    assert.equal(await route(path),403);
  }
  const read = 'order-events?limit=5';
  for (const path of ['order-events','order-events?limit=1&limit=2','order-events?limit=0','order-events?after=x&limit=1','order-events?limit=501',
    'invoice-snapshot?limit=101','order-snapshot?after=bad&limit=1',
    'invoice-snapshot?after=a&limit=1','invoices/../latest-generated','invoices/x%2Fy/latest-generated']) {
    assert.equal(await route(path),403,path);
  }
  assert.equal(await route(read,'GET',{...rev,localAddress:'127.0.0.1'},{'X-Forwarded-For':'127.0.0.2'}),403);
  assert.equal(await probe(staff+'login','POST',{}, {localAddress:'127.0.0.2'}),403);
  assert.equal(await route(read,'GET',rev,{'X-Staff-Session':'bad'}),403);
  assert.equal(await route(read,'GET',rev,delegated),403);
  assert.equal(await route('v1/handovers/execute','POST',rev,delegated),403);
  assert.equal(await route('v1/handovers/execute','POST',rev,{Authorization:'Bearer redirect'}),502);
  console.log('Reverse: all 11 operations, stream headers, direction and query isolation passed.');
}
const cont = http.createServer(app.listeners('request')[0]);
cont.listen(8000,'127.0.0.1',()=>app.listen(3000,'127.0.0.1',()=>run().finally(()=>{
  app.close();
  cont.close();
})));
