#!/usr/bin/env node
/**
 * ssh-pool.mjs —— 常驻 SSH 会话池（本地验证用）
 * 思路：每条环境只建一条 ssh，远端起 sh，命令用哨兵切分，避免每次请求都握手。
 *
 * 用法：
 *   node tools/ssh-pool.mjs serve                 # 起守护进程，监听 127.0.0.1:7901
 *   node tools/ssh-pool.mjs exec --env test "ls /data/logs"
 *   node tools/ssh-pool.mjs bench                 # 冷/热延迟对比
 */
import http from 'node:http';
import { spawn } from 'node:child_process';

// 地址从环境变量读取，或用默认占位符替换成你自己的目标机
const ENVS = {
  test: {
    host: process.env.LOG_SSH_TARGET || 'user@test-host',
    port: process.env.LOG_SSH_PORT || '22',
  },
  pre: {
    host: process.env.LOG_PRE_JUMP || 'user@jump-host',
    port: process.env.LOG_PRE_JUMP_PORT || '22',
    via: process.env.LOG_PRE_TARGET || 'user@pre-host',
  },
};
const SENTINEL = '__LB_END__';

const SSH = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=20'];

function openShell(envId) {
  const env = ENVS[envId];
  if (!env) throw new Error('未知环境: ' + envId);
  const inner = env.via ? 'ssh -T -o BatchMode=yes ' + env.via + ' sh' : 'sh';
  const child = spawn('ssh', [...SSH, '-p', env.port, env.host, inner], { stdio: ['pipe', 'pipe', 'pipe'] });
  const st = { child, buf: '', waiters: [], alive: true, id: envId };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    st.buf += d;
    let i;
    while ((i = st.buf.indexOf(SENTINEL)) >= 0) {
      const end = st.buf.indexOf('\n', i);
      if (end < 0) break;
      const out = st.buf.slice(0, i);
      const code = Number(st.buf.slice(i + SENTINEL.length, end)) || 0;
      st.buf = st.buf.slice(end + 1);
      const w = st.waiters.shift();
      if (w) w({ code, out });
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { st.err = (st.err || '') + d; });
  child.on('close', () => { st.alive = false; st.waiters.forEach((w) => w({ code: -1, out: '连接已断开' })); st.waiters = []; });
  return st;
}

const pool = new Map();
function shell(envId) {
  let st = pool.get(envId);
  if (!st || !st.alive) { st = openShell(envId); pool.set(envId, st); }
  return st;
}

function exec(envId, cmd, timeoutMs) {
  const st = shell(envId);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ code: -1, out: '[timeout]' }), timeoutMs || 30000);
    st.waiters.push((r) => { clearTimeout(timer); resolve(r); });
    st.child.stdin.write(cmd + '; echo "' + SENTINEL + '$?"\n');
  });
}

const mode = process.argv[2];

if (mode === 'exec') {
  const envId = process.argv[process.argv.indexOf('--env') + 1] || 'test';
  const cmd = process.argv.slice(3).filter((a) => !a.startsWith('--') && a !== envId).join(' ');
  const t0 = Date.now();
  const r = await exec(envId, cmd);
  console.log('(' + (Date.now() - t0) + 'ms, exit ' + r.code + ')');
  process.stdout.write(r.out);
  process.exit(0);
} else if (mode === 'bench') {
  for (const envId of Object.keys(ENVS)) {
    const t1 = Date.now(); await exec(envId, 'echo warmup');
    const cold = Date.now() - t1;
    const t2 = Date.now(); await exec(envId, 'ls /data/logs 2>/dev/null || true');
    const warm = Date.now() - t2;
    console.log(envId.padEnd(5), '冷(首次握手) ' + cold + 'ms   热(复用) ' + warm + 'ms');
  }
  process.exit(0);
} else {
  const port = Number(process.env.POOL_PORT || 7901);
  http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname !== '/exec') { res.writeHead(404).end('use /exec?env=test&cmd=...'); return; }
    const r = await exec(u.searchParams.get('env') || 'test', u.searchParams.get('cmd') || '');
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(r));
  }).listen(port, '127.0.0.1', () => console.log('ssh-pool  http://127.0.0.1:' + port + '/exec?env=test&cmd=ls'));
}
