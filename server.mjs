/**
 * log-dashboard-system - 多环境日志采集 + Web 展示
 *   测试：ssh dev@test-host -p 22 -> <LOG_ROOT>/<服务>/*.log
 *   预生产：本地 -> 跳板机(LOG_PRE_JUMP) -> 目标机(LOG_PRE_TARGET) -> <LOG_PRE_ROOT>（目录 + 平铺 *.log 混合）
 *
 * 子进程不使用管道（受限环境下 pipe 会 EPERM），统一把 ssh 输出重定向到临时文件再增量读取。
 */
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const CFG = {
  port: Number(process.env.PORT || 7801),
  host: process.env.BIND || '127.0.0.1',
  token: process.env.AUTH_TOKEN || '',
  tmpDir: path.join(__dirname, '.tmp'),
};

/**
 * 环境定义
 *   sshHost/sshPort  本地先连的机器（预生产就是跳板机）
 *   via              再跳一层（为空表示直连）
 *   root             日志根目录
 *   layout           nested = root/<服务>/*.log ; auto = 目录 + 平铺 *.log 都算服务
 *   exclude          平铺文件的排除正则
 */
/* 本机配置：优先环境变量，其次同目录 config.local.json（放密码，别提交） */
const CONFIG_URL = new URL('./config.local.json', import.meta.url);
const CONFIG_BAK = new URL(CONFIG_URL.href + '.bak');

function parseJsonFile(u) {
  try { return JSON.parse(fs.readFileSync(u, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return null; }
}

function readLocalCfg() {
  const main = parseJsonFile(CONFIG_URL);
  if (main) {
    // 正常读到就顺手刷新备份（内容不同才写，避免无谓 IO）
    try {
      const cur = fs.readFileSync(CONFIG_URL, 'utf8');
      let bak = null;
      try { bak = fs.readFileSync(CONFIG_BAK, 'utf8'); } catch (e) {}
      if (bak !== cur) fs.writeFileSync(CONFIG_BAK, cur, 'utf8');
    } catch (e) {}
    return main;
  }
  // 主文件缺失/损坏：尝试用备份恢复
  const bakObj = parseJsonFile(CONFIG_BAK);
  if (bakObj) {
    try { fs.writeFileSync(CONFIG_URL, JSON.stringify(bakObj, null, 2) + '\n', 'utf8'); } catch (e) {}
    console.log('[config] config.local.json 缺失或损坏，已从 config.local.json.bak 自动恢复');
    return bakObj;
  }
  return {};
}
let LOCAL_CFG = readLocalCfg();
let configMtime = (function () { try { return fs.statSync(CONFIG_URL).mtimeMs; } catch (e) { return 0; } })();

/** 配置文件被手动改动/删除时自动重载，省得用户重启进程 */
function maybeReloadConfig() {
  const m = (function () { try { return fs.statSync(CONFIG_URL).mtimeMs; } catch (e) { return 0; } })();
  if (m !== configMtime) {
    configMtime = m;
    reloadEnvs();
    return true;
  }
  return false;
}
function writeLocalCfg(obj) {
  const txt = JSON.stringify(obj, null, 2) + '\n';   // 无 BOM
  fs.writeFileSync(CONFIG_URL, txt, 'utf8');
  try { fs.writeFileSync(CONFIG_BAK, txt, 'utf8'); } catch (e) {}
}
const cfgv = (name, fallback) => {
  if (process.env[name] !== undefined && process.env[name] !== '') return process.env[name];
  if (LOCAL_CFG[name] !== undefined && LOCAL_CFG[name] !== '') return String(LOCAL_CFG[name]);
  return fallback;
};

/** 把配置里的环境数组规范化成 { id: env }，transport 决定数据来源 */
function normalizeEnvs(arr) {
  const out = {};
  arr.forEach((raw, i) => {
    const e = raw || {};
    const id = String(e.id || ('env' + (i + 1)));
    const transport = String(e.transport || (e.type === 'es' ? 'kibana' : 'ssh')).toLowerCase();
    const isEs = transport === 'kibana' || transport === 'es';
    out[id] = {
      label: String(e.label || id),
      type: isEs ? 'es' : 'ssh',
      transport,
      sshHost: e.sshHost || '',
      sshPort: String(e.sshPort || '22'),
      via: e.via || '',
      hop2: !!e.via,
      root: e.root || '',
      layout: e.layout || 'nested',
      exclude: e.exclude || '',
      kibana: e.kibana || '',
      host: e.host || '',
      port: String(e.port || '9200'),
      index: e.index || 'log*',
      user: e.user || '',
      pass: e.pass || '',
      insecure: String(e.insecure || '') === '1' || e.insecure === true,
    };
  });
  return out;
}

function buildEnvs() {
  const arr = LOCAL_CFG.ENVS;
  if (Array.isArray(arr) && arr.length) return normalizeEnvs(arr);
  if (process.env.LOG_ENVS) {
    try { return JSON.parse(process.env.LOG_ENVS); } catch (e) { console.error('[envs] LOG_ENVS 解析失败: ' + e.message); }
  }
  return {
    env1: {
      label: '环境 1',
      sshHost: cfgv('LOG_SSH_TARGET', ''),
      sshPort: cfgv('LOG_SSH_PORT', '22'),
      root: cfgv('LOG_ROOT', ''),
      layout: 'nested',
    },
    env2: {
      label: '环境 2',
      sshHost: cfgv('LOG_PRE_JUMP', ''),
      sshPort: cfgv('LOG_PRE_JUMP_PORT', '22'),
      via: cfgv('LOG_PRE_TARGET', ''),
      root: cfgv('LOG_PRE_ROOT', ''),
      layout: 'auto',
      hop2: true,
      exclude: cfgv('LOG_EXCLUDE', ''),
    },
    env3: {
      label: '环境 3',
      type: 'es',
      transport: 'kibana',
      kibana: cfgv('LOG_ES_KIBANA', ''),
      index: cfgv('LOG_ES_INDEX', 'log*'),
      user: cfgv('LOG_ES_USER', ''),
      pass: cfgv('LOG_ES_PASS', ''),
      insecure: cfgv('LOG_ES_INSECURE', '') === '1',
      root: cfgv('LOG_ES_ROOT', ''),
      layout: 'nested',
    },
  };
}

/** 判断某个环境是否配置完整，并返回缺失项 */
function envMissing(e) {
  let need;
  if (e.type === 'es') {
    need = String(e.transport || 'kibana') === 'es' ? ['host', 'user', 'pass', 'root'] : ['kibana', 'user', 'pass', 'root'];
  } else {
    need = ['sshHost', 'root'];
  }
  const miss = need.filter((k) => !e[k]);
  if (e.type !== 'es' && e.hop2 && !e.via) miss.push('via（跳板机到目标机）');
  return miss;
}
function envReady(e) { return envMissing(e).length === 0; }

let ENVS = buildEnvs();
let ENV_IDS = Object.keys(ENVS);
let SSH_OPTS = buildSshOpts();

function reloadEnvs() {
  LOCAL_CFG = readLocalCfg();
  ENVS = buildEnvs();
  ENV_IDS = Object.keys(ENVS);
  SSH_OPTS = buildSshOpts();
  CORE_FILES = readCoreFiles();
  cache.clear();
  searchCache.clear();
  console.log('[setup] 配置已重载，环境: ' + ENV_IDS.map((id) => id + '(' + (ENVS[id].configured !== false ? (envMissing(ENVS[id]).length ? '未配置' : '就绪') : '') + ')').join(', '));
}

function firstReadyEnv() {
  return ENV_IDS.find((id) => envMissing(ENVS[id]).length === 0) || ENV_IDS[0];
}
function getEnv(id) {
  const e = ENVS[id];
  if (!e) throw new Error('未知环境: ' + id);
  const miss = envMissing(e);
  if (miss.length) {
    throw new Error('环境「' + (e.label || id) + '」未配置：缺少 ' + miss.join(' / ') +
      '（在 config.local.json 或环境变量里填写）');
  }
  return e;
}

/* ssh 在 SYSTEM 身份下不会读用户目录的 .ssh（它按令牌里的 profile 找），
   所以把私钥和 known_hosts 显式指过去——配置里给了 HOME_DIR 才生效。 */
/* ssh 在 SYSTEM 身份下不会读用户目录的 .ssh（它按令牌里的 profile 找），
   所以把私钥和 known_hosts 显式指过去——配置里给了 HOME_DIR 才生效。
   这些参数会随配置重载而重建。 */
function buildSshOpts() {
  const homeDir = cfgv('HOME_DIR', '');
  const key = cfgv('SSH_KEY', homeDir ? homeDir + '\\.ssh\\id_rsa' : '');
  const known = cfgv('SSH_KNOWN', homeDir ? homeDir + '\\.ssh\\known_hosts' : '');
  const opts = [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=20',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'StrictHostKeyChecking=accept-new',
  ];
  if (key && fs.existsSync(key)) opts.push('-i', key, '-o', 'IdentitiesOnly=yes');
  if (known) opts.push('-o', 'UserKnownHostsFile=' + known);
  return opts;
}

const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const SAFE_SEG = /^[A-Za-z0-9._-]+$/;

function assertSeg(s) {
  if (!s || !SAFE_SEG.test(s) || s === '.' || s === '..') throw new Error('bad name');
  return s;
}

/** 服务 id: "dir:demo-center" | "file:demo-flowable.log" */
function parseSvc(id) {
  const m = /^(dir|file):([A-Za-z0-9._-]+)$/.exec(String(id || ''));
  if (!m) throw new Error('bad service id');
  return { kind: m[1], name: m[2] };
}

function pathOf(env, svcId, file) {
  const svc = parseSvc(svcId);
  if (svc.kind === 'file') return env.root + '/' + assertSeg(svc.name);
  return env.root + '/' + assertSeg(svc.name) + '/' + assertSeg(file);
}

/* ---------------- temp-dir helpers ---------------- */

fs.mkdirSync(CFG.tmpDir, { recursive: true });
for (const f of fs.readdirSync(CFG.tmpDir)) {
  try { fs.unlinkSync(path.join(CFG.tmpDir, f)); } catch (e) {}
}
let seq = 0;

/** 启动 ssh（必要时两层跳），stdout/stderr 落盘，不占用管道。 */
function spawnSsh(env, cmd) {
  const inner = env.via
    ? 'ssh -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new ' + env.via + ' ' + q(cmd)
    : cmd;
  const id = process.pid + '-' + (++seq);
  const outP = path.join(CFG.tmpDir, id + '.out');
  const errP = path.join(CFG.tmpDir, id + '.err');
  const outFd = fs.openSync(outP, 'w');
  const errFd = fs.openSync(errP, 'w');
  let child;
  try {
    child = spawn('ssh', [...SSH_OPTS, '-p', env.sshPort, env.sshHost, inner], {
      windowsHide: true,
      stdio: ['ignore', outFd, errFd],
    });
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }
  const drop = () => {
    try { fs.unlinkSync(outP); } catch (e) {}
    try { fs.unlinkSync(errP); } catch (e) {}
  };
  return { child, outP, errP, drop };
}

function readFrom(p, offset, maxBytes) {
  let size;
  try { size = fs.statSync(p).size; } catch (e) { return { data: '', offset }; }
  if (size <= offset) return { data: '', offset };
  let start = offset;
  if (size - start > maxBytes) start = size - maxBytes;
  const len = size - start;
  const buf = Buffer.allocUnsafe(len);
  let fd;
  try { fd = fs.openSync(p, 'r'); } catch (e) { return { data: '', offset }; }
  try { fs.readSync(fd, buf, 0, len, start); } finally { fs.closeSync(fd); }
  return { data: buf.toString('utf8'), offset: size };
}

async function run(env, cmd, timeout) {
  const ms = timeout || 30000;
  const envId = Object.keys(ENVS).find((k) => ENVS[k] === env);
  if (envId) {
    const pooled = await poolExec(envId, cmd, ms);
    if (pooled) return pooled;
  }
  return runSpawn(env, cmd, ms);
}

function runSpawn(env, cmd, ms) {
  return new Promise((resolve) => {
    let done = false;
    let job;
    try { job = spawnSsh(env, cmd); } catch (e) { return resolve({ code: -1, out: '', err: String(e) }); }
    const finish = (code, extraErr) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const out = readFrom(job.outP, 0, 64 * 1024 * 1024).data;
      const err = readFrom(job.errP, 0, 1024 * 1024).data + (extraErr || '');
      job.drop();
      resolve({ code, out, err });
    };
    const timer = setTimeout(() => {
      try { job.child.kill(); } catch (e) {}
      finish(-1, '\n[timeout]');
    }, ms);
    job.child.on('error', (e) => finish(-1, String(e)));
    job.child.on('close', (code) => finish(code, ''));
  });
}

/* ---------------- 常驻会话池（一次性命令用） ---------------- */
const POOL = { shells: new Map(), disabled: false };
const PSENT = '__LB_END__';

function poolShell(envId) {
  const env = ENVS[envId];
  const inner = env.via ? 'ssh -T -o BatchMode=yes ' + env.via + ' sh' : 'sh';
  const child = spawn('ssh', [...SSH_OPTS, '-p', env.sshPort, env.sshHost, inner], { stdio: ['pipe', 'pipe', 'pipe'] });
  const st = { child, buf: '', waiters: [], alive: true, err: '' };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    st.buf += d;
    let i;
    while ((i = st.buf.indexOf(PSENT)) >= 0) {
      const end = st.buf.indexOf('\n', i);
      if (end < 0) break;
      const out = st.buf.slice(0, i);
      const code = Number(st.buf.slice(i + PSENT.length, end)) || 0;
      st.buf = st.buf.slice(end + 1);
      const w = st.waiters.shift();
      if (w) w({ code, out, err: '' });
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { st.err += d; });
  child.on('close', (code) => {
    st.alive = false;
    const detail = (st.err || '').trim().split('\n').slice(-2).join(' | ');
    const w = st.waiters.shift();
    if (w) w({ code: -1, out: '', err: '连接已断开' + (detail ? '（' + detail + '）' : ' (exit ' + code + ')') });
  });
  child.on('error', () => { st.alive = false; });
  return st;
}

function poolExec(envId, cmd, timeout) {
  if (POOL.disabled) return Promise.resolve(null);
  let st = POOL.shells.get(envId);
  if (!st || !st.alive) {
    try { st = poolShell(envId); POOL.shells.set(envId, st); } catch (e) { POOL.disabled = true; return Promise.resolve(null); }
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeout || 30000);
    st.waiters.push((r) => { clearTimeout(timer); resolve(r); });
    try { st.child.stdin.write(cmd + '; echo "' + PSENT + '$?"\n'); } catch (e) { clearTimeout(timer); POOL.disabled = true; resolve(null); }
  });
}

/* ---------------- caches ---------------- */

const cache = new Map();
const searchCache = new Map();
const TTL = 300000; // 列表缓存 5 分钟：预生产每次列目录要 2 次 SSH 握手(约2.9s)，缓存后切回来是瞬时的
async function cached(key, fn, force) {
  const hit = cache.get(key);
  if (!force && hit && Date.now() - hit.at < TTL) return hit.val;
  const val = await fn();
  if (val && !val.error) cache.set(key, { at: Date.now(), val });
  return val;
}

/* ---------------- Elasticsearch provider（生产，只读） ---------------- */

const ES_TIMEOUT = Number(process.env.LOG_ES_TIMEOUT || 20000);
const ES_ENT = /^[0-9]{2}:[0-9]{2}:[0-9]{2}[.,]/;

/** 本地时间（datetime-local 无时区字符串）→ UTC ISO；ES 里 @timestamp 是 UTC */
function esIso(v, fallback, isEnd = false) {
  if (!v) return fallback;
  const d = new Date(String(v).replace(' ', 'T'));
  if (isNaN(d.getTime())) return fallback;
  if (isEnd && !/\.\d+/.test(String(v))) d.setMilliseconds(999);
  return d.toISOString();
}

function localDayOf(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/** 经 Kibana console proxy 查 ES（Kibana 7.17 只暴露这个入口；凭据不上前端） */
const ES_AGENT = new https.Agent({ keepAlive: true, maxSockets: 8 });

/** 直连 ES（transport: 'es'）：https://host:port/<index>/_search */
function directRequest(env, esPath, body) {
  const method = body ? 'POST' : 'GET';
  const proto = String(env.insecure) === '1' || env.insecure === true ? https : https; // ES 仍走 https，insecure 只跳过证书校验
  const data = body ? Buffer.from(JSON.stringify(body)) : null;
  const headers = {
    Authorization: 'Basic ' + Buffer.from(env.user + ':' + env.pass).toString('base64'),
    'Accept-Encoding': 'gzip',
  };
  if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = data.length; }
  return new Promise(function (resolve, reject) {
    const req = proto.request({
      hostname: String(env.host || '').replace(/^https?:\/\//, ''),
      port: Number(env.port) || 9200,
      path: '/' + esPath,
      method: method,
      headers: headers,
      agent: ES_AGENT,
      rejectUnauthorized: !env.insecure,
    }, function (res) {
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        let buf = Buffer.concat(chunks);
        if (String(res.headers['content-encoding'] || '').indexOf('gzip') >= 0) {
          try { buf = zlib.gunzipSync(buf); } catch (e) {}
        }
        const txt = buf.toString('utf8');
        let obj;
        try { obj = JSON.parse(txt); } catch (e) { return reject(new Error('ES 返回了非 JSON 内容：' + txt.slice(0, 120))); }
        if (res.statusCode >= 400 || (obj && obj.error)) {
          const er = (obj && obj.error) || {};
          const cause = (er.caused_by && (er.caused_by.reason || er.caused_by.type)) || er.reason || er.type || ('HTTP ' + res.statusCode);
          return reject(new Error('ES 查询失败：' + cause));
        }
        resolve(obj);
      });
    });
    req.setTimeout(ES_TIMEOUT, function () { req.destroy(new Error('ES 请求超时')); });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function esRequest(env, esPath, body) {
  if (String(env.transport || 'kibana') === 'es') return directRequest(env, esPath, body);
  const __t0 = Date.now();
  const __log = function (tag) {
    if (!process.env.DEBUG_ES) return;
    try {
      fs.appendFileSync('.tmp/es-debug.log',
        '[es] ' + (Date.now() - __t0) + 'ms ' + tag + ' ' + esPath +
        ' | userLen=' + String(env.user || '').length + ' passLen=' + String(env.pass || '').length +
        ' | host=' + env.kibana + '\r\n');
    } catch (e) {}
  };
  return new Promise(function (resolve, reject) {
    const method = body ? 'POST' : 'GET';
    const url = new URL(env.kibana + '/api/console/proxy?path=' + encodeURIComponent(esPath) + '&method=' + method);
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const headers = {
      Authorization: 'Basic ' + Buffer.from(env.user + ':' + env.pass).toString('base64'),
      'kbn-xsrf': 'true',
      'Accept-Encoding': 'gzip',
    };
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = data.length; }
    const req = https.request({
      hostname: url.hostname,
      port: url.port || 443,
      path: url.pathname + url.search,
      method: 'POST',
      headers: headers,
      agent: ES_AGENT,
      rejectUnauthorized: !env.insecure,
    }, function (res) {
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        let buf = Buffer.concat(chunks);
        if (String(res.headers['content-encoding'] || '').indexOf('gzip') >= 0) {
          try { buf = zlib.gunzipSync(buf); } catch (e) { /* 解压失败按原文处理 */ }
        }
        const txt = buf.toString('utf8');
        let obj;
        try { obj = JSON.parse(txt); } catch (e) { return reject(new Error('ES 返回了非 JSON 内容：' + txt.slice(0, 120))); }
        __log('http ' + res.statusCode);
        if (res.statusCode >= 400 || (obj && obj.error)) {
          const er = (obj && obj.error) || {};
          const cause = (er.caused_by && (er.caused_by.reason || er.caused_by.type)) || er.reason || er.type || ('HTTP ' + res.statusCode);
          return reject(new Error('ES 查询失败：' + cause));
        }
        resolve(obj);
      });
    });
    req.setTimeout(ES_TIMEOUT, function () {
      req.destroy(new Error('ES 查询超时（' + Math.round(ES_TIMEOUT / 1000) + ' 秒），缩小时间范围再试'));
    });
    req.on('error', function (e) { reject(e); });
    if (data) req.write(data);
    req.end();
  });
}

/** 生产日志搜索：返回和 SSH 路径一样的 lines 契约；堆栈续行在服务端并回父条目 */
async function esSearch(p) {
  const env = getEnv(p.env || firstReadyEnv());
  if (env.type !== 'es') throw new Error('该环境不是 ES 环境');
  const svc = parseSvc(p.service);
  const files = String(p.files || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean).map(assertSeg);
  const file = p.file ? assertSeg(p.file) : null;
  const max = Math.min(Number(p.max) || 300, 1000);

  const fromIso = esIso(p.from, 'now-15m');
  const toIso = esIso(p.to, 'now', true);
  if (p.from && p.to && fromIso > toIso) {
    return { error: '结束时间不能早于开始时间', lines: [] };
  }

  const filter = [{ range: { '@timestamp': { gte: fromIso, lte: toIso } } }];
  const list = files.length ? files : (file ? [file] : []);
  const paths = list.map(function (f) {
    return svc.kind === 'file' ? env.root + '/' + svc.name : env.root + '/' + svc.name + '/' + f;
  });
  if (paths.length) filter.push({ terms: { 'log.file.path': paths } });

  // 关键词 / 线程 / traceId：message 是 text 字段，用词组匹配（等价 grep -F 的连续子串）
  const must = [];
  if (p.q) must.push({ match_phrase: { message: String(p.q) } });
  if (p.thread) must.push({ match_phrase: { message: String(p.thread) } });
  if (p.trace) must.push({ match_phrase: { message: String(p.trace) } });
  const lv = String(p.levels || '').split(',').map(function (x) { return x.trim().toUpperCase(); })
    .filter(function (x) { return x && x !== 'OTHER'; });
  if (lv.length && lv.length < 5) {
    must.push({ bool: { should: lv.map(function (v) { return { match: { message: v } }; }), minimum_should_match: 1 } });
  }

  const body = {
    size: Math.min(max * 2, 1200),   // 续行是独立文档，取 2 倍足够；4 倍会让代理传输翻倍
    track_total_hits: false,
    timeout: '15s',
    sort: [{ '@timestamp': { order: 'desc' } }, { _doc: { order: 'desc' } }],
    query: { bool: { filter: filter, must: must } },
    _source: ['@timestamp', 'event.original', 'log.file.path'],
  };
  if (p.after) {
    try { body.search_after = JSON.parse(p.after); } catch (e) { /* 游标坏了当第一页 */ }
  }

  const r = await esRequest(env, env.index + '/_search', body);
  const hits = ((r.hits && r.hits.hits) || []).map(function (h) {
    const s = h._source || {};
    return {
      id: h._id,
      sort: h.sort,
      ts: Date.parse(s['@timestamp']),
      path: (s.log && s.log.file && s.log.file.path) || '',
      text: (s.event && s.event.original) || s.message || '',
    };
  });

  // 时间正序扫一遍，把没有时间戳的续行（\tat ...）并回父条目的 cont
  const asc = hits.slice().reverse();
  const entries = [];
  let cur = null;
  for (let i = 0; i < asc.length; i++) {
    const d = asc[i];
    if (ES_ENT.test(d.text)) { cur = { head: d, conts: [], last: d }; entries.push(cur); }
    else if (cur) { cur.conts.push(d.text); cur.last = d; }
  }
  const keep = entries.slice(-max);          // 配额按条数算，切在条目边界上
  const lines = keep.map(function (e) {
    return {
      file: e.head.path.split('/').pop() || '',
      line: 0,
      id: e.head.id,
      ts: e.head.ts,
      day: localDayOf(e.head.ts),
      text: e.head.text,
      cont: e.conts,
    };
  });
  // 游标：最旧保留条目的最后一行（含续行）之后再往前翻
  const anchor = keep.length ? keep[0].last : (hits.length ? hits[hits.length - 1] : null);
  return {
    lines: lines,
    truncated: entries.length > max || hits.length >= body.size,
    after: anchor ? JSON.stringify(anchor.sort) : '',
    dayExact: true,
  };
}

/** 生产服务列表：最近 6 小时的 log.file.path 里取「倒数第二段」当服务名 */
async function esServices(env) {
  const body = {
    size: 0,
    track_total_hits: false,
    timeout: '10s',
    query: { range: { '@timestamp': { gte: 'now-6h', lte: 'now' } } },
    aggs: { paths: { terms: { field: 'log.file.path', size: 500 } } },
  };
  const r = await esRequest(env, env.index + '/_search', body);
  const buckets = (r.aggregations && r.aggregations.paths && r.aggregations.paths.buckets) || [];
  const names = {};
  buckets.forEach(function (b) {
    const parts = String(b.key || '').split('/').filter(Boolean);
    if (parts.length >= 2) names[parts[parts.length - 2]] = 1;
  });
  const items = Object.keys(names).sort().map(function (n) { return { id: 'dir:' + n, name: n, kind: 'dir' }; });
  return { items: items, error: items.length ? null : '最近 6 小时没有生产日志' };
}

/** 生产某服务下的日志文件：最近 6 小时出现过的 path 取文件名 */
async function esFiles(env, svcId) {
  if (!env.root) throw new Error('该 ES 环境未配置日志路径前缀（root），无法定位 log.file.path');
  const svc = parseSvc(svcId);
  const prefix = svc.kind === 'file' ? env.root + '/' : env.root + '/' + svc.name + '/';
  const body = {
    size: 0,
    track_total_hits: false,
    timeout: '10s',
    query: {
      bool: {
        filter: [
          { range: { '@timestamp': { gte: 'now-6h', lte: 'now' } } },
          { prefix: { 'log.file.path': prefix } },
        ],
      },
    },
    aggs: { paths: { terms: { field: 'log.file.path', size: 50 } } },
  };
  const r = await esRequest(env, env.index + '/_search', body);
  const buckets = (r.aggregations && r.aggregations.paths && r.aggregations.paths.buckets) || [];
  const items = buckets.map(function (b) {
    const name = String(b.key).split('/').pop();
    return { name: name, size: 0, mtime: Date.now(), live: true };
  }).filter(function (f) { return f.name && /\.log$/.test(f.name); });
  items.sort(function (a, b) { return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0); });
  return { items: items, error: items.length ? null : '最近 6 小时这个服务没有日志' };
}

/** 生产日志上下文：按 @timestamp ±N 条，前后各取一次 */
async function esContext(p) {
  const env = getEnv(p.env || firstReadyEnv());
  if (env.type !== 'es') throw new Error('该环境不是 ES 环境');
  const svc = parseSvc(p.service);
  const n = Math.max(5, Math.min(Number(p.n) || 25, 200));
  const ts = Number(p.ts);
  const file = p.file ? String(p.file).split('/').pop() : '';
  const prefix = file ? env.root + '/' + svc.name + '/' + file : env.root + '/' + svc.name + '/';
  const flt = [{ prefix: { 'log.file.path': prefix } }];
  const src = ['@timestamp', 'event.original'];

  async function grab(range, order) {
    const b = {
      size: order === 'desc' ? n : n + 1,
      track_total_hits: false,
      timeout: '10s',
      sort: [{ '@timestamp': { order: order } }, { _doc: { order: order } }],
      query: { bool: { filter: flt.concat([{ range: { '@timestamp': range } }]) } },
      _source: src,
    };
    const r = await esRequest(env, env.index + '/_search', b);
    return ((r.hits && r.hits.hits) || []).map(function (h) {
      const s = h._source || {};
      return { ts: Date.parse(s['@timestamp']), text: (s.event && s.event.original) || s.message || '' };
    });
  }
  const anchor = isNaN(ts) ? Date.now() : ts;
  const before = await grab({ lt: new Date(anchor + 1).toISOString() }, 'desc');
  const after = await grab({ gte: new Date(anchor).toISOString() }, 'asc');
  const all = before.slice().reverse().concat(after);
  return { lines: all.map(function (x) { return x.text; }), from: 1 };
}

/** 首次配置向导用：把草稿环境临时登记后走连接池（和正式查询同一条路径），失败再退回 spawn 一次 */
async function listServicesForTest(env) {
  const tmpId = '__probe_' + Date.now();
  ENVS[tmpId] = env;
  const cmd = 'ls -1 ' + q(env.root) + ' 2>/dev/null | head -n 60';
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      let out = '';
      try {
        const r = await poolExec(tmpId, cmd, 20000);
        out = String((r && r.out) || '').trim();
      } catch (e) {}
      if (!out) {
        const r2 = await runSpawn(env, cmd, 20000);
        out = String((r2 && r2.out) || '').trim();
        if (!out && r2 && r2.code !== 0) {
          throw new Error('SSH 连接失败（exit ' + r2.code + '）：' + (String(r2.err || '').trim().slice(0, 200) || '无 stderr'));
        }
      }
      if (out) return out.split('\n').map((x) => x.trim()).filter(Boolean);
    }
    throw new Error('SSH 可连通，但目录不存在或为空：' + env.root);
  } finally {
    delete ENVS[tmpId];
    const st = POOL.shells.get(tmpId);
    if (st) { try { st.child.kill(); } catch (e) {} POOL.shells.delete(tmpId); }
  }
}

async function listServices(envId, force) {
  const env = getEnv(envId);
  if (env.type === 'es') return cached('services:' + envId, function () { return esServices(env); }, force);
  return cached('services:' + envId, async () => {
    const root = q(env.root);
    const cmd = env.layout === 'auto'
      ? "find " + root + " -mindepth 1 -maxdepth 1 -type d -printf 'dir|%f\\n'; " +
        "find " + root + " -mindepth 1 -maxdepth 1 -type f -name '*.log' -size +1c -printf 'file|%f|%s|%T@\\n'"
      : "find " + root + " -mindepth 1 -maxdepth 1 -type d -printf 'dir|%f\\n'";

    const r = await run(env, cmd, 40000);
    const ex = env.exclude ? new RegExp(env.exclude) : null;
    const dirs = [], files = [];
    for (const line of r.out.split('\n')) {
      if (!line) continue;
      const p = line.split('|');
      if (p[0] === 'dir' && p[1] && SAFE_SEG.test(p[1])) {
        dirs.push({ id: 'dir:' + p[1], name: p[1], kind: 'dir' });
      } else if (p[0] === 'file' && p[1] && SAFE_SEG.test(p[1])) {
        if (ex && ex.test(p[1])) continue;
        files.push({
          id: 'file:' + p[1], name: p[1], kind: 'file',
          size: Number(p[2]) || 0, mtime: Math.round((Number(p[3]) || 0) * 1000),
        });
      }
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
    const items = dirs.concat(files);
    if (!items.length) return { items: [], error: (r.err.trim() || '没找到日志') };
    return { items };
  }, force);
}

async function listFiles(envId, svcId, force, quick) {
  const env = getEnv(envId);
  const svc = parseSvc(svcId);
  if (env.type === 'es') {
    if (force) return esFiles(env, svcId);
    return cached('files:' + envId + ':' + svcId, function () { return esFiles(env, svcId); });
  }
  if (quick && svc.kind === 'dir') {
    const dir = q(env.root + '/' + svc.name);
    const r = await run(env, 'cd ' + dir + ' 2>/dev/null && stat -c "%n|%s|%Y" info.log error.log debug.log 2>/dev/null', 20000);
    const items = r.out.trim() ? r.out.trim().split('\n').map((ln) => {
      const x = ln.split('|');
      return { name: x[0].replace(/^.*\//, ''), size: Number(x[1]) || 0, mtime: (Number(x[2]) || 0) * 1000, live: true };
    }) : [];
    return { items, quick: true, error: items.length ? null : 'no core file' };
  }
  return cached('files:' + envId + ':' + svcId, async () => {
    const cmd = svc.kind === 'file'
      ? "find " + q(env.root) + " -mindepth 1 -maxdepth 1 -name " + q(svc.name) + " -printf '%f|%s|%T@\\n'"
      : "find " + q(env.root + '/' + svc.name) + " -mindepth 1 -maxdepth 1 -type f -name '*.log' -printf '%f|%s|%T@\\n'";

    const r = await run(env, cmd, 40000);
    const items = r.out.trim()
      ? r.out.trim().split('\n').map((ln) => {
          const parts = ln.split('|');
          return { name: parts[0], size: Number(parts[1]) || 0, mtime: Math.round((Number(parts[2]) || 0) * 1000) };
        })
      : [];
    items.forEach((f) => { f.live = !/\d{4}-\d{2}-\d{2}/.test(f.name); });
    items.sort((a, b) => (b.live - a.live) || (b.mtime - a.mtime));
    return { items, error: items.length ? null : (r.err.trim() || '没有 .log 文件') };
  }, force);
}

/** info.2026-11-17.0.log -> info ; info.log -> info */
function prefixOf(file) {
  return String(file || '').replace(/\.log$/, '').replace(/\.\d{4}-\d{2}-\d{2}(\.\d+)?$/, '');
}

/** "10:30" / "10:30:05" -> "10:30:00.000" / "10:30:05.000" */
function normTime(v, fallback) {
  let t = String(v || '').trim();
  if (!t) return fallback;
  const parts = t.split(':');
  while (parts.length < 3) parts.push('00');
  const hh = parts[0].padStart(2, '0');
  const mm = parts[1].padStart(2, '0');
  const ss = parts[2].padStart(2, '0');
  return hh + ':' + mm + ':' + ss;
}

/** "2026-11-17T22:00" | "22:00" -> { day, time } */
function parseDT(v, isEnd) {
  const s = String(v || '').trim();
  if (!s) return null;
  if (s.indexOf('T') >= 0) {
    const parts = s.split('T');
    return { day: parts[0], time: normTime(parts[1], isEnd ? '23:59:59' : '00:00:00') };
  }
  return { day: '', time: normTime(s, isEnd ? '23:59:59' : '00:00:00') };
}

function nextDay(day) {
  const d = new Date(day + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

const MAX_QUERY_DAYS = 16;

/** 默认查询哪些核心文件，可用 CORE_FILES（数组或逗号分隔）覆盖 */
function readCoreFiles() {
  const raw = process.env.CORE_FILES || LOCAL_CFG.CORE_FILES;
  if (Array.isArray(raw)) return raw.map((x) => String(x).trim()).filter(Boolean);
  if (typeof raw === 'string' && raw.trim()) return raw.split(',').map((x) => x.trim()).filter(Boolean);
  return ['info.log', 'error.log', 'debug.log'];
}
let CORE_FILES = readCoreFiles();

/** 把起止日期拆成 [{day, a, b}]，超限时明确拒绝整个范围。 */
function splitDays(startDay, startTime, endDay, endTime) {
  if ((startDay && endDay && endDay < startDay) || ((!startDay || !endDay || startDay === endDay) && endTime < startTime)) {
    throw new Error('结束时间不能早于开始时间');
  }
  if (startDay && endDay) {
    const start = Date.parse(startDay + 'T00:00:00Z');
    const end = Date.parse(endDay + 'T00:00:00Z');
    if (!Number.isFinite(start) || !Number.isFinite(end)) throw new Error('时间范围包含无效日期');
    if ((end - start) / 86400000 + 1 > MAX_QUERY_DAYS) {
      throw new Error('SSH 查询最多覆盖 ' + MAX_QUERY_DAYS + ' 个日期，请缩小时间范围');
    }
  }
  if (!startDay || !endDay || startDay === endDay) {
    return [{ day: startDay || endDay || '', a: startTime, b: endTime }];
  }
  const out = [];
  let cur = startDay;
  while (cur <= endDay) {
    out.push({
      day: cur,
      a: cur === startDay ? startTime : '00:00:00',
      b: cur === endDay ? endTime : '23:59:59',
    });
    cur = nextDay(cur);
  }
  return out;
}

async function grepSearch(p) {
  const env = getEnv(p.env || ENV_IDS[0]);
  const svc = parseSvc(p.service);
  const multi = String(p.files || '').split(',').map((x) => x.trim()).filter(Boolean).map(assertSeg);
  const file = multi.length ? multi[0] : (p.file ? assertSeg(p.file) : null);
  const max = Math.min(Number(p.max) || 300, 1000);
  const regex = false;   // 正则功能已下线：旧分享链接里的 regex=1 一律按纯文本处理
  const fileCount = Math.max(1, multi.length);
  const share = Math.max(1, Math.ceil(max / fileCount)); // 每文件配额，避免单个文件吃满上限

  // 级别过滤：`levels=ERROR,WARN` → 管道里插一段 grep，只留下这些级别
  // 日志行形如 `HH:mm:ss.SSS [线程] LEVEL logger - ...`，所以匹配 "] LEVEL "
  const LV_ALL = ['ERROR', 'WARN', 'INFO', 'DEBUG', 'TRACE', 'OTHER'];
  const lvSel = String(p.levels || '').split(',').map((x) => x.trim().toUpperCase()).filter((x) => LV_ALL.indexOf(x) >= 0);
  const lvStage = (lvSel.length && lvSel.length < LV_ALL.length)
    ? 'grep -a -E ' + q('\\][ ]+(' + lvSel.join('|') + ')[ ]')
    : '';

  const pats = [];
  if (p.q) pats.push({ text: p.q, re: regex });
  if (p.thread) pats.push({ text: '[' + p.thread, re: false });
  if (p.trace) pats.push({ text: p.trace, re: false });
  const rangeOnly = !pats.length && !!(p.date || p.from || p.to);
  if (!pats.length && !rangeOnly) return { error: '关键词 / 线程 / traceId 至少填一个', lines: [] };
  if (rangeOnly) pats.push({ text: '', re: false }); // 空模式 = 匹配所有行，交给时间过滤器

  const base = svc.kind === 'file' ? env.root : env.root + '/' + svc.name;
  const rangeMode = !!(p.date || p.from || p.to);
  let cmd;

  let dayExact = true;

  if (rangeMode) {
    // 按天拆分：每天挑当天分片，边扫边比行内时间，越过窗口边界立刻停
    // （以前是"把当天所有分片整份 grep 一遍"，跨天多服务就慢了）
    const dtFrom = parseDT(p.from, false);
    const dtTo = parseDT(p.to, true);
    const dayHint = (p.date || '').trim();
    const startDay = (dtFrom && dtFrom.day) || dayHint || '';
    const endDay = (dtTo && dtTo.day) || startDay;
    const startTime = (dtFrom && dtFrom.time) || '00:00:00';
    const endTime = (dtTo && dtTo.time) || '23:59:59';
    if (startDay && endDay && endDay < startDay) {
      return { error: '结束时间早于开始时间', lines: [] };
    }

    const days = splitDays(startDay, startTime, endDay, endTime);
    // 正向：文件按时间升序 → 遇到比窗尾还新的行就退出
    // 反向：从最新分片往旧读（tac）→ 遇到比窗头还旧的行就退出，行号用 总行数-索引 还原
    const scanFwd = "'BEGIN{inside=0} { s=$0; t=substr(s,1,12); " +
      "if (t ~ /^[0-9][0-9]:[0-9][0-9]:[0-9][0-9][.,]/) { gsub(\",\",\".\",t); " +
      "if (t > B) exit; " +
      "if (t >= A) { print FILENAME \":\" FNR \":\" s; inside = 1 } " +
      "} else if (inside) print FILENAME \":\" FNR \":\" s }'";
    // 反向扫描时续行排在父条目「之前」（行号更大、读得更早），所以先缓冲，
    // 等读到父条目再决定：在窗口内 → 续行+父条目一起输出；比窗尾还新 → 整条丢掉
    // （以前用 inside 标记，最新那条日志的堆栈因为还没见到父条目就被丢了）
    const scanRev = "'BEGIN{c=0} { s=$0; t=substr(s,1,12); " +
      "if (t ~ /^[0-9][0-9]:[0-9][0-9]:[0-9][0-9][.,]/) { gsub(\",\",\".\",t); " +
      "if (t < A) exit; " +
      "if (t <= B) { for (k=c;k>=1;k--) print buf[k]; print FN \":\" (N - NR + 1) \":\" s; c=0 } else c=0 " +
      "} else { if (c >= 400) { for (k=2;k<=c;k++) buf[k-1]=buf[k]; c=399 } buf[++c] = FN \":\" (N - NR + 1) \":\" s } }'";
    // 配额按「日志条数」算（续行/堆栈跟着父条目走，不单独占名额）；输入需按从新到旧。
    // 反向输入里续行排在父条目之前，所以先攒着，遇到父条目再一起输出（父条目在前），
    // 这样截断永远落在条目边界上：不会出现「有堆栈、没异常头」的半截日志
    const quotaRev = "'BEGIN{cnt=0;n=0;tot=0} { s=$0; i=index(s,\":\"); r=substr(s,i+1); j=index(r,\":\"); txt=substr(r,j+1); " +
      "if (txt ~ /^[0-9][0-9]:[0-9][0-9]:[0-9][0-9][.,]/) { " +
      "  if (cnt >= K) exit; cnt++; print s; tot++; " +
      "  for (k=n;k>=1;k--) { print buf[k]; tot++ } n=0; " +
      "  if (tot >= L) exit; " +
      "} else if (n < 400) { buf[++n]=s } }'";
    // 关键词 / 级别过滤：按「条目」而不是按物理行。
    // 多行日志（异常堆栈、druid 打印的多行 SQL）里只要有一行命中，整条都要留着，
    // 否则会出现「只有半截 SQL / 只有堆栈没有异常头」。输出顺序与输入保持一致，
    // 后面的 quotaRev 才能继续把续行挂回父条目。
    const kwPats = pats.filter((x) => !!x.text);
    const lvs = lvSel.join('|');                       // 只有字母和 |，可以安全地走 -v
    const entProg = 'BEGIN{np=np+0; for(i=1;i<=np;i++){ PT[i]=ARGV[i]; MT[i]=substr(modes,i,1)+0; ARGV[i]="" } n=0; have=0; for(i=1;i<=np;i++) HIT[i]=0} ' +
      'function ishead(s,   i,r,j){ i=index(s,":"); r=substr(s,i+1); j=index(r,":"); return substr(r,j+1) ~ /^[0-9][0-9]:[0-9][0-9]:[0-9][0-9][.,]/ } ' +
      'function mk(s,   k){ if (np==0) return; for (k=1;k<=np;k++){ if (MT[k]==1){ if (s ~ PT[k]) HIT[k]=1 } else if (index(s, PT[k])) HIT[k]=1 } } ' +
      'function allhit(   k){ for (k=1;k<=np;k++) if (!HIT[k]) return 0; return 1 } ' +
      'function clr(   k){ for (k=1;k<=np;k++) HIT[k]=0 } ' +
      'function lvok(s){ if (lvs=="") return 1; return (s ~ ("\\\\][ ]+(" lvs ")[ ]")) } ' +
      '{ s=$0; h=ishead(s); ' +
      'if (rev==1) { ' +
        'if (h) { mk(s); if (allhit() && lvok(s)) { for (k=1;k<=n;k++) print b[k]; print s } n=0; clr() } ' +
        'else { if (n<400) { b[++n]=s; mk(s) } } } ' +
      'else { ' +
        'if (h) { if (have && allhit() && lvok(cur)) { print cur; for (k=1;k<=n;k++) print c[k] } cur=s; n=0; have=1; clr(); mk(s) } ' +
        'else if (have) { if (n<400) { c[++n]=s; mk(s) } } } } ' +
      'END{ if (rev!=1 && have && allhit() && lvok(cur)) { print cur; for (k=1;k<=n;k++) print c[k] } }';
    const entPipeOf = (rev) => ' | awk -v np=' + kwPats.length +
      ' -v modes=' + q(kwPats.map((x) => (x.re ? 1 : 0)).join('')) +
      ' -v rev=' + (rev ? 1 : 0) + ' -v lvs=' + q(lvs) + ' ' + q(entProg) +
      kwPats.map((x) => ' ' + q(x.text)).join('');
    const prefixes = (multi.length ? multi : [file]).map(prefixOf);
    // 并行执行：7 天窗口串行要 18s，改成每批 4 个后台任务、按原顺序落盘再拼接，
    // 顺序不变（还是信息 → 错误、天从旧到新），但远程扫描被打散到多核上
    const jobs = [];
    prefixes.forEach(function (pfx) {
      days.forEach(function (d) {
        jobs.push({
          pfx: pfx,
          day: d.day ? q(d.day) : '"$TODAY"',
          a: q(d.a + '.000'),
          b: q(d.b + '.999'),
          rev: d.a >= '12:00:00' ? 1 : 0,
        });
      });
    });
    let parDeg = 0;

    if (svc.kind === 'dir' && file) {
      parDeg = 8;   // 并发度：实测 8 与 14 相当，取 8 减轻远端压力
      const runFn = 'run() { P="$1"; D="$2"; A="$3"; B="$4"; R="$5"; ' +
        'if [ "$R" = 1 ]; then F="$(ls $P.$D.*.log 2>/dev/null | sort -Vr)"; else F="$(ls $P.$D.*.log 2>/dev/null | sort -V)"; fi; ' +
        'if [ "$D" = "$TODAY" ] && [ -f "$P.log" ]; then if [ "$R" = 1 ]; then F="$P.log $F"; else F="$F $P.log"; fi; fi; ' +
        '[ -z "$F" ] && return 0; ' +
        'if [ "$R" = 1 ]; then ' +
          'for f in $F; do ' +
            // 这个分片最后一行（最新）都比窗头早 → 它和更早的分片都不用看了
              't="$(tail -1 "$f" | cut -c1-12)"; ' +
              'awk -v t="$t" -v A="$A" \'BEGIN{ gsub(",",".",t); exit (t ~ /^[0-9][0-9]:/ && t < A) ? 0 : 1 }\' && break; ' +
            'n=$(wc -l < "$f"); ' +
            'tac "$f" | awk -v A="$A" -v B="$B" -v N="$n" -v FN="$f" ' + scanRev + '; ' +
          'done' + entPipeOf(1) + ' | awk -v K=' + share + ' -v L=' + (share * 6) + ' ' + quotaRev + '; ' +
        'else ' +
          'awk -v A="$A" -v B="$B" ' + scanFwd + ' $F' + entPipeOf(0) + ' | tail -n ' + (share * 6) + ' | tac | awk -v K=' + share + ' -v L=' + (share * 6) + ' ' + quotaRev + '; ' +
        'fi; }';
      const tmp = '/tmp/.lbq.$';
      const parts = ['cd ' + q(base), 'TODAY=$(date +%F)', 'export LC_ALL=C', runFn,
        'D=' + tmp, 'mkdir -p $D'];
      const deg = parDeg || 8;
      for (let i = 0; i < jobs.length; i += deg) {
        const batch = [];
        for (let k = i; k < Math.min(i + deg, jobs.length); k++) {
          const j = jobs[k];
          batch.push('run ' + j.pfx + ' ' + j.day + ' ' + j.a + ' ' + j.b + ' ' + j.rev + ' > $D/' + k);
        }
        parts.push('{ ' + batch.join(' & ') + ' & wait; }');
      }
      const cats = jobs.map(function (_, i) { return '$D/' + i; }).join(' ');
      // 各 job 已按条目限额；完整合并候选后，才能按日期排序并执行全局配额。
      cmd = parts.join('; ') + '; { cat ' + cats + ' 2>/dev/null; }; rm -rf ' + tmp;
    } else if (svc.kind === 'file') {
      const baseName = svc.name;                        // demo-flowable.log
      const prefix = baseName.replace(/\.log$/, '');    // demo-flowable
      const probeDay = startDay ? q(startDay) : '"$(date +%F)"';
      // 探测是否有按天分片：demo-flowable.log.2026-11-18* / demo-flowable.2026-11-18*
      const probe = await run(env,
        'cd ' + q(base) + '; D=' + probeDay + '; ' +
        'ls ' + q(prefix + '.log.') + '"$D"* ' + q(prefix + '.') + '"$D"* 2>/dev/null | head -n 1', 20000);
      const hasShards = probe.out.trim().length > 0;

      if (!hasShards) {
        if (days.length > 1) {
          return { error: '该文件不按天滚动，无法跨天精确搜索，请缩小到单天或改用关键词', lines: [] };
        }
        dayExact = false;
        const chain = [
          'awk -v A=' + q(days[0].a + '.000') + ' -v B=' + q(days[0].b + '.999') + ' ' + scanFwd + ' ' + q(baseName) + entPipeOf(0),
          'tail -n ' + (max * 6 + 8),
          'tac',
        ].join(' | ');
        cmd = 'cd ' + q(base) + '; export LC_ALL=C; ' + chain;
      } else {
        const callStr = days.map(function (d) {
          const day = d.day ? q(d.day) : '"$TODAY"';
          return 'run ' + day + ' ' + q(d.a + '.000') + ' ' + q(d.b + '.999') + ' ' + (d.a >= '12:00:00' ? 1 : 0);
        }).join('; ');
        const runFn = 'run() { D="$1"; A="$2"; B="$3"; R="$4"; ' +
          'if [ "$R" = 1 ]; then F="$(ls ' + q(prefix + '.log.') + '"$D"* ' + q(prefix + '.') + '"$D"* 2>/dev/null | sort -Vr)"; ' +
          'else F="$(ls ' + q(prefix + '.log.') + '"$D"* ' + q(prefix + '.') + '"$D"* 2>/dev/null | sort -V)"; fi; ' +
          'if [ "$D" = "$TODAY" ] && [ -f ' + q(baseName) + ' ]; then if [ "$R" = 1 ]; then F="' + baseName + ' $F"; else F="$F ' + baseName + '"; fi; fi; ' +
          '[ -z "$F" ] && return 0; ' +
          'if [ "$R" = 1 ]; then ' +
            'for f in $F; do ' +
              // 这个分片最后一行（最新）都比窗头早 → 它和更早的分片都不用看了
              't="$(tail -1 "$f" | cut -c1-12)"; ' +
              'awk -v t="$t" -v A="$A" \'BEGIN{ gsub(",",".",t); exit (t ~ /^[0-9][0-9]:/ && t < A) ? 0 : 1 }\' && break; ' +
              'n=$(awk \'END{print NR}\' "$f"); ' +
            'tac "$f" | awk -v A="$A" -v B="$B" -v N="$n" -v FN="$f" ' + scanRev + '; ' +
          'done' + entPipeOf(1) + ' | awk -v K=' + share + ' -v L=' + (share * 6) + ' ' + quotaRev + '; ' +
          'else ' +
            'awk -v A="$A" -v B="$B" ' + scanFwd + ' $F' + entPipeOf(0) + ' | tail -n ' + (share * 6) + ' | tac | awk -v K=' + share + ' -v L=' + (share * 6) + ' ' + quotaRev + '; ' +
          'fi; }';
        cmd = [
          'cd ' + q(base), 'TODAY=$(date +%F)', 'export LC_ALL=C', runFn,
          '{ ' + callStr + '; }',
        ].join('; ');
      }
    } else {
      return { error: '时间范围搜索需要先选中一个日志文件（服务 ' + svc.name + ' 下没有匹配的日志文件，或服务不存在）', lines: [] };
    }
  } else {
    const extra = pats.slice(1).map((x) => 'grep -a -F -- ' + q(x.text)).concat(lvStage ? [lvStage] : []).join(' | ');
    const extraPipe = extra ? ' | ' + extra : '';
    if (svc.kind === 'dir' && multi.length > 1) {
      const inner = 'grep -a -Hn ' + (regex ? '-E' : '-F') + ' -- ' + q(pats[0].text) + ' "$f"' + extraPipe +
        ' | tail -n ' + share;
      cmd = 'cd ' + q(base) + '; export LC_ALL=C; for f in ' + multi.map((n) => q(n)).join(' ') + '; do ' + inner +
        '; done | head -n ' + (max + 1);
    } else {
      const target = svc.kind === 'file'
        ? q(svc.name)
        : (file ? q(file) : '*.log');
      const chain = [
        'grep -a -Hn ' + (regex ? '-E' : '-F') + ' -- ' + q(pats[0].text) + ' ' + target,
        ...pats.slice(1).map((x) => 'grep -a -F -- ' + q(x.text)),
        ...(lvStage ? [lvStage] : []),
        'tail -n ' + (max + 1),
      ].join(' | ');
      cmd = 'cd ' + q(base) + ' && LC_ALL=C ' + chain;
    }
  }

  // live 文件仅在远端当天的日期任务中纳入，复用扫描时的 TODAY，避免午夜重新取日期。
  if (rangeMode && dayExact) cmd += '; printf \'__LB_TODAY__:%s\\n\' "$TODAY"';
  if (process.env.DEBUG_CMD) console.error('[search-cmd] ' + cmd);
  const r = await run(env, cmd, 60000);
  const remoteDay = (r.out.match(/^__LB_TODAY__:(\d{4}-\d{2}-\d{2})\r?$/m) || [])[1] || '';
  const raw = r.out.split('\n').filter((ln) => ln && !ln.startsWith('__LB_TODAY__:')).map((ln) => {
    const a = ln.indexOf(':');
    const b = ln.indexOf(':', a + 1);
    if (a < 0 || b < 0) return { file: '?', line: 0, text: ln };
    const file = ln.slice(0, a);
    const row = { file, line: Number(ln.slice(a + 1, b)) || 0, text: ln.slice(b + 1) };
    if (dayExact) {
      const dated = /(?:^|[._-])(\d{4}-\d{2}-\d{2})(?:[._-]|$)/.exec(file);
      const day = dated ? dated[1] : remoteDay;
      if (day) row.day = day;
    }
    return row;
  });
  // max 按「日志条数」算：续行/堆栈跟着父条目一起留下，截断只落在条目边界上，
  // 不会出现「堆栈行还在、异常头被截掉」的孤儿行（管道输出是从新到旧）
  const ENT = /^\d\d:\d\d:\d\d[.,]/;
  // 管道输出是「每条目先续行、后头」（反向扫描），所以这里按文件、按行号升序
  // 重新组装：续行挂到行号更小的最近条目头上，和前端 renderResults 的规则一致。
  const perFileLists = new Map();
  for (const ln of raw) {
    if (!perFileLists.has(ln.file)) perFileLists.set(ln.file, []);
    perFileLists.get(ln.file).push(ln);
  }
  const entries = [];
  for (const arr of perFileLists.values()) {
    arr.sort((x, y) => x.line - y.line);
    let cur = null;
    for (const ln of arr) {
      if (ENT.test(ln.text)) { cur = { head: ln, conts: [] }; entries.push(cur); }
      else if (cur) cur.conts.push(ln);        // 父条目被截掉 → 一起丢掉
    }
  }
  // 按时间从新到旧；配额按条数算，截断只落在条目边界上
  const tkey = (e) => (e.head.day || '') + ' ' + String(e.head.text).slice(0, 12).replace(',', '.');
  entries.sort((x, y) => (tkey(x) > tkey(y) ? -1 : tkey(x) < tkey(y) ? 1 : (y.head.line - x.head.line)));
  const lines = [];
  const perFile = {};
  let kept = 0;
  let cut = false;
  for (const e of entries) {
    if (kept >= max) { cut = true; break; }
    const f = e.head.file;
    if ((perFile[f] || 0) >= share) { cut = true; continue; }
    perFile[f] = (perFile[f] || 0) + 1;
    kept++;
    lines.push(e.head);
    for (const c of e.conts) lines.push(c);
  }
  // 每文件配额：某个文件的条目数顶满 share，说明它还有更多命中被截掉了
  const quotaHit = Object.keys(perFile).some((f) => perFile[f] >= share);
  return { lines, truncated: cut || quotaHit, dir: base, dayExact, stderr: r.err.trim() || null };
}

async function contextGrep(p) {
  const env = getEnv(p.env || ENV_IDS[0]);
  const svc = parseSvc(p.service);
  const line = Math.max(1, Number(p.line) || 1);
  const n = Math.min(Math.max(Number(p.n) || 25, 3), 200);
  const from = Math.max(1, line - n);
  const to = line + n;
  const full = pathOf(env, p.service, p.file);
  const r = await run(env, "sed -n '" + from + ',' + to + "p' " + q(full), 30000);
  return { file: svc.name, from, to, lines: r.out.split('\n'), error: r.err.trim() || null };
}

/* ---------------- 访问口令 ---------------- */

function cookieOf(req, name) {
  const raw = req.headers.cookie || '';
  const m = raw.match(new RegExp('(?:^|;\\\\s*)' + name + '=([^;]*)'));
  return m ? decodeURIComponent(m[1]) : '';
}

function isAuthed(req, url) {
  if (!CFG.token) return true;
  if (url.searchParams.get('t') === CFG.token) return true;
  if (req.headers['x-auth-token'] === CFG.token) return true;
  return cookieOf(req, 'lb_t') === CFG.token;
}

const LOGIN_HTML = [
  '<!doctype html><meta charset="utf-8"><title>日志看板</title>',
  '<style>body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;',
  'background:#0f131a;color:#c6d0de;font:13px/1.5 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}',
  'form{background:#121821;border:1px solid #1e2632;border-radius:14px;padding:26px 28px;width:280px;text-align:center}',
  'h3{margin:0 0 16px;font-size:14px;color:#e9eff8}',
  'input{width:100%;box-sizing:border-box;padding:9px 11px;border-radius:8px;border:1px solid #29323f;',
  'background:#0d121a;color:#c6d0de;outline:none;font-size:13px}',
  'input:focus{border-color:#2f4a6b}',
  'button{margin-top:12px;width:100%;padding:9px;border:0;border-radius:8px;background:#1d4d78;color:#d3e9ff;',
  'font-size:13px;cursor:pointer}p{color:#55606f;font-size:11px;margin:14px 0 0}',
  '</style>',
  '<form method="get"><h3>需要访问口令</h3>',
  '<input name="t" type="password" autofocus placeholder="口令">',
  '<button>进入</button><p>口令由看板维护者提供</p></form>',
].join('');

/* ---------------- static ---------------- */

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

function serveStatic(res, name) {
  const p = path.join(__dirname, 'public', path.basename(name));
  fs.readFile(p, (err, buf) => {
    if (err) { res.writeHead(404).end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(buf);
  });
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

/* ---------------- router ---------------- */

/** 向导回填：当前已配置环境的完整定义（含连接字段）。仅本机访问时下发。 */
function currentEnvsForSetup() {
  return ENV_IDS.map((id) => {
    const e = ENVS[id] || {};
    const isEs = e.type === 'es';
    const hasAny = !!(e.sshHost || e.via || e.root || e.kibana || e.host || e.user);
    if (!hasAny) return null;
    return {
      id: id,
      label: e.label || id,
      transport: e.transport || (isEs ? 'kibana' : 'ssh'),
      sshHost: e.sshHost || '',
      sshPort: String(e.sshPort || '22'),
      via: e.via || '',
      root: e.root || '',
      layout: e.layout || 'nested',
      exclude: e.exclude || '',
      kibana: e.kibana || '',
      host: e.host || '',
      port: String(e.port || '9200'),
      index: e.index || 'log*',
      user: e.user || '',
      pass: e.pass || '',
      insecure: (e.insecure === true || String(e.insecure) === '1') ? '1' : '',
    };
  }).filter(Boolean);
}

function envSummary() {
  return ENV_IDS.map((id) => {
    const e = ENVS[id];
    const es = e.type === 'es';
    const ready = envReady(e);
    return {
      ready,
      id,
      label: e.label,
      type: e.type || 'ssh',
      transport: e.transport || (e.type === 'es' ? 'kibana' : 'ssh'),
      maxQueryDays: es ? null : MAX_QUERY_DAYS,
      src: !ready ? '未配置'
        : es ? (String(e.transport || 'kibana') === 'es'
            ? (String(e.host).replace(/^https?:\/\//, '') + ':' + (e.port || '9200') + ' · ' + e.index)
            : (String(e.kibana).replace(/^https?:\/\//, '') + ' · ' + e.index))
        : (e.via ? (e.sshHost + ' → ' + e.via) : (e.sshHost + ':' + e.sshPort)),
      root: e.root,
      layout: e.layout || 'nested',
    };
  });
}

function readJsonBody(req, limit) {
  return new Promise((resolve) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > (limit || 262144)) { req.destroy(); resolve(null); return; } chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { resolve(null); } });
    req.on('error', () => resolve(null));
  });
}

function isLoopback(req) {
  const a = String((req.socket && req.socket.remoteAddress) || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function anyEnvReady() { return ENV_IDS.some((id) => envMissing(ENVS[id]).length === 0); }

/** 校验前端提交的环境定义；返回 { envs, errors } */
function validateSetupEnvs(list) {
  const errors = [];
  if (!Array.isArray(list) || !list.length) return { envs: [], errors: ['至少需要配置一个环境'] };
  const seen = {};
  list.forEach((e, i) => {
    const n = i + 1;
    const id = String((e && e.id) || '').trim();
    if (!id) errors.push('第 ' + n + ' 个环境缺少 id');
    else if (!/^[A-Za-z0-9._-]+$/.test(id)) errors.push('环境 id「' + id + '」只能包含字母、数字、点、下划线、横线');
    else if (seen[id]) errors.push('环境 id「' + id + '」重复');
    else seen[id] = 1;
    const t = String((e && e.transport) || 'ssh');
    const who = '环境 ' + n + (id ? '（' + id + '）' : '');
    if (t === 'ssh') {
      if (!String(e.sshHost || '').trim()) errors.push(who + '：缺少 SSH 目标');
      if (!String(e.root || '').trim()) errors.push(who + '：缺少日志根目录');
    } else if (t === 'kibana' || t === 'es') {
      if (t === 'kibana' && !String(e.kibana || '').trim()) errors.push(who + '：缺少 Kibana 地址');
      if (t === 'es' && !String(e.host || '').trim()) errors.push(who + '：缺少 ES 地址');
      if (!String(e.user || '').trim()) errors.push(who + '：缺少用户名');
      if (!String(e.pass || '').trim()) errors.push(who + '：缺少密码');
      if (!String(e.root || '').trim()) errors.push(who + '：缺少日志路径前缀（ES 中 log.file.path 的前缀，如 /data/logs）');
    } else {
      errors.push(who + '：数据来源只能是 SSH / Kibana 代理 / ES 直连');
    }
  });
  return { envs: errors.length ? [] : list, errors };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const params = Object.fromEntries(url.searchParams);
  try {
    if (CFG.token && p === '/' && url.searchParams.get('t') === CFG.token && cookieOf(req, 'lb_t') !== CFG.token) {
      const clean = new URL(req.url, 'http://x');
      clean.searchParams.delete('t');
      res.writeHead(302, {
        'Set-Cookie': 'lb_t=' + encodeURIComponent(CFG.token) + '; Path=/; Max-Age=31536000; SameSite=Lax',
        Location: clean.pathname + (clean.search || ''),
      });
      return res.end();
    }
    if (!isAuthed(req, url)) {
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(LOGIN_HTML);
    }

    if (p === '/' || p === '/index.html') return serveStatic(res, 'index.html');
    if (p === '/app.js' || p === '/style.css') return serveStatic(res, p.slice(1));
    if (p === '/api/config') {
      maybeReloadConfig();
      const brand = {
        name: cfgv('BRAND_NAME', 'XX公司'),
        sub: cfgv('BRAND_SUB', '日志看板'),
        icon: cfgv('BRAND_ICON', ''),        // URL / data URI / 1~2 个字符；空 = 默认色块
        color: cfgv('BRAND_COLOR', ''),      // 覆盖图标底色，如 #2f6fed
      };
      return json(res, 200, { envs: envSummary(), defaultEnv: firstReadyEnv(), port: CFG.port, brand, coreFiles: CORE_FILES });
    }

    if (p === '/api/setup') {
      maybeReloadConfig();
      const force = url.searchParams.get('setup') === '1' && isLoopback(req);
      const needed = force || !anyEnvReady();
      if (req.method === 'GET') {
        return json(res, 200, {
          needed,
          editable: needed && isLoopback(req),
          configPath: 'config.local.json',
          envs: envSummary(),
          current: isLoopback(req) ? currentEnvsForSetup() : [],
          brand: {
            name: cfgv('BRAND_NAME', 'XX公司'),
            sub: cfgv('BRAND_SUB', '日志看板'),
            icon: cfgv('BRAND_ICON', ''),
            color: cfgv('BRAND_COLOR', ''),
          },
        });
      }
      if (req.method === 'POST') {
        const body0 = await readJsonBody(req);
        const bodyForce = (body0 && body0.force === true);
        if (!needed && !(bodyForce && isLoopback(req))) return json(res, 403, { error: '已存在可用环境；如需修改请手动编辑 config.local.json（或访问 /?setup=1 强制打开配置页）' });
        if (!isLoopback(req)) return json(res, 403, { error: '只允许从本机（127.0.0.1）写入配置' });
        const body = body0;
        if (!body || !Array.isArray(body.envs)) return json(res, 400, { error: '请求体需要 { envs: [...] }' });
        const v = validateSetupEnvs(body.envs);
        if (v.errors.length) return json(res, 400, { error: v.errors.join('；'), errors: v.errors });
        const cfg = readLocalCfg();
        cfg.ENVS = v.envs.map(function (e) {
          return {
            id: String(e.id).trim(),
            label: String(e.label || e.id).trim(),
            transport: String(e.transport),
            sshHost: e.sshHost || '', sshPort: String(e.sshPort || '22'), via: e.via || '',
            root: e.root || '', layout: e.layout || 'nested', exclude: e.exclude || '',
            kibana: e.kibana || '', host: e.host || '', port: String(e.port || '9200'),
            index: e.index || 'log*', user: e.user || '', pass: e.pass || '',
            insecure: String(e.insecure || '') === '1' || e.insecure === true,
          };
        });
        if (body.brand && typeof body.brand === 'object') {
          const cut = (x, n) => String(x == null ? '' : x).trim().slice(0, n);
          cfg.BRAND_NAME = cut(body.brand.name, 40) || 'XX公司';
          cfg.BRAND_SUB = cut(body.brand.sub, 40);
          cfg.BRAND_ICON = cut(body.brand.icon, 300000);
          cfg.BRAND_COLOR = cut(body.brand.color, 32);
        }
        writeLocalCfg(cfg);
        reloadEnvs();
        return json(res, 200, { ok: true, envs: envSummary() });
      }
    }

    if (p === '/api/setup/test' && req.method === 'POST') {
      if (!isLoopback(req)) return json(res, 403, { error: '只允许从本机测试' });
      const body = await readJsonBody(req);
      if (!body || !body.env) return json(res, 400, { error: '请求体需要 { env: {...} }' });
      const v = validateSetupEnvs([body.env]);
      if (v.errors.length) return json(res, 200, { ok: false, error: v.errors[0], errors: v.errors });
      const tmp = normalizeEnvs([body.env]);
      const envId = Object.keys(tmp)[0];
      const env = tmp[envId];
      try {
        const items = env.type === 'es' ? await esServices(env) : await listServicesForTest(env);
        const n = (items && (items.items || items)).length || 0;
        return json(res, 200, { ok: true, detail: env.type === 'es' ? ('ES 可访问，最近 6 小时 ' + n + ' 个服务') : ('SSH 可访问，' + n + ' 个条目') });
      } catch (e) {
        return json(res, 200, { ok: false, detail: String((e && e.message) || e) });
      }
    }
    if (p === '/api/services') return json(res, 200, await listServices(params.env || ENV_IDS[0], params.refresh === '1'));
    if (p === '/api/files') return json(res, 200, await listFiles(params.env || ENV_IDS[0], url.searchParams.get('service'), params.refresh === '1', params.quick === '1'));
    if (p === '/api/search') {
      const env = getEnv(params.env || ENV_IDS[0]);
      if (env.type !== 'es') {
        const k2 = 'grep-q:' + JSON.stringify(params);
        const h2 = searchCache.get(k2);
        if (h2 && Date.now() - h2.at < 15000) return json(res, 200, h2.val);
        const v2 = await grepSearch(params);
        if (v2 && !v2.error) searchCache.set(k2, { at: Date.now(), val: v2 });
        if (searchCache.size > 100) searchCache.clear();
        return json(res, 200, v2);
      }
      // 生产走 Kibana 代理，同一条件 20s 内直接复用（也吸收浏览器的重复请求）
      const key = 'es-q:' + JSON.stringify(params);
      const hit = searchCache.get(key);
      if (hit && Date.now() - hit.at < 20000) return json(res, 200, hit.val);
      const val = await esSearch(params);
      if (val && !val.error) searchCache.set(key, { at: Date.now(), val: val });
      if (searchCache.size > 100) searchCache.clear();
      return json(res, 200, val);
    }
    if (p === '/api/context') {
      const env = getEnv(params.env || ENV_IDS[0]);
      return json(res, 200, env.type === 'es' ? await esContext(params) : await contextGrep(params));
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, 400, { error: String((e && e.message) || e) });
  }
});

function lanUrls(port) {
  const out = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const a of nets[name] || []) {
      if (a.family === 'IPv4' && !a.internal) out.push('http://' + a.address + ':' + port + '/');
    }
  }
  return out;
}

server.listen(CFG.port, CFG.host, () => {
  const url = 'http://' + (CFG.host === '0.0.0.0' ? '127.0.0.1' : CFG.host) + ':' + CFG.port;
  console.log('dashboard ' + url);
  if (CFG.host === '0.0.0.0') {
    const lan = lanUrls(CFG.port);
    if (lan.length) console.log('LAN       ' + lan.join('  '));
  }
  for (const e of envSummary()) {
    console.log('env       ' + e.id + ' = ' + e.label + '  ' + e.src + '  ' + e.root + '  [' + e.layout + ']');
  }
  console.log('认证       ' + (CFG.token ? '需要口令' : '未设置口令'));
  const esSum = envSummary().find((e) => e.type === 'es');
  if (esSum) {
    const obj = ENVS[esSum.id] || {};
    console.log('生产凭据   ' + (obj.user ? '已配置' : '未配置（生产查询会失败）'));
  }
});
