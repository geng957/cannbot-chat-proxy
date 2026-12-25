import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createShim } from '../router.mjs';
import { parseCatalog, GATEWAY_BASE_URL, AUTH_URL, CATALOG_URL } from '../provider.mjs';

const script = fileURLToPath(new URL('../start.mjs', import.meta.url));
const home = fileURLToPath(new URL('../nonexistent-test-home/', import.meta.url));
const sentinel = 'not-a-real-credential';
function launch(args, extra = {}) {
  const env = { HOME: home, USERPROFILE: home, ...extra };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 6000, env });
}

test('help works without credentials', () => {
  const r = launch(['--help']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /interface MAC/);
});
for (const [args, env, phase] of [
  [[], {}, 'credentials'], [['--opencode'], { CANNBOT_VK: sentinel }, 'credentials'],
  [['--service'], {}, 'credentials'], [[], { CANNBOT_VK: sentinel }, 'credentials'],
  [['--catalog', '--verify', 'a'], {}, 'arguments'], [['--opencode', '--service'], {}, 'arguments'],
  [['--bad-option'], {}, 'arguments'], [[], { CANNBOT_PORT: '0' }, 'arguments'],
  [[], { CANNBOT_MODELS: 'one,' }, 'arguments'], [[], { NODE_TLS_REJECT_UNAUTHORIZED: '0' }, 'TLS']
]) {
  test(`reject ${JSON.stringify(args)} ${Object.keys(env)} before connecting`, () => {
    const r = launch(args, env);
    assert.equal(r.status, 1);
    assert.ok(r.stderr.includes('Failed: ' + phase));
    assert.ok(!(r.stdout + r.stderr).includes(sentinel));
    assert.equal(r.stdout, '');
  });
}

test('gateway origin pinned and inactive or duplicate models filtered', () => {
  for (const url of [GATEWAY_BASE_URL, AUTH_URL, CATALOG_URL]) {
    assert.equal(new URL(url).origin, 'https://cannbot.hicann.cn');
  }
  assert.deepEqual(parseCatalog([{model:'a',status:0},{model:'b'},{model:'b'}]).map(m => m.id), ['b']);
});

test('real loopback listener: auth, origins, route, body limit, shutdown', async () => {
  const key = randomBytes(32).toString('hex');
  let touched = false;
  async function forbidden() { touched = true; throw Error(); }
  const server = createShim({ models: ['test-only'], localSecret: key, maxBodyBytes: 64,
    readCredentials: forbidden, refreshCredentials: forbidden });
  const { host, port } = await server.listen();
  assert.equal(host, '127.0.0.1');
  const base = `http://${host}:${port}`;
  const headers = { authorization: `Bearer ${key}` };
  const post = (body, h = headers) => fetch(base+'/v1/chat/completions',{method:'POST',body,headers:h});
  try {
    assert.deepEqual(await (await fetch(base+'/health')).json(), {status:'ok'});
    assert.equal((await fetch(base+'/v1/models')).status, 401);
    assert.equal((await fetch(base+'/v1/models',{headers:{...headers,origin:'https://example.org'}})).status, 403);
    assert.equal((await (await fetch(base+'/v1/models',{headers})).json()).data[0].id, 'test-only');
    assert.equal((await post('{}',{})).status, 401);
    assert.equal((await post('{}',{authorization:'Bearer wrong'})).status, 401);
    assert.equal((await post('{')).status, 400);
    assert.equal((await post('{"model":"not-allowed","messages":[]}')).status, 400);
    assert.equal((await post('x'.repeat(65))).status, 413);
    assert.equal((await fetch(base+'/v1/responses',{method:'POST',headers})).status, 404);
    assert.equal(touched, false);
  } finally { await server.close(); }
  assert.equal(server.address(), undefined);
});
