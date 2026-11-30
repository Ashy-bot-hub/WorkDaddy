'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-windows-watchdog-'));
  const children = [];
  const blockers = [];
  t.after(async () => {
    await Promise.all(children.map(async ({ child, exited }) => {
      if (child.connected) child.send('stop');
      await exited;
    }));
    await Promise.all(blockers.map(server => new Promise(resolve => server.close(resolve))));
    fs.rmSync(root, { recursive: true, force: true });
  });

  for (let i = 0; i < 2; i++) {
    const server = net.createServer();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    blockers.push(server);
  }

  fs.copyFileSync(path.join(__dirname, '../scripts/watchdog.js'), path.join(root, 'watchdog.js'));
  fs.writeFileSync(path.join(root, 'profiles.js'), `exports.getProfile = id => ({ id });`);
  fs.writeFileSync(path.join(root, 'daemon.js'), `
    const fs = require('node:fs');
    const path = require('node:path');
    const watchdogPid = process.ppid;
    fs.appendFileSync(path.join(process.env.WBSWITCH_DATA_DIR, 'daemon-starts'), process.pid + '\\n');
    setInterval(() => {
      try { process.kill(watchdogPid, 0); }
      catch (error) { if (error.code === 'ESRCH') process.exit(0); }
    }, 50);
  `);

  const nonce = randomUUID();
  fs.writeFileSync(path.join(root, 'preload.js'), `
    const assert = require('node:assert/strict');
    const net = require('node:net');
    const nativePlatform = process.platform;
    const profile = process.env.WBSWITCH_PROFILE;
    const listen = net.Server.prototype.listen;
    net.Server.prototype.listen = function (options, ...args) {
      assert.equal(options.exclusive, true);
      if (options.path) {
        assert.equal(options.path, ${JSON.stringify('\\\\.\\pipe\\WorkDaddy-watchdog-')} + profile);
        // Exercise real named pipes on Windows and the same contention over
        // Unix-domain sockets on development hosts. Keep fixtures isolated.
        const isolated = nativePlatform === 'win32'
          ? ${JSON.stringify('\\\\.\\pipe\\wd-test-' + nonce + '-')} + profile
          : profile + '.sock';
        return listen.call(this, { ...options, path: isolated }, ...args);
      }
      const blocked = ${JSON.stringify(Object.fromEntries(blockers.map((server, i) => [47932 + i, server.address().port])))};
      return listen.call(this, { ...options, port: blocked[options.port] }, ...args);
    };
    process.on('message', message => { if (message === 'stop') process.emit('SIGTERM'); });
    process.channel.unref();
  `);

  const profileDir = profile => path.join(root, profile);
  const start = (profile) => {
    fs.mkdirSync(profileDir(profile), { recursive: true });
    const child = spawn(process.execPath, ['-r', path.join(root, 'preload.js'), path.join(root, 'watchdog.js')], {
      cwd: root,
      env: { ...process.env, WBSWITCH_PROFILE: profile, WBSWITCH_DATA_DIR: profileDir(profile) },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const entry = { child, output: '', exit: null };
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { entry.output += chunk; });
    entry.exited = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => { entry.exit = { code, signal }; resolve(entry.exit); });
    });
    children.push(entry);
    return entry;
  };
  const directoryFile = (profile, name) => path.join(profileDir(profile), name);
  const starts = (profile) => {
    const file = directoryFile(profile, 'daemon-starts');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(Number) : [];
  };
  return { start, starts, directoryFile };
}

async function waitUntil(check, processes) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    if (processes.every(entry => entry.exit)) break;
    await delay(20);
  }
  assert.fail(`watchdog fixture did not start: ${processes.map(entry => entry.output).join('\n')}`);
}

test('occupied legacy ports allow both profiles to start while each profile holds one IPC lock', async t => {
  const f = await fixture(t);
  const domestic = [f.start('workbuddy-cn'), f.start('workbuddy-cn')];
  const international = f.start('workbuddy-ai');
  await waitUntil(() => f.starts('workbuddy-cn').length && domestic.some(entry => entry.exit), domestic);
  await waitUntil(() => f.starts('workbuddy-ai').length, [international]);
  assert.equal(f.starts('workbuddy-cn').length, 1);
  assert.equal(f.starts('workbuddy-ai').length, 1);
  assert.equal(domestic.find(entry => entry.exit).exit.code, 0);

  const incumbent = domestic.find(entry => !entry.exit);
  const pidFile = f.directoryFile('workbuddy-cn', 'watchdog.pid');
  assert.equal(Number(fs.readFileSync(pidFile, 'utf8')), incumbent.child.pid);
  fs.unlinkSync(pidFile);
  const duplicate = f.start('workbuddy-cn');
  assert.equal((await duplicate.exited).code, 0);
  assert.equal(fs.existsSync(pidFile), false, 'a failed lock cannot overwrite the PID file');
  assert.equal(f.starts('workbuddy-cn').length, 1);

  incumbent.child.send('stop');
  assert.equal((await incumbent.exited).code, 0);
  const restarted = f.start('workbuddy-cn');
  await waitUntil(() => f.starts('workbuddy-cn').length === 2, [restarted]);
  assert.equal(Number(fs.readFileSync(pidFile, 'utf8')), restarted.child.pid);
  assert.equal(f.starts('workbuddy-ai').length, 1);
});

test('a live legacy PID remains a startup veto during handoff, and a stale PID does not block recovery', async t => {
  const f = await fixture(t);
  const pidFile = f.directoryFile('workbuddy-cn', 'watchdog.pid');
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.writeFileSync(pidFile, String(process.pid));
  const blocked = f.start('workbuddy-cn');
  assert.equal((await blocked.exited).code, 2);
  assert.match(blocked.output, /watchdog\.pid 指向仍存活或无法核实的进程/);
  assert.equal(fs.readFileSync(pidFile, 'utf8'), String(process.pid));
  assert.deepEqual(f.starts('workbuddy-cn'), []);

  fs.writeFileSync(pidFile, String(blocked.child.pid));
  const recovered = f.start('workbuddy-cn');
  await waitUntil(() => f.starts('workbuddy-cn').length, [recovered]);
  assert.equal(Number(fs.readFileSync(pidFile, 'utf8')), recovered.child.pid);
});

test('Windows releases the named pipe after the watchdog is forcibly terminated', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t);
  const incumbent = f.start('workbuddy-cn');
  await waitUntil(() => f.starts('workbuddy-cn').length, [incumbent]);
  incumbent.child.kill('SIGKILL');
  await incumbent.exited;

  const pidFile = f.directoryFile('workbuddy-cn', 'watchdog.pid');
  assert.equal(Number(fs.readFileSync(pidFile, 'utf8')), incumbent.child.pid, 'forced termination leaves a stale PID');
  const restarted = f.start('workbuddy-cn');
  await waitUntil(() => f.starts('workbuddy-cn').length === 2, [restarted]);
  assert.equal(Number(fs.readFileSync(pidFile, 'utf8')), restarted.child.pid);
});
