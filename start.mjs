import { randomBytes } from 'node:crypto';
import { readFile, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { authenticate, fetchCatalog } from './provider.mjs';
import { createShim } from './router.mjs';

const usage = `node --use-system-ca start.mjs [--opencode | --service] [--catalog | --verify MODEL]
Default: prompt for your own VK (or use process variable CANNBOT_VK).
--opencode: explicitly use your OpenCode cannbot.key instead.
--service: use private files in ~/.config/cannbot-chat-proxy/ (Linux).
Authentication sends your VK and an interface MAC to cannbot.hicann.cn.
Use CANNBOT_PORT to override 8787, CANNBOT_MODELS for a comma-separated allowlist.`;

async function prompt() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return '';
  const silent = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const rl = createInterface({ input: process.stdin, output: silent, terminal: true, historySize: 0 });
  rl.once('SIGINT', () => { rl.close(); process.exit(130); });
  process.stdout.write('Send your VK and device MAC to cannbot.hicann.cn. Enter VK (hidden) or Enter to cancel: ');
  try { return (await rl.question('')).trim(); }
  finally { rl.close(); process.stdout.write('\n'); }
}

async function privateFile(name) {
  if (process.platform !== 'linux') throw Error('Linux required');
  const f = await open(join(homedir(), '.config', 'cannbot-chat-proxy', name), 'r');
  try {
    const s = await f.stat();
    if (!s.isFile() || s.uid !== process.getuid() || (s.mode & 0o077)) throw Error('permissions');
    return (await f.readFile('utf8')).trim();
  } finally { await f.close(); }
}

async function credentials(options) {
  const { CANNBOT_VK, CANNBOT_LOCAL_KEY } = process.env;
  delete process.env.CANNBOT_VK;
  delete process.env.CANNBOT_LOCAL_KEY;
  if (options.service) {
    return { vk: await privateFile('vk'), key: await privateFile('local-key') };
  }
  let vk;
  if (options.opencode) {
    const raw = await readFile(join(homedir(), '.local', 'share', 'opencode', 'auth.json'), 'utf8');
    vk = JSON.parse(raw.replace(/^\uFEFF/, '')).cannbot?.key?.trim();
  } else {
    vk = CANNBOT_VK?.trim() || await prompt();
  }
  return { vk, key: CANNBOT_LOCAL_KEY };
}

let stage = 'arguments';
async function main() {
  const { values: opts } = parseArgs({ options: {
    help: { type: 'boolean' }, opencode: { type: 'boolean' }, service: { type: 'boolean' },
    catalog: { type: 'boolean' }, verify: { type: 'string' }
  }});
  if (opts.help) return console.log(usage);
  if ((opts.service && opts.opencode) || (opts.catalog && opts.verify !== undefined) || opts.verify === '') throw Error();
  const port = Number(process.env.CANNBOT_PORT ?? 8787);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error();
  const allowed = process.env.CANNBOT_MODELS?.split(',').map(s => s.trim());
  if (allowed?.some(s => !s)) throw Error();
  stage = 'TLS / diagnostics';
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' || process.env.NODE_DEBUG || process.env.NODE_USE_ENV_PROXY === '1') throw Error();
  stage = 'credentials';
  const { vk, key: fixed } = await credentials(opts);
  if (typeof vk !== 'string' || !/^vk-[\x21-\x7e]+$/.test(vk)) throw Error();
  const key = fixed ?? randomBytes(32).toString('hex');
  if (!/^[a-zA-Z0-9_.-]{24,128}$/.test(key) || key === vk || key.startsWith('vk-')) throw Error();
  if (!fixed && !opts.verify && !opts.catalog && !process.stdout.isTTY) throw Error();

  let current, pending;
  function refresh() {
    return pending ??= authenticate(vk).then(token => { current = token; })
      .finally(() => { pending = undefined; });
  }
  async function readCredentials() {
    if (!current || current.expires < Date.now() + 60000) await refresh();
    return { accessToken: current.access, virtualKey: vk };
  }
  stage = 'authentication';
  await refresh();
  stage = 'model catalog / allowlist';
  const models = (await fetchCatalog(current.access)).map(m => m.id)
    .filter(id => !allowed || allowed.includes(id));
  if (!models.length || models.some(id => [vk, current.access, key].some(v => id.includes(v)))) throw Error();
  if (opts.catalog) return console.log(JSON.stringify(models, null, 2));
  if (opts.verify && !models.includes(opts.verify)) throw Error();
  stage = 'loopback listener';
  const proxy = createShim({ models, port: opts.verify ? 0 : port, localSecret: key,
    readCredentials, refreshCredentials: refresh });
  const address = await proxy.listen();
  const base = `http://${address.host}:${address.port}/v1`;
  async function stop() {
    const timer = setTimeout(() => process.exit(1), 5000);
    timer.unref();
    await proxy.close();
    clearTimeout(timer);
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (opts.verify) {
    stage = 'inference';
    try {
      const response = await fetch(base + '/chat/completions', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(90000),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: opts.verify, stream: false, max_tokens: 512,
          messages: [{ role: 'user', content: 'Return just OK, in uppercase.' }] })
      });
      if (!response.ok) throw Error(`HTTP ${response.status}`);
      const text = (await response.json()).choices?.[0]?.message?.content;
      if (typeof text !== 'string' || !text.trim()) throw Error();
      console.log('HTTP 200; nonempty reply; exact OK:', text.trim() === 'OK');
    } finally { await stop(); }
    return;
  }
  console.log(`Ready: ${base} | models: ${models.length} | Ctrl+C to stop`);
  if (!fixed) console.log('Local client key (keep private):', key);
}

main().catch(error => {
  const status = String(error.message).match(/^HTTP \d{3}$|(?<=failed: )HTTP \d{3}$/)?.[0];
  const detail = error.code === 'EADDRINUSE' ? 'address in use' : status;
  console.error(`Failed: ${stage}${detail ? ' — ' + detail : ''}. See --help and README.`);
  process.exitCode = 1;
});
