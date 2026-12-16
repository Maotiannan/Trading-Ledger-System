import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import { readFileSync } from "node:fs";
const ca = readFileSync("/ca.pem");
const staff = '/api/integrations/mucont/v1/staff/';
const credit = '/api/integrations/collaboration/v2/credit-records/';
const app = http.createServer((req, res) => {
  req.resume();
  if (req.headers.authorization === 'Bearer redirect') {
    res.writeHead(307, {location: 'https://invalid.example.test/'});
    return res.end();
  }
  res.setHeader('Set-Cookie', 'synthetic=filtered');
  res.end(JSON.stringify([req.url, req.method, req.headers.authorization,
    req.headers['x-staff-session'], req.headers['x-staff-owner-id']]));
});

function probe(path, method = 'POST', headers = {}, options = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1', port: 8443, servername: 'ledger-link', agent: false,
      ca, path, method, headers: {
        Host: 'ledger-link:8443', Authorization: 'Bearer test',
        'X-Staff-Session': 'synthetic', 'X-Staff-Owner-Id': 'owner', ...headers,
      }, ...options,
    }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          assert(!res.headers['set-cookie']);
          if (res.statusCode === 200) {
            assert.deepEqual(JSON.parse(body), [path, method, 'Bearer test', 'synthetic', 'owner']);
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
  for (const action of ['login','password','introspect','logout','customers','customerDetail',
    'orderConflicts','prepaymentPreview','directory','handoverAuthority']) {
    assert.equal(await probe(staff + action), 200, action);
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
  console.log('Private link: 12 allowed, 16 denied; redirect, untrusted CA and wrong name blocked.');
}
app.listen(3000, '127.0.0.1', () => run().finally(() => app.close()));
