// 查询式看板自测（实时功能已移除）：DOM shim 里跑 app.js，接口全部 mock，不需要浏览器 / SSH
//   1) 打开就是唯一视图（搜索页）：自动查最近 15 分钟，静态渲染
//   2) 换时间段 / 点文件 / 点「全部」→ 查询参数正确
//   3) 平铺单文件服务按 file= 查，切回来恢复多文件
//   4) 详情面板 + 「仅按此线程搜」→ 回填搜索框并重查
//   5) 静态检查：app.js / server.mjs 里确实没有实时流残留
import fs from 'node:fs';
import vm from 'node:vm';

const code = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const serverCode = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
const indexHtml = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const cssText = fs.readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const ok = (cond, label, extra) => {
  console.log((cond ? '  OK   ' : '  FAIL ') + label + (extra !== undefined ? '   ' + extra : ''));
  if (!cond) fails.push(label);
};

function makeEl(tag) {
  const e = {
    tagName: String(tag || 'div').toUpperCase(), children: [], parentNode: null,
    className: '', textContent: '', _html: '', dataset: {}, _ls: {},
    style: {
      _p: {},
      setProperty(k, v) { this._p[k] = v; },
      removeProperty(k) { delete this._p[k]; },
      getPropertyValue(k) { return this._p[k] || ''; },
    },
    disabled: false, title: '', value: '', _attrs: {},
    setAttribute(k, v) { this._attrs[k] = String(v); },
    getAttribute(k) { return this._attrs[k]; },
    removeAttribute(k) { delete this._attrs[k]; },
    setCustomValidity(message) { this.validationMessage = String(message || ''); },
    appendChild(c) {
      if (c.tagName === '#FRAGMENT') { for (const k of c.children.slice()) this.appendChild(k); return c; }
      if (c.parentNode) c.parentNode.removeChild(c);
      this.children.push(c); c.parentNode = this; return c;
    },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) { this.children.splice(i, 1); c.parentNode = null; } return c; },
    insertBefore(node, ref) {
      if (!ref) return this.appendChild(node);
      const i = this.children.indexOf(ref);
      if (i < 0) return this.appendChild(node);
      this.children.splice(i, 0, node); node.parentNode = this; return node;
    },
    get lastElementChild() { return this.children.length ? this.children[this.children.length - 1] : null; },
    get firstElementChild() { return this.children.length ? this.children[0] : null; },
    get firstChild() { return this.children[0] || null; },
    get lastChild() { return this.children[this.children.length - 1] || null; },
    get nextSibling() {
      if (!this.parentNode) return null;
      const ch = this.parentNode.children; const i = ch.indexOf(this);
      return i >= 0 && i + 1 < ch.length ? ch[i + 1] : null;
    },
    get nextElementSibling() { return this.nextSibling; },
    get previousElementSibling() {
      if (!this.parentNode) return null;
      const ch = this.parentNode.children; const i = ch.indexOf(this);
      return i > 0 ? ch[i - 1] : null;
    },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    replaceWith(n) { const p = this.parentNode; if (!p) return; const i = p.children.indexOf(this); if (i >= 0) { p.children[i] = n; n.parentNode = p; } },
    addEventListener(t, f) { (this._ls[t] = this._ls[t] || []).push(f); },
    fire(t, ev) { (this._ls[t] || []).forEach((f) => f(ev || { target: this })); },
    focus() { this._focusCount = (this._focusCount || 0) + 1; if (this._document) this._document.activeElement = this; },
    blur() {}, select() {},
    click() { this.fire('click', { target: this }); },
    querySelector(sel) { return findDeep(this, sel); },
    querySelectorAll() { return []; },
    closest(sel) {
      let n = this;
      while (n) {
        if (sel[0] === '#' && n.id === sel.slice(1)) return n;
        if (sel[0] === '.' && n.classList && n.classList.contains(sel.slice(1))) return n;
        if (sel[0] === '[' && sel[sel.length - 1] === ']') { const attr = sel.slice(1, -1); if (n._attrs && n._attrs[attr] != null) return n; }
        n = n.parentNode;
      }
      return null;
    },
    scrollIntoView() {},
    set innerHTML(v) {
      this._html = String(v); this.children.length = 0;
      if (/class="empty/.test(this._html)) { const p = makeEl('div'); p.className = 'empty'; this.appendChild(p); }
    },
    get innerHTML() { return this._html; },
    get scrollHeight() { return 1; }, get scrollTop() { return this._st || 0; }, set scrollTop(v) { this._st = v; },
    get clientHeight() { return 1; },
  };
  e.classList = {
    add: (c) => { if (!e.className.split(' ').includes(c)) e.className = (e.className + ' ' + c).trim(); },
    remove: (c) => { e.className = e.className.split(' ').filter((x) => x !== c).join(' '); },
    toggle: (c, on) => { const has = e.className.split(' ').includes(c); const want = on === undefined ? !has : !!on; want ? e.classList.add(c) : e.classList.remove(c); },
    contains: (c) => e.className.split(' ').includes(c),
  };
  return e;
}
function findDeep(node, sel) {
  if (!sel || sel[0] !== '.') return null;
  const cls = sel.slice(1);
  for (const c of node.children) if (c.classList && c.classList.contains(cls)) return c;
  return null;
}

const FILES = ['info.log', 'error.log', 'debug.log'];
const line = (t, lv, trace, msg) => t + ' [main] ' + lv + ' demo.Some - [run:1] - [traceId=' + trace + '] - ' + msg;
// 服务端是按文件成块返回的（info 全部 → error 全部），前端要合成时间轴。
// 这里故意做成"分块 + 块内升序"，且 info/error 时间交叉。
const SEARCH_LINES = [
  { file: 'info.log', line: 10, text: line('10:01:00.000', 'INFO', 'b1', 'search hit one') },
  { file: 'info.log', line: 11, text: line('10:04:00.000', 'INFO', 'b3', 'search hit three') },
  { file: 'error.log', line: 20, text: line('10:02:00.000', 'ERROR', 'b2', 'search hit two') },
  { file: 'error.log', line: 21, text: line('10:06:00.000', 'ERROR', 'b4', 'search hit four') },
];

// 分页场景用：第一页正好 400 行（服务端满页），再来一页更早的 3 行，然后没有了
const pad2b = (n) => ('0' + n).slice(-2);
const pad3 = (n) => ('00' + n).slice(-3);
const BASE12 = Date.UTC(2026, 10, 20, 12, 0, 0);
const tstr = (utcMs) => {
  const d = new Date(utcMs);
  return pad2b(d.getUTCHours()) + ':' + pad2b(d.getUTCMinutes()) + ':' + pad2b(d.getUTCSeconds()) + '.' + pad3(d.getUTCMilliseconds());
};
const PAGE1_LINES = (() => {
  const out = [];
  for (let i = 0; i < 200; i++) out.push({ file: 'info.log', line: 1000 + i, text: line(tstr(BASE12 + i * 2000), 'INFO', 'p' + i, 'page1 info ' + i) });
  for (let i = 0; i < 200; i++) out.push({ file: 'error.log', line: 2000 + i, text: line(tstr(BASE12 + i * 2000 + 1000), 'ERROR', 'q' + i, 'page1 error ' + i) });
  return out;
})();
const PAGE2_LINES = [
  { file: 'error.log', line: 5001, text: line('11:59:52.000', 'ERROR', 'r1', 'page2 error one') },
  { file: 'info.log', line: 5002, text: line('11:59:50.000', 'INFO', 'r2', 'page2 info one') },
  { file: 'info.log', line: 5003, text: line('11:59:55.000', 'INFO', 'r3', 'page2 info two') },
];

let esBuilt = 0;      // 实时流已移除：这个数必须一直是 0
class EventSourceMock { constructor(url) { esBuilt += 1; this.url = url; } addEventListener() {} close() {} }

function makeSandbox(seed, opts) {
  const roots = new Map();
  let document;
  const INIT_CLASS = { svcMenu: 'popover svc-menu hidden', colMenu: 'popover hidden', levelMenu: 'popover hidden', side: 'side hidden', chart: 'chart hidden', chartToggle: 'btn ghost tiny hidden' };
  const readAttrs = (e, markup) => {
    for (const [, name, value] of markup.matchAll(/([\w-]+)="([^"]*)"/g)) {
      e.setAttribute(name, value);
      if (['id', 'class', 'value', 'type', 'title'].includes(name)) e[name === 'class' ? 'className' : name] = value;
    }
    return e;
  };
  const byId = (id) => {
    if (!roots.has(id)) {
      const match = indexHtml.match(new RegExp('<([\\w-]+)\\b[^>]*\\bid="' + id + '"[^>]*>'));
      const e = readAttrs(makeEl(match ? match[1] : 'div'), match ? match[0] : '');
      e.id = id;
      e._document = document;
      if (INIT_CLASS[id]) e.className = INIT_CLASS[id];
      roots.set(id, e);
    }
    return roots.get(id);
  };
  const timeButtons = [...indexHtml.matchAll(/<button\b[^>]*\bdata-time-preset="[^"]*"[^>]*>([\s\S]*?)<\/button>/g)].map(match => {
    const button = readAttrs(makeEl('button'), match[0].slice(0, match[0].indexOf('>') + 1));
    button.textContent = match[1].replace(/<[^>]*>/g, '').trim();
    byId('timeDetail').appendChild(button);
    return button;
  });
  const main = makeEl('main');
  main.appendChild(byId('side'));
  const startField = makeEl('div'); startField.className = 'time-range-field';
  const endField = makeEl('div'); endField.className = 'time-range-field';
  startField.appendChild(byId('sfrom'));
  endField.appendChild(byId('sto'));
  endField.appendChild(byId('timeError'));
  const CLR = ['sq', 'sthread', 'strace'];
  const clrBtns = CLR.map((id) => { const b = makeEl('button'); b.dataset.clear = id; return b; });
  const head = makeEl('div'); head.className = 'thead';
  ['time', 'level', 'svc', 'src', 'thread', 'trace', 'msg'].forEach((c) => {
    const cell = makeEl('span'); cell.className = 'c-' + c; cell.setAttribute('data-col', c); head.appendChild(cell);
  });
  const chip = makeEl('span'); chip.className = 'colchip hidden';
  chip.appendChild(makeEl('span'));
  chip.appendChild(makeEl('button'));

  const store = Object.assign({}, seed || {});
  const localStorage = {
    getItem(k) { return k in store ? store[k] : null; },
    setItem(k, v) { store[k] = String(v); },
    removeItem(k) { delete store[k]; },
  };
  const docListeners = {};
  const clip = [];          // 模拟剪贴板里真正被写入的内容
  const downloads = [], blobs = new Map();
  let feedbackNow = 0, feedbackId = 0;
  const feedbackTimers = new Map();
  const setTimer = (fn, delay) => {
    if (opts && opts.feedbackClock && delay === 2000) {
      const id = 'feedback-' + (++feedbackId);
      feedbackTimers.set(id, { at: feedbackNow + delay, fn });
      return id;
    }
    return setTimeout(fn, delay);
  };
  const clearTimer = id => feedbackTimers.has(id) ? feedbackTimers.delete(id) : clearTimeout(id);
  const advanceFeedback = ms => {
    feedbackNow += ms;
    for (const [id, timer] of feedbackTimers) if (timer.at <= feedbackNow) { feedbackTimers.delete(id); timer.fn(); }
  };
  let now = opts && opts.now;
  class SandboxDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  let execCopies = 0;       // execCommand('copy') 的调用次数（老浏览器兜底路径）
  document = {
    createElement: (t) => {
      const e = makeEl(t); e._document = document;
      if (e.tagName === 'A') e.click = () => downloads.push({ name: e.download, blob: blobs.get(e.href) });
      return e;
    },
    createDocumentFragment: () => makeEl('#fragment'),
    querySelector(sel) { return sel && sel[0] === '#' ? byId(sel.slice(1)) : null; },
    querySelectorAll(sel) {
      if (sel === '[data-clear]') return clrBtns;
      if (sel === '[data-time-preset]' || sel === '#timeDetail [data-time-preset]') return timeButtons;
      if (sel === '#results .row') return byId('results').children.filter((c) => c.classList.contains('row'));
      if (sel === '.thead') return [head];
      if (sel === '.thead [data-col]') return head.children;
      if (sel === '.colchip') return [chip];
      if (sel === '.colchip-x') return [chip.children[1]];
      return [];
    },
    addEventListener(t, f) { (docListeners[t] = docListeners[t] || []).push(f); },
    removeEventListener() {},
    execCommand(cmd) { if (cmd === 'copy') { execCopies += 1; return !(opts && opts.copyFailure); } return false; },
    body: makeEl('body'),
  };
  const htmlEl = makeEl('html'); htmlEl.setAttribute('data-theme', 'dark');
  document.documentElement = htmlEl;

  const urls = [];
  const fetchMock = (u) => {
    const url = String(u);
    urls.push(url);
    const reply = (obj, delay) => new Promise((res) => setTimeout(() => res({ json: () => Promise.resolve(obj) }), delay));
    if (url.indexOf('/api/config') === 0) return reply({ envs: (opts && opts.envs) || [{ id: 'test', label: '测试', src: 'dev@h:22', root: '/r' }], defaultEnv: 'test' }, 1);
    if (url.indexOf('/api/services') === 0) {
      if (url.indexOf('env=prod') >= 0) return reply({ items: [{ id: 'dir:es-svc', name: 'es-svc', kind: 'dir' }] }, 1);
      return reply({ items: [
      { id: 'dir:svc-a', name: 'svc-a', kind: 'dir' },
      { id: 'file:flat.log', name: 'flat.log', kind: 'file' },
      { id: 'dir:svc-shard', name: 'svc-shard', kind: 'dir' },
      { id: 'dir:svc-page', name: 'svc-page', kind: 'dir' },
      { id: 'dir:svc-b', name: 'svc-b', kind: 'dir' },
      { id: 'dir:svc-c', name: 'svc-c', kind: 'dir' },
      { id: 'dir:svc-cont', name: 'svc-cont', kind: 'dir' },
      { id: 'dir:svc-err', name: 'svc-err', kind: 'dir' },
    ] }, 1);
    }
    if (url.indexOf('/api/search') === 0) {
      if (opts && opts.searchReply) {
        const response = opts.searchReply(new URLSearchParams(url.split('?')[1]));
        return reply(response.data, response.delay);
      }
      const svc = decodeURIComponent((url.match(/[?&]service=([^&]*)/) || [])[1] || '');
      const to = decodeURIComponent((url.match(/[?&]to=([^&]*)/) || [])[1] || '');
      if (svc.indexOf('svc-err') >= 0) return reply({ error: '模拟：连接超时', lines: [] }, 5);
      if (svc.indexOf('svc-cont') >= 0) {
        // 一条正式日志 + 两条第三方 SDK 裸打印（没有时间戳，是上一条的续行）+ 一条没爹的孤儿续行
        return reply({ lines: [
          { file: 'info.log', line: 500, text: line('10:00:00.000', 'INFO', 'c1', 'parent log') },
          { file: 'info.log', line: 501, text: '018225587  001%  [工作流更新员工档案]buildMaycurExterEmployeeData:获取每刻token' },
          { file: 'info.log', line: 502, text: '019298798  001%  [工作流更新员工档案]buildMaycurExterEmployeeData:获取每刻token' },
          { file: 'debug.log', line: 700, text: '孤儿续行，前面没有正式日志' },
        ] }, 5);
      }
      if (svc.indexOf('svc-page') >= 0) {
        // 上界 ≤ 第一页最旧一行（12:00:00）= 翻页请求
        // 上界 = 第一页最旧一行的时刻（日期跟着「今天」变，只看时刻部分）
        if (to && /T12:00:00(\.0+)?$/.test(to)) return reply({ lines: PAGE2_LINES }, 5);
        return reply({ lines: PAGE1_LINES }, 5);
      }
      return reply({ lines: SEARCH_LINES }, 5);
    }
    if (url.indexOf('/api/context') === 0) return reply({ from: 1, lines: ['a', 'b', 'c'] }, 5);
    if (url.indexOf('/api/files') === 0) {
      if (url.indexOf('env=prod') >= 0) return reply({ items: [{ name: 'info.log', size: 0, mtime: 1, live: true }, { name: 'error.log', size: 0, mtime: 1, live: true }] }, 2);
      const svc = decodeURIComponent((url.match(/[?&]service=([^&]*)/) || [])[1] || '');
      if (svc.indexOf('file:') === 0) return reply({ items: [{ name: 'flat.log', size: 10, mtime: 900, live: true }] }, 20);
      // quick 只返回核心文件；只剩滚动分片的服务 quick 返回空，客户端才会去列完整目录
      if (url.indexOf('quick=1') >= 0) {
        return reply({ items: svc.indexOf('svc-shard') >= 0 ? [] : FILES.map((n, i) => ({ name: n, size: 100 + i, mtime: 1000 + i, live: true })), quick: true }, 20);
      }
      if (svc.indexOf('svc-shard') >= 0) return reply({ items: [{ name: 'info.2026-11-19.0.log', size: 5, mtime: 300, live: false }] }, 20);
      return reply({ items: FILES.map((n, i) => ({ name: n, size: 100 + i, mtime: 1000 + i, live: true })) }, 40);
    }
    return reply({ error: 'mock: ' + url }, 1);
  };

  const sandbox = {
    document, console, location: { hash: '', search: (opts && opts.search) || '' }, URLSearchParams,
    setTimeout: setTimer, clearTimeout: clearTimer, setInterval, clearInterval,
    get localStorage() { return localStorage; },
    requestAnimationFrame: (f) => setTimeout(f, 16),
    navigator: (opts && opts.noClipboard) ? {} : { clipboard: { writeText(t) {
      if (opts && opts.copyFailure) return Promise.reject(new Error('模拟复制失败'));
      clip.push(String(t)); return Promise.resolve();
    } } },
    fetch: fetchMock,
    EventSource: EventSourceMock,
    alert: () => {}, JSON, Math, Date: now === undefined ? Date : SandboxDate, String, Number, Array, Object, RegExp, Promise, WeakMap, Blob,
    URL: { createObjectURL(blob) { const url = 'blob:mock-' + blobs.size; blobs.set(url, blob); return url; }, revokeObjectURL() {} },
  };
  for (const e of roots.values()) e._document = document;
  for (const e of timeButtons) e._document = document;
  sandbox.window = sandbox;
  const errors = [];
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'app.js' });
  (docListeners['DOMContentLoaded'] || []).forEach((f) => f());
  return {
    byId, store, sandbox, errors, urls, docListeners, clip, downloads, advanceFeedback,
    setNow: value => { now = value; },
    timeButtons,
    execCopies: () => execCopies,
    searchUrls: () => urls.filter((u) => u.indexOf('/api/search') === 0),
    lastSearch: () => urls.filter((u) => u.indexOf('/api/search') === 0).pop() || '',
  };
}
/** 只勾这一个服务（先取消其它勾选），然后点搜索 */
async function selectSvc(env, id) {
  const items = () => env.byId('svcList').children.filter((c) => c.dataset.svc);
  const cbOf = (it) => it && it.children.find((c) => String(c.className).indexOf('svc-cb') === 0);
  for (let guard = 0; guard < 10; guard++) {
    const others = items().filter((it) => it.dataset.svc !== id && String(cbOf(it).className).indexOf('on') >= 0);
    if (!others.length) break;
    const cb = cbOf(others[0]);
    cb.fire('click', { target: cb, stopPropagation() {} });
    await sleep(60);
  }
  const target = items().find((it) => it.dataset.svc === id);
  const cb = cbOf(target);
  if (cb && String(cb.className).indexOf('on') < 0) {
    cb.fire('click', { target: cb, stopPropagation() {} });
    await sleep(120);
  }
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(500);
}

const q1 = (u, re) => decodeURIComponent((u.match(re) || [])[1] || '');
const pressedPreset = env => env.timeButtons.filter(button => button.getAttribute('aria-pressed') === 'true').map(button => button.getAttribute('data-time-preset'));

/* ---------- 场景 1：打开即查询最近 15 分钟 ---------- */
console.log('\n[场景1] 打开看板：自动查最近 15 分钟，静态渲染');
{
  const env = makeSandbox({});
  await sleep(700);
  ok(esBuilt === 0, '没有构造任何 EventSource（实时功能已移除）', 'es=' + esBuilt);
  ok(env.byId('results').children.filter((c) => String(c.className).indexOf('row') >= 0).length === 4, '结果渲染 4 行');
  // 服务端分块返回（info 块 + error 块，块内升序），前端必须合成一条时间轴：新的在上面
  const rowEls = env.byId('results').children.filter((c) => String(c.className).indexOf('row') >= 0);
  const times = rowEls.map((c) => (String(c.innerHTML).match(/c-time">(?:<span class="cd">[^<]*<\/span> )?([^<]*)</) || [])[1]);
  ok(times.join(',') === '10:06:00.000,10:04:00.000,10:02:00.000,10:01:00.000',
    'info/error 合成一条时间轴（按时间倒序）', times.join(','));
  const srcs = rowEls.map((r) => (String(r.innerHTML).match(/class="c-src"[^>]*>([^<]*)</) || [])[1]).filter(Boolean);
  ok(srcs.length === 4 && srcs.indexOf('info:10') >= 0 && srcs.indexOf('error:20') >= 0,
    '来源列用紧凑写法（info:10）', srcs.join(','));
  const tips = rowEls.map((r) => (String(r.innerHTML).match(/class="c-src" title="([^"]*)"/) || [])[1]).filter(Boolean);
ok(tips.indexOf('info.log:10') >= 0, '完整文件名在 title 里', tips.join(','));
  ok(rowEls.every((r) => String(r.innerHTML).indexOf('c-svc') >= 0), '单服务时 service 列也常驻');
  ok(rowEls.every((r) => String(r.innerHTML).indexOf('c-src') >= 0), '单服务时 source 列也常驻');
  ok(env.byId('svcChips').children.length === 1, '只选一个服务时也显示芯片', 'n=' + env.byId('svcChips').children.length);
  ok(env.byId('svcChips').children[0].children.length === 2, '单服务芯片也带 ✕');
  // 表头不再有点击语义
  const headEl = env.sandbox.document.querySelectorAll('.thead')[0];
  const timeCell = headEl.children.find((c) => c.getAttribute && c.getAttribute('data-col') === 'time');
  headEl.fire('click', { target: timeCell });
  ok(!env.byId('viewSearch').className.split(' ').includes('colfocus'), '点表头不再「只看该列」');
  const q = env.lastSearch();
  ok(q.length > 0, '自动发了一次搜索', q.slice(0, 90));
  const files = q1(q, /[?&]files=([^&]*)/).split(',').filter(Boolean);
  ok(files.length === 3, '查询目标是 info/error/debug', 'files=' + files.join(','));
  const from = q1(q, /[?&]from=([^&]*)/);
  const to = q1(q, /[?&]to=([^&]*)/);
  const mins = (new Date(to.replace('T', ' ')) - new Date(from.replace('T', ' '))) / 60000;
  ok(!!from && !!to && Math.abs(mins - 15) < 2, '窗口 = 最近 15 分钟', from + ' ~ ' + to + ' = ' + mins + 'min');
  ok(env.byId('spreset').value === '15m', '快捷区间显示「最近 15 分钟」');
  ok(pressedPreset(env).join(',') === '15m', '初始查询同步快捷按钮的按下状态');
ok(String(env.byId('smeta').innerHTML).indexOf('已显示 4 行') >= 0, '结果条数提示', String(env.byId('smeta').innerHTML).replace(/<[^>]+>/g, ''));

  // 命中分布柱状图
  const chart = env.byId('chart');
  ok(!chart.className.split(' ').includes('hidden'), '有结果时显示命中分布图');
  ok(!env.byId('chartToggle').classList.contains('hidden') && env.byId('chartToggle').getAttribute('aria-expanded') === 'true' && env.byId('chartToggle').textContent === '收起分布',
    '有结果时显示分布开关并同步展开状态');
  const bars = env.byId('chartBody').children;
  ok(bars.length >= 2 && bars.length <= 96, '柱状图按时间分桶（≤96 根）', 'bars=' + bars.length);
  ok(String(env.byId('chartSub').textContent).indexOf('峰值') >= 0, '标注粒度与峰值', env.byId('chartSub').textContent);
  ok(env.byId('chartFrom').textContent.length > 0 && env.byId('chartTo').textContent.length > 0, '显示起止时间', env.byId('chartFrom').textContent + ' ~ ' + env.byId('chartTo').textContent);
  ok(bars.every((b) => String(b.className).indexOf('chart-bar') === 0), '柱子样式正确');
  ok(env.errors.length === 0, 'no uncaught errors', env.errors.join(';') || '-');

  console.log('\n[场景1b] 换成「最近 1 小时」→ 点搜索应用（滚动条回顶）');
  env.byId('logTable').scrollTop = 260;
  const before = env.searchUrls().length;
  const sel = env.byId('spreset'); sel.value = '1h'; sel.fire('change', { target: sel });
  await sleep(250);
  ok(env.searchUrls().length === before, '换预设只改条件，不自动查询');
  ok(env.byId('logTable').scrollTop === 260, '未应用条件时保留滚动位置');
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(250);
  ok(env.searchUrls().length === before + 1, '又发了一次搜索');
  const q2 = env.lastSearch();
  const m2 = (new Date(q1(q2, /[?&]to=([^&]*)/).replace('T', ' ')) - new Date(q1(q2, /[?&]from=([^&]*)/).replace('T', ' '))) / 60000;
  ok(Math.abs(m2 - 60) < 3, '窗口变成 1 小时', m2 + 'min');
  ok(env.byId('results').children.filter((c) => String(c.className).indexOf('row') >= 0).length === 4, '结果仍在');
  ok(env.byId('logTable').scrollTop === 0, '新查询后滚动条回到顶部', 'scrollTop=' + env.byId('logTable').scrollTop);
  ok(esBuilt === 0, '依然没有实时流');
}

/* ---------- 场景 2：查询目标全自动（平铺单文件 / 只剩滚动分片） ---------- */
console.log('\n[场景2] 目标全自动：平铺服务按文件名查，只剩分片时用最新分片（服务端按前缀解析）');
{
  const env = makeSandbox({});
  await sleep(700);
  const flat = env.byId('svcList').children.find((c) => c.dataset.svc === 'file:flat.log');
  ok(!!flat, '服务列表里有平铺单文件服务');
  if (flat) {
    await selectSvc(env, 'file:flat.log');
    ok(q1(env.lastSearch(), /[?&]file=([^&]*)/) === 'flat.log', '平铺服务按 file=flat.log 查');
    ok(!/[?&]files=/.test(env.lastSearch()), '不带 files= 多文件参数');
  }
  const shard = env.byId('svcList').children.find((c) => c.dataset.svc === 'dir:svc-shard');
  ok(!!shard, '有一个只剩滚动分片的服务');
  if (shard) {
    await selectSvc(env, 'dir:svc-shard');
    ok(q1(env.lastSearch(), /[?&]file=([^&]*)/) === 'info.2026-11-19.0.log', '没有核心文件时用最新分片当入口', q1(env.lastSearch(), /[?&]file=([^&]*)/));
  }
  const back = env.byId('svcList').children.find((c) => c.dataset.svc === 'dir:svc-a');
  await selectSvc(env, 'dir:svc-a');
  ok(q1(env.lastSearch(), /[?&]files=([^&]*)/).split(',').filter(Boolean).length === 3, '切回多核心文件服务后查三个文件');
}

/* ---------- 场景 4：详情面板 ---------- */
console.log('\n[场景4] 详情重排后保留全文、事实字段和全部动作');
{
  const env = makeSandbox({});
  await sleep(700);
  const rows = env.byId('results').children.filter((c) => String(c.className).indexOf('row') >= 0);
  ok(rows.length === 4, '有结果行');
  const row = rows[0];
  env.byId('results').fire('click', { target: row });
  ok(env.byId('sideBody').children.length === 0, '点行本身不开详情（sideBody 仍为空）');
  const plus = makeEl('button'); plus.className = 'c-op'; row.appendChild(plus);
  env.byId('results').fire('click', { target: plus });
  ok(!env.byId('side').className.split(' ').includes('hidden'), '点 + 打开详情');
  ok(env.byId('sideTitle').textContent === '日志详情', '详情标题', env.byId('sideTitle').textContent);
  const body = env.byId('sideBody');
  ok(body.children.length >= 4, '详情区块齐全', 'blocks=' + body.children.length);
  const acts = body.children.find((c) => String(c.className).indexOf('actions') >= 0);
  const btns = acts ? acts.children : [];
  const facts = body.children.find(c => c.classList.contains('facts'));
  const message = body.children.find(c => c.children.some(child => child.classList.contains('msg')));
  const raw = body.children.find(c => c.classList.contains('raw-block'));
  ok(body.children[0].classList.contains('dhead') && body.children[1] === acts && body.children[2] === message && body.children.indexOf(facts) > body.children.indexOf(message) && body.lastElementChild === raw,
    '详情先显示级别时间和动作，消息在事实字段前，原始行最后');
  const factValues = Object.fromEntries((facts ? facts.children : []).map(c => [c.children[0].textContent, c.children[1].textContent]));
  ok(factValues.thread === 'main' && factValues.logger === 'demo.Some' && factValues['trace-id'] === 'b4' && factValues.service === 'svc-a' && factValues.source === 'error.log : 21',
    '重排后线程、logger、trace、服务和来源事实仍完整', JSON.stringify(factValues));
  ok(!Object.prototype.hasOwnProperty.call(factValues, 'level') && body.children[0].children[0].textContent === 'ERROR', '级别仅在详情顶部显示一次');
  ok(message.children[1].textContent === 'search hit four' && raw.children[1].textContent === SEARCH_LINES[3].text, '消息和原始行保留完整内容');
  ok(btns.map(b => b.textContent).join(',') === '仅按此线程搜,仅按此 trace-id 搜,查看上下文,复制原文', '详情动作明确说明仅按当前字段搜索');
  const bCopy = btns.find(b => b.textContent === '复制原文'), bCtx = btns.find(b => b.textContent === '查看上下文');
  ok(bCopy && bCtx && bCopy.classList.contains('ghost') && bCtx.classList.contains('ghost'), '上下文与复制保留为辅助动作');
  if (bCopy) {
    const before = env.searchUrls().length;
    bCopy.click();
    await sleep(10);
    ok(env.clip.at(-1) === SEARCH_LINES[3].text && bCopy.textContent === '已复制' && env.searchUrls().length === before, '复制原文写入完整日志且不查询');
  }
  if (bCtx) {
    const before = env.searchUrls().length;
    bCtx.click();
    await sleep(30);
    const url = env.urls.find(u => u.startsWith('/api/context')) || '';
    ok(q1(url, /[?&]service=([^&]*)/) === 'dir:svc-a' && q1(url, /[?&]file=([^&]*)/) === 'error.log' && q1(url, /[?&]line=([^&]*)/) === '21' && q1(url, /[?&]n=([^&]*)/) === '25', '查看上下文按当前服务、文件和行号请求');
    const context = env.byId('sideBody').children.flatMap(c => c.children).filter(c => c.classList.contains('ctx'));
    ok(context.length === 3 && context.map(c => c.children[1].textContent).join(',') === 'a,b,c' && env.searchUrls().length === before, '上下文行完整显示且不重查结果');
  }
  const bThread = btns.find((b) => b.textContent === '仅按此线程搜');
  ok(!!bThread, '保留线程搜索动作');
  if (bThread) {
    env.byId('sq').value = 'old keyword'; env.byId('strace').value = 'old trace';
    const before = env.searchUrls().length;
    bThread.fire('click', { target: bThread });
    await sleep(200);
    ok(env.byId('sthread').value === 'main', '线程回填到搜索框', JSON.stringify(env.byId('sthread').value));
    ok(env.searchUrls().length === before + 1, '并重新查了一次');
    ok(q1(env.lastSearch(), /[?&]thread=([^&]*)/) === 'main' && !q1(env.lastSearch(), /[?&]q=([^&]*)/) && !q1(env.lastSearch(), /[?&]trace=([^&]*)/) && !env.byId('sq').value && !env.byId('strace').value,
      '线程动作清空关键词和 trace，只带当前线程');
    ok(env.byId('side').classList.contains('hidden'), '线程搜索完成后关闭详情');
  }
  const traceRow = env.byId('results').children.find(c => c.classList.contains('row'));
  const traceOp = makeEl('button'); traceOp.className = 'c-op'; traceRow.appendChild(traceOp);
  env.byId('results').fire('click', { target: traceOp });
  const traceActs = env.byId('sideBody').children.find(c => c.classList.contains('actions'));
  const bTrace = traceActs && traceActs.children.find(b => b.textContent === '仅按此 trace-id 搜');
  ok(!!bTrace, '保留 trace-id 搜索动作');
  if (bTrace) {
    env.byId('sq').value = 'old keyword'; env.byId('sthread').value = 'old thread';
    const before = env.searchUrls().length;
    bTrace.click(); await sleep(150);
    ok(env.searchUrls().length === before + 1 && q1(env.lastSearch(), /[?&]trace=([^&]*)/) === 'b4' && !q1(env.lastSearch(), /[?&]q=([^&]*)/) && !q1(env.lastSearch(), /[?&]thread=([^&]*)/) && env.byId('strace').value === 'b4' && !env.byId('sq').value && !env.byId('sthread').value,
      'trace-id 动作清空关键词和线程，只带当前 trace-id');
    ok(env.byId('side').classList.contains('hidden'), 'trace-id 搜索完成后关闭详情');
  }
}

/* ---------- 场景 4.5：LEVEL 多选过滤 ---------- */
console.log('\n[场景4.5] LEVEL 多选：默认全部，取消 INFO 后只查/只显示 ERROR 等');
{
  const env = makeSandbox({});
  await sleep(700);
  const rowsOf = () => env.byId('results').children.filter((c) => String(c.className).indexOf('row') >= 0);
  ok(env.byId('levelLbl').textContent === '全部', '默认不过滤（LEVEL 全部）', env.byId('levelLbl').textContent);
  ok(!/[?&]levels=/.test(env.lastSearch()), '默认请求不带 levels=');
  ok(rowsOf().length === 4, '默认显示全部 4 行', 'rows=' + rowsOf().length);

  const menu = env.byId('levelMenu');
  const boxes = menu.children
    .map((lab) => (lab.children || []).find((c) => c.getAttribute && c.getAttribute('data-lv')))
    .filter(Boolean);
  ok(boxes.length === 6, '菜单里有 6 个级别复选框', boxes.map((b) => b.getAttribute('data-lv')).join(','));
  const infoBox = boxes.find((b) => b.getAttribute('data-lv') === 'INFO');
  const beforeLv = env.searchUrls().length;
  infoBox.checked = false;
  infoBox.fire('change', { target: infoBox });
  await sleep(300);
  ok(env.searchUrls().length === beforeLv, '改级别不自动查', 'urls=' + env.searchUrls().length);
  ok(String(env.byId('smeta').innerHTML).indexOf('点「搜索」') >= 0, '提示条件已变更');
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(400);
  const lv = q1(env.lastSearch(), /[?&]levels=([^&]*)/);
  ok(lv.indexOf('INFO') < 0 && lv.indexOf('ERROR') >= 0, '请求带上 levels= 且不含 INFO', lv);
  ok(env.byId('levelLbl').textContent === '5 项', '按钮上显示已选数量', env.byId('levelLbl').textContent);
  const rows = rowsOf();
  ok(rows.length === 2, 'INFO 行被过滤掉', 'rows=' + rows.length);
  ok(rows.every((r) => String(r.innerHTML).indexOf('lvl-ERROR') >= 0 || String(r.className).indexOf('lvl-ERROR') >= 0), '只剩 ERROR 行');
  ok(String(env.byId('smeta').innerHTML).indexOf('级别：') >= 0, '状态行提示当前级别过滤', String(env.byId('smeta').innerHTML).replace(/<[^>]+>/g, ''));
}

/* ---------- 场景 4.7：服务下拉（搜索框 + 选择）与列名小写 ---------- */
console.log('\n[场景4.7] 服务改成搜索框 + 下拉；列名全小写；没有侧边栏');
{
  const env = makeSandbox({});
  await sleep(700);
  const menu = env.byId('svcMenu');
  ok(menu.className.split(' ').includes('hidden'), '下拉默认收起');
  ok(env.byId('svcName').textContent === '' && env.byId('svcChips').children[0].children[0].textContent === 'svc-a', '单选时按钮不重复显示名字，名字在芯片上');

  const btn = env.byId('svcBtn');
  btn.fire('click', { target: btn, stopPropagation() {} });
  ok(!menu.className.split(' ').includes('hidden'), '点按钮展开下拉');
  const items = () => env.byId('svcList').children.filter((c) => c.dataset.svc);
  ok(items().length === 8, '下拉列出全部服务', 'n=' + items().length);

  const inp = env.byId('svcSearch');
  inp.value = 'flat';
  inp.fire('input', { target: inp });
  ok(items().length === 1 && items()[0].dataset.svc === 'file:flat.log', '输入关键词后只剩匹配项', 'n=' + items().length);
  ok(String(env.byId('svcCount').textContent).indexOf('1 / 8') >= 0, '底部显示过滤后数量', env.byId('svcCount').textContent);

  const flatCb = items()[0].children.find((c) => String(c.className).indexOf('svc-cb') === 0);
  const beforePick = env.searchUrls().length;
  flatCb.fire('click', { target: flatCb, stopPropagation() {} });
  await sleep(300);
  ok(env.searchUrls().length === beforePick, '勾选服务不触发查询');
  ok(!menu.className.split(' ').includes('hidden'), '勾选后下拉不自动收起');
  ok(env.byId('svcChips').children.some((c) => c.children[0].textContent === 'flat.log'), '芯片里出现新勾选的服务');
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(500);
  ok(q1(env.lastSearch(), /[?&]file=([^&]*)/) === 'flat.log', '点搜索才按新服务查');

ok(!/id="sidebar"|class="sidebar"|id="sideBtn"/.test(indexHtml), '页面里没有侧边栏');
  const cardHtml = (indexHtml.match(/<form class="querycard"[\s\S]*?<\/form>/) || [''])[0];
  ok(/id="svcBtn"/.test(cardHtml), '服务选择在查询卡片里');
  ok(/id="svcBtn"[\s\S]*id="rangeSummary"/.test(cardHtml), '服务和时间控件在同一行（服务在前）');
  ok(/id="rangeSummary"[\s\S]*id="sq"/.test(cardHtml), '时间入口行在关键词行之上');
  const timeHtml = (cardHtml.match(/<details[^>]*id="timeDetail"[\s\S]*?<\/details>/) || [''])[0];
  ok(/id="spreset"/.test(timeHtml), '快捷范围位于快捷时间弹层');
  ok(!/<select\b/.test(timeHtml) && /<input\b(?=[^>]*id="spreset")(?=[^>]*type="hidden")/.test(timeHtml), '快捷弹层使用按钮，内部预设值由隐藏字段保存');
  ok(env.timeButtons.map(b => b.getAttribute('data-time-preset')).sort().join(',') === ',15m,1h,3d,6h,7d,today,yday' && env.timeButtons.every(b => b.type === 'button' && b.classList.contains('time-option') && ['true', 'false'].includes(b.getAttribute('aria-pressed'))),
    '页面实际提供八个带按下状态的快捷按钮');
  ok(!/<option[^>]*value="custom"|id="dur(?:Box|Num|Unit|Error)"/.test(indexHtml), '已移除最近 N 选项和配套控件');
  const outsideTimeHtml = cardHtml.replace(timeHtml, '');
  ok(!/id="sfrom"|id="sto"/.test(timeHtml) && /id="sfrom"/.test(outsideTimeHtml) && /id="sto"/.test(outsideTimeHtml),
    '开始和结束时间在弹层外始终显示');
  ok(/id="timeError"/.test(outsideTimeHtml) && /id="sclear"/.test(outsideTimeHtml), '起止错误和清空操作也位于外部时间控件');
  ok(/(id="sq"[\s\S]*id="sreset"[\s\S]*id="sgo")/.test(cardHtml), '重置/搜索按钮在条件行末尾');
  ok(env.byId('sq').getAttribute('aria-label').includes('关键词') && env.byId('sthread').getAttribute('aria-label') === '线程' && /id="levelBtn"[^>]*>级别/.test(cardHtml), '关键词、线程和级别输入使用中文标签');
  ok(indexHtml.indexOf('>logger<') < 0, 'logger 列已移除');
  ok(!/\.thead\{[^}]*text-transform:uppercase/.test(cssText), '表头不再强制大写', 'css');
  ok(/\.thead \[data-col\]\{[^}]*text-align:left/.test(cssText), '表头与正文左对齐');
  // 显示列菜单顺序 = 表头列顺序
  const tm = env.byId('colMenu');
  const colLabels = tm.children.filter((c) => c.tagName === 'LABEL').map((l) => (l.children[1] || {}).textContent);
  ok(colLabels.join(',') === 'timestamp,level,service,source,thread,trace-id,message', '显示列菜单按表头顺序', colLabels.join(','));
  const theadOrder = [...indexHtml.matchAll(/<span class="c-[a-z]+" data-col="[a-z]+"[^>]*>([^<]*)</g)].map((m) => m[1]);
  ok(theadOrder.join(',') === colLabels.join(','), '菜单顺序与页面表头一致', theadOrder.join(','));
}

/* ---------- 场景 4.9：刷新后恢复上次的搜索条件 ---------- */
console.log('\n[场景4.9] 刷新后保留上次的搜索条件（含服务 / 级别 / 时间区间）');
{
  const env1 = makeSandbox({});
  await sleep(700);
  await selectSvc(env1, 'file:flat.log');
  env1.byId('sq').value = 'boom';
  env1.byId('sthread').value = 'main';
  const sel = env1.byId('spreset'); sel.value = '1h'; sel.fire('change', { target: sel });
  await sleep(400);
  const lvMenu = env1.byId('levelMenu');
  const lvBoxes = lvMenu.children.map((lab) => (lab.children || []).find((c) => c.getAttribute && c.getAttribute('data-lv'))).filter(Boolean);
  const infoBox = lvBoxes.find((b) => b.getAttribute('data-lv') === 'INFO');
  infoBox.checked = false;
  infoBox.fire('change', { target: infoBox });
  await sleep(200);
  env1.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(400);

  const savedAll = JSON.parse(env1.store['lb-query'] || 'null');
  const saved = savedAll && savedAll.test;
  ok(saved && saved.svcs && saved.svcs[0] === 'file:flat.log' && saved.sq === 'boom' && saved.thread === 'main'
    && saved.preset === '1h' && saved.levelTouched && saved.levels.indexOf('INFO') < 0,
    '条件写入 localStorage 里"当前环境"那一份', JSON.stringify(savedAll));

  // 用同一份 localStorage 重新起一个沙箱 = 刷新页面
  const env2 = makeSandbox(env1.store);
  await sleep(1000);
  ok(env2.byId('sq').value === 'boom', '关键词恢复', env2.byId('sq').value);
  ok(env2.byId('sthread').value === 'main', '线程恢复', env2.byId('sthread').value);
  ok(env2.byId('spreset').value === '1h', '时间区间恢复', env2.byId('spreset').value);
  ok(pressedPreset(env2).join(',') === '1h', '刷新恢复条件时同步快捷按钮按下状态');
  ok(env2.byId('levelLbl').textContent === '5 项', '级别过滤恢复', env2.byId('levelLbl').textContent);
  ok(env2.byId('svcChips').children[0].children[0].textContent === 'flat.log', '服务恢复（芯片）');
  const q = env2.lastSearch();
  ok(q1(q, /[?&]q=([^&]*)/) === 'boom' && q1(q, /[?&]thread=([^&]*)/) === 'main', '首次查询就用了恢复的条件', q.slice(0, 110));
  ok(q1(q, /[?&]levels=([^&]*)/).indexOf('INFO') < 0, '级别条件一起带上');
  ok(q1(q, /[?&]file=([^&]*)/) === 'flat.log', '查询目标跟着恢复的服务');
  const mins = (new Date(q1(q, /[?&]to=([^&]*)/).replace('T', ' ')) - new Date(q1(q, /[?&]from=([^&]*)/).replace('T', ' '))) / 60000;
  ok(Math.abs(mins - 60) < 3, '相对区间按"现在"重算（1 小时）', mins + 'min');
}

/* ---------- 场景 4.19：每个环境的服务与搜索条件独立缓存 ---------- */
console.log('\n[场景4.19] 每个环境各存一份服务与搜索条件，切换环境互不共享');
{
  const ENVS3 = [
    { id: 'test', label: '测试', type: 'ssh', src: 'dev@h:22', root: '/r' },
    { id: 'pre', label: '预生产', type: 'ssh', src: 'dev@p:22', root: '/p' },
  ];
  const env = makeSandbox({}, { envs: ENVS3 });
  await sleep(700);
  await selectSvc(env, 'dir:svc-b');
  env.byId('sq').value = 'only-test';
  env.byId('sq').fire('input');
  const sel = env.byId('spreset'); sel.value = '1h'; sel.fire('change', { target: sel });
  await sleep(250);

  // 切到预生产：条件与所选服务都不该带过去
  env.byId('envSwitch').children[1].fire('click');
  await sleep(800);
  ok(env.byId('sq').value === '', '预生产不带测试环境的关键词', env.byId('sq').value);
  ok(env.byId('spreset').value === '15m', '预生产从默认的最近 15 分钟开始', env.byId('spreset').value);
  const preChip = env.byId('svcChips').children[0];
  ok(preChip && preChip.children[0].textContent === 'svc-a', '预生产用自己默认的服务（不是测试环境选的 svc-b）', preChip && preChip.children[0].textContent);
  ok(q1(env.lastSearch(), /[?&]env=([^&]*)/) === 'pre' && !/[?&]q=[^&]/.test(env.lastSearch()),
    '预生产按自己的默认条件查询', env.lastSearch().slice(0, 120));

  // 在预生产填自己的条件，再切回测试：两边各归各位
  env.byId('sq').value = 'only-pre';
  env.byId('sq').fire('input');
  await selectSvc(env, 'dir:svc-page');
  env.byId('envSwitch').children[0].fire('click');
  await sleep(800);
  ok(env.byId('sq').value === 'only-test', '切回测试恢复测试环境的关键词', env.byId('sq').value);
  ok(env.byId('spreset').value === '1h', '切回测试恢复测试环境的时间区间', env.byId('spreset').value);
  const testChip = env.byId('svcChips').children[0];
  ok(testChip && testChip.children[0].textContent === 'svc-b', '切回测试恢复测试环境选的服务', testChip && testChip.children[0].textContent);
  const q = env.lastSearch();
  ok(q1(q, /[?&]q=([^&]*)/) === 'only-test' && q1(q, /[?&]env=([^&]*)/) === 'test',
    '测试环境按自己恢复的条件查询', q.slice(0, 120));

  const map = JSON.parse(env.store['lb-query'] || 'null');
  ok(map && map.test && map.pre && map.test.sq === 'only-test' && map.pre.sq === 'only-pre'
    && map.test.svcs[0] === 'dir:svc-b' && map.pre.svcs[0] === 'dir:svc-page',
    'localStorage 里两个环境各有一份完整条件', JSON.stringify(map));
}

/* ---------- 场景 4.10：列宽拖拽手柄 ---------- */
console.log('\n[场景4.10] 表头有列宽拖拽手柄，拖动写入 --w-time 并持久化');
{
  const env = makeSandbox({});
  await sleep(700);
  const cells = env.sandbox.document.querySelectorAll('.thead [data-col]');
  const timeCell = cells.find((c) => c.getAttribute('data-col') === 'time');
  const handle = timeCell && timeCell.children.find((c) => String(c.className).indexOf('col-resize') === 0);
  ok(!!handle, 'timestamp 表头有拖拽手柄');
  if (handle) {
    handle.fire('mousedown', { clientX: 100, preventDefault() {}, stopPropagation() {} });
    (env.docListeners['mousemove'] || []).forEach((f) => f({ clientX: 170 }));
    (env.docListeners['mouseup'] || []).forEach((f) => f({}));
    const w = env.sandbox.document.documentElement.style.getPropertyValue('--w-time');
    ok(/^1\d\dpx$/.test(String(w)), '拖动后写入 --w-time', w);
    ok(String(env.store['lb-colw'] || '').indexOf('"time"') >= 0, '列宽已持久化', env.store['lb-colw']);
  }
ok(/\.col-resize::after\{[^}]*background:var\(--faint\)/.test(cssText), '分隔线用可见的颜色', 'css');
}

/* ---------- 场景 4.10b：旧的 source 列宽作废 ---------- */
/* ---------- 场景 4.10b：含义变过的列，旧宽度作废 ---------- */
console.log('\n[场景4.10b] source/timestamp 的旧列宽自动作废（列含义变了），其它列宽保留');
{
  const env = makeSandbox({ 'lb-colw': JSON.stringify({ src: 230, time: 93, logger: 198, level: 70 }) });
  await sleep(700);
  const saved = JSON.parse(env.store['lb-colw'] || '{}');
  ok(saved.src === undefined && saved.time === undefined && saved.logger === undefined, 'source/timestamp/logger 的旧宽度被清掉', JSON.stringify(saved));
  ok(saved.level === 70, '其它列宽保留', JSON.stringify(saved));
  ok(env.sandbox.document.documentElement.style.getPropertyValue('--w-time') === '', '不再写入 --w-time', 'x');
  ok(/\.c-time\{[^}]*var\(--w-time,180px\)/.test(cssText), '时间列默认 180px（够放年月日+毫秒）', 'css');
  ok(/\.c-src\{[^}]*var\(--w-src,96px\)/.test(cssText), 'source 默认 96px', 'css');
}

/* ---------- 场景 4.11：重置按钮 ---------- */
console.log('\n[场景4.11] 重置：清空所有条件，回到最近 15 分钟');
{
  const env = makeSandbox({});
  await sleep(700);
  env.byId('sq').value = 'boom';
  env.byId('sthread').value = 'main';
  const sel = env.byId('spreset'); sel.value = '6h'; sel.fire('change', { target: sel });
  await sleep(300);
  const infoBox = env.byId('levelMenu').children
    .map((l) => (l.children || []).find((c) => c.getAttribute && c.getAttribute('data-lv') === 'INFO'))
    .filter(Boolean)[0];
  infoBox.checked = false;
  infoBox.fire('change', { target: infoBox });
  await sleep(300);
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(300);
  ok(/[?&]q=boom/.test(env.lastSearch()), '先制造一批过滤条件');

  const rb = env.byId('sreset');
  ok(!!rb, '有「重置」按钮');
  rb.fire('click', { target: rb });
  await sleep(400);
  ok(env.byId('sq').value === '' && env.byId('sthread').value === '', '关键词 / 线程被清空');
  ok(env.byId('spreset').value === '15m', '时间回到「最近 15 分钟」', env.byId('spreset').value);
  ok(pressedPreset(env).join(',') === '15m', '重置条件同步最近 15 分钟按钮');
  ok(env.byId('levelLbl').textContent === '全部', '级别过滤清空', env.byId('levelLbl').textContent);
  const q = env.lastSearch();
  ok(!/[?&]q=/.test(q) && !/[?&]thread=/.test(q) && !/[?&]levels=/.test(q), '新请求不带任何过滤', q.slice(0, 90));
  const mins = (new Date(q1(q, /[?&]to=([^&]*)/).replace('T', ' ')) - new Date(q1(q, /[?&]from=([^&]*)/).replace('T', ' '))) / 60000;
  ok(Math.abs(mins - 15) < 2, '窗口回到 15 分钟', mins + 'min');
}

/* ---------- 场景 4.12：点柱子下钻 / 相对区间随搜索刷新 ---------- */
console.log('\n[场景4.12] 点柱状图一段 → 按该时段查；选相对区间点搜索 → 时间刷新到现在');
{
  const env = makeSandbox({});
  await sleep(700);
  const bars = env.byId('chartBody').children;
  const hitBar = bars.find((b) => String(b.className).indexOf('zero') < 0);
  ok(!!hitBar, '有可点击的柱子');
  if (hitBar) {
    const before = env.searchUrls().length;
    hitBar.fire('click', { target: hitBar });
    await sleep(350);
    ok(env.searchUrls().length === before + 1, '点柱子触发一次查询');
    ok(env.byId('spreset').value === '', '区间切到「自定义」');
    const from = q1(env.lastSearch(), /[?&]from=([^&]*)/);
    const to = q1(env.lastSearch(), /[?&]to=([^&]*)/);
    ok(/T10:01:00$/.test(from) && /T10:01:04$/.test(to), '按该柱子的时间段查', from + ' ~ ' + to);
    ok(env.byId('sfrom').value === from && env.byId('sto').value === to, '输入框同步成该时段');
  }

  // 相对区间：手动把时间框改成旧值，点搜索应刷新到现在
  const sel = env.byId('spreset'); sel.value = '15m';
  env.byId('sfrom').value = '2026-11-20T09:00';
  env.byId('sto').value = '2026-11-20T09:15';
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(350);
  const q = env.lastSearch();
  const from = q1(q, /[?&]from=([^&]*)/);
  const mins = (Date.now() - new Date(from.replace('T', ' ')).getTime()) / 60000;
  ok(Math.abs(mins - 15) < 2, '点搜索把相对区间刷新到现在', from + '（' + Math.round(mins) + ' 分钟前）');
  ok(env.byId('sfrom').value !== '2026-11-20T09:00', '时间输入框也刷新了', env.byId('sfrom').value);
}

/* ---------- 场景 4.13：多选服务 → 并发查 + 合并时间轴 ---------- */
console.log('\n[场景4.13] 勾选两个服务 → 两个请求、合并结果、多出 service 列');
{
  const env = makeSandbox({});
  await sleep(700);
  const items = () => env.byId('svcList').children.filter((c) => c.dataset.svc);
  const cbOf = (id) => {
    const it = items().find((c) => c.dataset.svc === id);
    return it && it.children.find((c) => String(c.className).indexOf('svc-cb') === 0);
  };
  ok(!!cbOf('dir:svc-page'), '每个服务前面有勾选框');

  const before = env.searchUrls().length;
  const cb = cbOf('dir:svc-page');
  cb.fire('click', { target: cb, stopPropagation() {} });
  await sleep(300);
  ok(env.searchUrls().length === before, '勾选不会自动查询（等点搜索）');
ok(env.byId('svcName').textContent === '2 个', '按钮显示已选数量', env.byId('svcName').textContent);
  const chips = env.byId('svcChips').children;
  ok(chips.length === 2, '服务按钮旁显示已选芯片', 'n=' + chips.length);
  ok(chips.map((c) => c.children[0].textContent).join(',') === 'svc-a,svc-page', '芯片是勾选的服务', chips.map((c) => c.children[0].textContent).join(','));
  ok(!!chips[0].children[1] && chips[0].children[1].textContent === '✕', '每个芯片带 × 按钮');

  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(600);
  const reqs = env.searchUrls().slice(before);
  ok(reqs.length === 2, '一个服务一个请求', 'n=' + reqs.length);
  ok(reqs.some((u) => u.indexOf('svc-page') >= 0) && reqs.some((u) => u.indexOf('dir%3Asvc-a') >= 0), '两个服务都查了');
  ok(String(env.byId('results').children.map((c) => c.innerHTML).join('')).indexOf('c-svc') >= 0, '行里带 service 单元格');
  const rows = env.byId('results').children.filter((c) => String(c.className).indexOf('row') >= 0);
  ok(rows.length === 404, '两边结果合并（400 + 4）', 'rows=' + rows.length);
  const svcCells = rows.map((r) => (String(r.innerHTML).match(/class="c-svc"[^>]*>([^<]*)</) || [])[1]).filter(Boolean);
  ok(svcCells.length === rows.length, '每行都有 service 单元格');
  ok(svcCells.indexOf('svc-page') >= 0 && svcCells.indexOf('svc-a') >= 0, '两个服务的行都在', [...new Set(svcCells)].join(','));
  const times = rows.map((r) => (String(r.innerHTML).match(/c-time">(?:<span class="cd">[^<]*<\/span> )?([^<]*)</) || [])[1]).filter(Boolean);
ok(times.every((t, i) => i === 0 || t <= times[i - 1]), '跨服务合并后仍按时间倒序');

  // 点芯片上的 × 移出该服务 → 只改选择、不自动查；点搜索后回到单服务
  const xBtn = chips[1] && chips[1].children[1];
  const beforeX = env.searchUrls().length;
  xBtn.fire('click', { target: xBtn, stopPropagation() {} });
  await sleep(500);
  ok(env.byId('svcChips').children.length === 1, '去掉一个后只剩一个芯片（常驻展示）');
  ok(env.byId('svcName').textContent === '', '按钮回到「服务 ▾」（不再显示名字）');
  ok(env.byId('svcChips').children[0].children[0].textContent === 'svc-a', '芯片显示剩下的服务');
  ok(env.searchUrls().length === beforeX, '去掉服务不自动查');
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(600);
  const rows2 = env.byId('results').children.filter((c) => String(c.className).indexOf('row') >= 0);
  ok(rows2.length === 4, '点搜索后只剩一个服务的结果', 'rows=' + rows2.length);
}

/* ---------- 场景 4.14：服务只能点复选框；单选也能叉掉 ---------- */
console.log('\n[场景4.14] 点服务名不生效；勾选不查询；单选也能用 ✕ 清空');
{
  const env = makeSandbox({});
  await sleep(700);
  const items = () => env.byId('svcList').children.filter((c) => c.dataset.svc);
  const before = env.searchUrls().length;

  // 点服务名（不是复选框）
  const other = items().find((c) => c.dataset.svc === 'dir:svc-page');
  other.fire('click', { target: other, stopPropagation() {} });
  await sleep(300);
  ok(env.searchUrls().length === before, '点服务名不触发查询');
  ok(env.byId('svcChips').children.length === 1, '点服务名不改变选择', 'n=' + env.byId('svcChips').children.length);

  // 单选时芯片带 ✕，点掉 → 清空选择，不自动查
  const chip = env.byId('svcChips').children[0];
  const x = chip.children[1];
  x.fire('click', { target: x, stopPropagation() {} });
  await sleep(400);
  ok(env.byId('svcChips').children.length === 0, '单选也能叉掉（清空选择）');
  ok(env.byId('svcName').textContent === '选择服务', '按钮回到「选择服务」', env.byId('svcName').textContent);
  ok(env.searchUrls().length === before, '叉掉服务不自动查');
  ok(env.byId('results').children[0].children[0].textContent === '先选择服务', '结果区回到占位提示');
  ok(env.byId('sgo').disabled, '没有服务时搜索按钮禁用');
  ok(env.byId('chart').classList.contains('hidden') && env.byId('chartToggle').classList.contains('hidden'), '没有服务时隐藏分布图与开关');

  // 没有选中服务时点搜索 → 不查
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(300);
  ok(env.searchUrls().length === before, '没选服务时点搜索不发请求');
}

/* ---------- 场景 4.15：最多同时勾选 5 个服务 ---------- */
console.log('\n[场景4.15] 勾选上限 = 5');
{
  const env = makeSandbox({});
  await sleep(700);
  const items = () => env.byId('svcList').children.filter((c) => c.dataset.svc);
  const cbOf = (id) => {
    const it = items().find((c) => c.dataset.svc === id);
    return it && it.children.find((c) => String(c.className).indexOf('svc-cb') === 0);
  };
  const ids = ['dir:svc-page', 'dir:svc-shard', 'dir:svc-b', 'dir:svc-c'];
  for (const id of ids) {                       // 已选 svc-a，再勾 4 个 = 5 个
    cbOf(id).fire('click', { target: cbOf(id), stopPropagation() {} });
    await sleep(80);
  }
  ok(env.byId('svcChips').children.length === 5, '可以勾到 5 个', 'n=' + env.byId('svcChips').children.length);
  ok(String(env.byId('svcCount').textContent).indexOf('已选 5 / 最多 5') >= 0, '底部提示已到上限', env.byId('svcCount').textContent);

  // 第 6 个：勾不上，并弹提示
  const before = env.searchUrls().length;
  const sixth = cbOf('file:flat.log');
  ok(String(sixth.className).indexOf('off') >= 0, '到上限后未选中的框标记为不可选');
  sixth.fire('click', { target: sixth, stopPropagation() {} });
  await sleep(200);
  ok(env.byId('svcChips').children.length === 5, '第 6 个勾不上', 'n=' + env.byId('svcChips').children.length);
  ok(String(env.byId('svcCount').textContent).indexOf('最多同时选 5 个服务') >= 0, '下拉底部就地提示', env.byId('svcCount').textContent);
  ok(env.byId('svcCount').className.split(' ').includes('warn'), '提示用警示色');
  ok(env.searchUrls().length === before, '上限拦截不发请求');

  // 叉掉一个后又能勾
  const x = env.byId('svcChips').children[0].children[1];
  x.fire('click', { target: x, stopPropagation() {} });
  await sleep(120);
  const again = cbOf('file:flat.log');
  again.fire('click', { target: again, stopPropagation() {} });
  await sleep(120);
  ok(env.byId('svcChips').children.length === 5, '腾出位置后可以再勾', 'n=' + env.byId('svcChips').children.length);
}

/* ---------- 场景 4.16：没有时间戳的行 = 上一条的续行 ---------- */
console.log('\n[场景4.16] 第三方 SDK 裸打印（无时间戳）并入上一条，不再单独成行');
{
  const env = makeSandbox({});
  await sleep(700);
  await selectSvc(env, 'dir:svc-cont');
  const rows = env.byId('results').children.filter((c) => String(c.className).indexOf('row') >= 0);
  ok(rows.length === 2, '有父条的裸行不再单独成行，孤儿行保留', 'rows=' + rows.length);
  const parentRow = rows.find((r) => String(r.innerHTML).indexOf('parent log') >= 0);
  ok(!!parentRow, '父条目内容在');
  ok(String(parentRow.innerHTML).indexOf('2 行堆栈') >= 0, '两条裸行折叠成续行', String(parentRow.innerHTML).replace(/<[^>]+>/g, ' ').slice(0, 80));
  const orphanRow = rows.find((r) => String(r.innerHTML).indexOf('孤儿续行') >= 0);
  ok(!!orphanRow, '没有父条的裸行仍保留（不吞数据）');
  ok(/<span class="c-time"[^>]*>—<\/span>/.test(String(orphanRow.innerHTML)), '无时间戳的行时间列显示「—」');
  ok(env.byId('chartBody').children.length >= 1, '时间轴柱状图仍有数据');
}

/* ---------- 场景 4.17：部分服务失败要提示 + 深链接随条件查询 ---------- */
console.log('\n[场景4.17] 某个服务查失败时状态行要说出来；URL 参数能直接带条件查询');
{
  // 部分失败
  const env = makeSandbox({});
  await sleep(700);
  const cbOf = (id) => {
    const it = env.byId('svcList').children.find((c) => c.dataset.svc === id);
    return it && it.children.find((c) => String(c.className).indexOf('svc-cb') === 0);
  };
  cbOf('dir:svc-err').fire('click', { stopPropagation() {} });
  await sleep(100);
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(600);
  const meta = String(env.byId('smeta').innerHTML);
  ok(meta.indexOf('查询失败') >= 0, '部分服务失败会在状态行提示', meta.replace(/<[^>]+>/g, ''));
  ok(meta.indexOf('svc-err') >= 0, '提示里带出是哪个服务');
  ok(env.byId('results').children.filter((c) => String(c.className).indexOf('row') >= 0).length > 0, '其它服务的结果照常显示');
}

{
  // 深链接：?svc=...&from=...&to=...&q=...
  const env = makeSandbox({}, { search: '?svc=dir%3Asvc-a&from=2026-11-20T10%3A00&to=2026-11-20T11%3A00&q=boom' });
  await sleep(900);
  ok(env.byId('spreset').value === '', '链接里的时间范围按「自定义」');
  ok(env.byId('sfrom').value === '2026-11-20T10:00' && env.byId('sto').value === '2026-11-20T11:00', '时间被填进输入框', env.byId('sfrom').value + '~' + env.byId('sto').value);
  const q = env.lastSearch();
  ok(q1(q, /[?&]q=([^&]*)/) === 'boom', '关键词来自链接', q.slice(0, 80));
  ok(q1(q, /[?&]from=([^&]*)/) === '2026-11-20T10:00', 'from 来自链接');
  ok(env.byId('svcChips').children.length === 1 && env.byId('svcChips').children[0].children[0].textContent === 'svc-a', '服务来自链接');
}

/* ---------- 场景 4.18：时间框到秒 + 「分享链接」按钮 ---------- */
console.log('\n[场景4.18] 时间精确到秒；「分享链接」生成的条件能被深链接原样还原');
{
  const env = makeSandbox({});
  await sleep(800);
  ok(/T\d{2}:\d{2}:\d{2}$/.test(env.byId('sfrom').value), '时间输入框精确到秒', env.byId('sfrom').value);
  ok(/T\d{2}:\d{2}:\d{2}$/.test(q1(env.lastSearch(), /[?&]from=([^&]*)/)), '请求里的 from 也带秒');

  env.byId('sq').value = 'boom';
  env.byId('sthread').value = 'main';
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(400);

  const btn = env.byId('sShare');
  ok(!!btn, '有条件卡片里有「分享链接」按钮');
  btn.fire('click', { target: btn, preventDefault() {} });
  await sleep(100);
  ok(btn.textContent === '已复制', '点了给反馈', btn.textContent);
  const url = btn.title;
  ok(url.indexOf('svc=') >= 0 && url.indexOf('q=boom') >= 0 && url.indexOf('thread=main') >= 0, '链接里带齐条件', url.slice(0, 90));
  ok(env.clip.length === 1 && env.clip[0] === url, '剪贴板里真的写入这条链接', String(env.clip[0]).slice(0, 60));
  ok(env.sandbox.location.search === '', '只复制链接，不改当前地址栏');

  // 用这个链接重开一个沙箱：条件应该被原样还原
  const env2 = makeSandbox({}, { search: url.slice(url.indexOf('?')) });
  await sleep(900);
  ok(env2.byId('sq').value === 'boom', '链接还原关键词', env2.byId('sq').value);
  ok(env2.byId('sthread').value === 'main', '链接还原线程', env2.byId('sthread').value);
  ok(env2.byId('sfrom').value === env.byId('sfrom').value, '链接还原开始时间（含秒）', env2.byId('sfrom').value);

  // 没有 Clipboard API（http 非 localhost 等不安全上下文）时退回 execCommand
  const env3 = makeSandbox({}, { noClipboard: true });
  await sleep(800);
  const b3 = env3.byId('sShare');
  b3.fire('click', { target: b3, preventDefault() {} });
  await sleep(120);
  ok(env3.execCopies() === 1, '没有 Clipboard API 时退回 execCommand', 'copies=' + env3.execCopies());
  ok(b3.textContent === '已复制', '兜底复制也算成功', b3.textContent);
  ok(b3.title.indexOf('svc=') >= 0, '兜底路径同样给出可分享链接', b3.title.slice(0, 60));
}

/* ---------- 场景 5：满页后点「加载更多」 ---------- */
console.log('\n[场景5] 第一页 400 行封顶 → 底部「加载更多」再取 400');
{
  const env = makeSandbox({});
  await sleep(700);
  const pageSvc = env.byId('svcList').children.find((c) => c.dataset.svc === 'dir:svc-page');
  ok(!!pageSvc, '有分页测试服务');
  await selectSvc(env, 'dir:svc-page');
  await sleep(300);
  const rowsOf = () => env.byId('results').children.filter((c) => String(c.className).indexOf('row') >= 0);
  const timesOf = () => rowsOf().map((c) => (String(c.innerHTML).match(/c-time">(?:<span class="cd">[^<]*<\/span> )?([^<]*)</) || [])[1]);
  const moreOf = () => env.byId('results').children.find((c) => String(c.className).indexOf('more') === 0);
  ok(rowsOf().length === 400, '第一页 400 行封顶', 'rows=' + rowsOf().length);
  let times = timesOf();
  ok(times[0] === '12:06:39.000' && times[times.length - 1] === '12:00:00.000',
    '第一页按时间倒序', times[0] + ' ~ ' + times[times.length - 1]);
  const more = moreOf();
  const loadBtn = more && more.children.find((c) => String(c.textContent).indexOf('加载更多') >= 0);
  ok(!!loadBtn, '底部是「加载更多」按钮', more ? more.children.map((c) => c.textContent).join('') || '(文本)' : '(无)');
  const before = env.searchUrls().length;
  env.byId('logTable').scrollTop = 140;
  env.byId('chartToggle').fire('click');
  ok(env.searchUrls().length === before && env.byId('chart').classList.contains('hidden') && env.byId('chartToggle').getAttribute('aria-expanded') === 'false' && env.byId('chartToggle').textContent === '显示分布',
    '收起分布仅改变显示，不发起查询');
  loadBtn.fire('click', { target: loadBtn });
  await sleep(400);
  ok(env.searchUrls().length === before + 1, '点一次只多发一次请求');
  const cursor = q1(env.lastSearch(), /[?&]to=([^&]*)/);
  ok(/T12:00:00$/.test(cursor), '下一页用最旧一行做上界', cursor);
  ok(rowsOf().length === 403, '追加了更早的 3 行', 'rows=' + rowsOf().length);
  const chartTotal = env.byId('chartBody').children.reduce((n, b) => n + Number((b.title.match(/：(\d+) 行/) || [])[1] || 0), 0);
  ok(env.byId('chart').classList.contains('hidden') && env.byId('chartToggle').getAttribute('aria-expanded') === 'false' && chartTotal === 403,
    '加载更多保留收起偏好，并更新隐藏图表的全部 403 行');
  env.byId('chartToggle').fire('click');
  ok(!env.byId('chart').classList.contains('hidden') && env.byId('chartToggle').getAttribute('aria-expanded') === 'true' && env.byId('chartToggle').textContent === '收起分布' && env.searchUrls().length === before + 1,
    '重新展开显示更新后的分布，不额外查询');
  ok(env.byId('logTable').scrollTop === 140, '加载更多不跳滚动位置', 'scrollTop=' + env.byId('logTable').scrollTop);
  times = timesOf();
  ok(times.every((t, i) => i === 0 || t <= times[i - 1]), '整列表仍然按时间倒序');
  ok(times.slice(-3).join(',') === '11:59:55.000,11:59:52.000,11:59:50.000',
    '更早的 3 行接在最后', times.slice(-3).join(','));
  const more2 = moreOf();
  ok(String(more2.textContent).indexOf('没有更早') >= 0, '到底了：提示「没有更早的日志了」', more2.textContent);
  ok(!more2.children.some((c) => String(c.textContent).indexOf('加载更多') >= 0), '到底后按钮消失');
  const before2 = env.searchUrls().length;
  more2.fire('click', { target: more2 });
  await sleep(200);
  ok(env.searchUrls().length === before2, '到底后不再发请求');
}

console.log('\n[场景5b] 默认收起辅助列，保留主动选择与列宽，服务列跟随已提交的查询');
{
  const env = makeSandbox({ 'lb-hidecols': '{"trace":true}', 'lb-colw-version': '2', 'lb-colw': '{"time":240}' });
  await sleep(150);
  ok(env.byId('viewSearch').classList.contains('hide-trace'), '旧的 trace 隐藏配置仍生效');
  ok(!env.byId('viewSearch').classList.contains('hide-src'), '主动设置过的列配置不被新默认覆盖');
  const reloaded = makeSandbox(env.store);
  await sleep(150);
  ok(reloaded.byId('viewSearch').classList.contains('hide-trace'), '刷新后保留列选择');
  ok(reloaded.sandbox.document.documentElement.style.getPropertyValue('--w-time') === '240px', '迁移后的时间列宽不再每次刷新都被清空');

  const defaults = makeSandbox({ 'lb-hidecols': '{}' });
  await sleep(150);
  ok(defaults.byId('viewSearch').classList.contains('hide-src') && defaults.byId('viewSearch').classList.contains('hide-thread'), '未设置过列的用户采用紧凑默认');
  ok(!defaults.byId('viewSearch').classList.contains('hide-trace'), '默认保留 trace 列');
  ok(defaults.byId('viewSearch').classList.contains('hide-svc'), '单服务结果自动收起 service');
  const svcB = defaults.byId('svcList').children.find(c => c.dataset.svc === 'dir:svc-b');
  const cbB = svcB.children.find(c => String(c.className).indexOf('svc-cb') === 0);
  cbB.fire('click', { target: cbB, stopPropagation() {} });
  ok(defaults.byId('viewSearch').classList.contains('hide-svc'), '未提交的新服务选择不改变旧结果的列布局');
  defaults.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(150);
  ok(!defaults.byId('viewSearch').classList.contains('hide-svc'), '提交多服务查询后显示 service');

  const explicit = makeSandbox({ 'lb-hidecols': '{"src":false,"thread":false,"svc":false}' });
  await sleep(150);
  ok(!explicit.byId('viewSearch').classList.contains('hide-src') && !explicit.byId('viewSearch').classList.contains('hide-thread'), '明确显示辅助列的选择保留');
  ok(!explicit.byId('viewSearch').classList.contains('hide-svc'), '单服务也可明确选择显示 service');
}

console.log('\n[场景5c] 改条件与清空只标记未应用；服务搜索回车勾选且不提交查询');
{
  const env = makeSandbox({});
  await sleep(150);
  const before = env.searchUrls().length;
  env.byId('sq').value = 'boom';
  env.byId('sq').fire('input');
  env.sandbox.document.querySelectorAll('[data-clear]')[0].fire('click', { preventDefault() {} });
  ok(env.byId('sq').value === '' && env.searchUrls().length === before, '清空关键词不自动查询');
  ok(env.byId('queryState').classList.contains('dirty'), '条件未应用状态可见');
  env.byId('svcBtn').fire('click');
  env.byId('svcSearch').value = 'svc-b';
  env.byId('svcSearch').fire('input');
  let prevented = false;
  env.byId('svcSearch').fire('keydown', { key: 'Enter', preventDefault() { prevented = true; } });
  ok(prevented && env.byId('svcChips').children.some(c => c.children[0].textContent === 'svc-b'), '回车勾选匹配服务并阻止表单提交');
  ok(env.searchUrls().length === before, '回车勾选服务不发起查询');
}

console.log('\n[场景5d] 图表下钻后可以返回原来的时间范围');
{
  const env = makeSandbox({}, { search: '?svc=dir:svc-a&from=2026-11-20T10:00:00&to=2026-11-20T11:00:00' });
  await sleep(150);
  const hit = env.byId('chartBody').children.find(b => !b.classList.contains('zero'));
  hit.fire('click');
  await sleep(100);
  ok(!env.byId('chartBack').classList.contains('hidden'), '下钻后显示返回按钮');
  env.byId('chartBack').fire('click');
  await sleep(100);
  ok(q1(env.lastSearch(), /[?&]from=([^&]*)/) === '2026-11-20T10:00:00' && q1(env.lastSearch(), /[?&]to=([^&]*)/) === '2026-11-20T11:00:00', '返回时重查原来的时间窗口');
  ok(env.byId('chartBack').classList.contains('hidden'), '回到原始窗口后隐藏返回按钮');
}

console.log('\n[场景5e] 查询期间改级别不污染已提交的结果，也不重复发送请求');
{
  const env = makeSandbox({}, { searchReply: () => ({ data: { lines: SEARCH_LINES }, delay: 120 }) });
  await sleep(220);
  const before = env.searchUrls().length;
  env.byId('sform').fire('submit', { preventDefault() {} });
  env.byId('sform').fire('submit', { preventDefault() {} });
  ok(env.byId('sgo').disabled, '查询期间搜索按钮禁用');
  ok(env.byId('results').classList.contains('stale'), '查询中旧结果淡出（不闪白）');
  ok(env.byId('results').children.filter(c => c.classList.contains('row')).length === 4, '查询中不清空旧结果');
  const infoBox = env.byId('levelMenu').children.map(l => l.children.find(c => c.getAttribute('data-lv') === 'INFO')).find(Boolean);
  infoBox.checked = false; infoBox.fire('change');
  await sleep(180);
  ok(env.searchUrls().length === before + 1, '重复提交只发送一次查询');
  ok(!env.byId('results').classList.contains('stale'), '查询完成后解除淡出');
  ok(env.byId('results').children.filter(c => c.classList.contains('row')).length === 4, '返回的结果仍按提交时的全部级别显示');
  ok(env.byId('queryState').classList.contains('dirty'), '查询后仍提示新条件未应用');
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(180);
  ok(env.byId('results').children.filter(c => c.classList.contains('row')).length === 2, '再次搜索才应用新的级别');
}

console.log('\n[场景5f] 切换环境后忽略旧环境迟到的查询结果');
{
  const env = makeSandbox({}, {
    envs: [{ id: 'test', label: '测试', src: 'test', root: '/test' }, { id: 'pre', label: '预生产', src: 'pre', root: '/pre' }],
    searchReply: p => ({ data: { lines: SEARCH_LINES.map(l => ({ ...l, text: l.text.replace('search hit', p.get('env') === 'pre' ? 'PRE hit' : 'OLD hit') })) }, delay: p.get('env') === 'pre' ? 5 : 160 }),
  });
  await sleep(230);
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(20);
  env.byId('envSwitch').children[1].fire('click');
  await sleep(230);
  const rows = env.byId('results').children.filter(c => c.classList.contains('row'));
  ok(rows.length === 4 && rows.every(r => r.innerHTML.includes('PRE hit')), '最终结果全部来自新环境');
  ok(q1(env.lastSearch(), /[?&]env=([^&]*)/) === 'pre' && !env.byId('sgo').disabled, '新环境查询完成且按钮恢复');
}

console.log('\n[场景5g] 昨天预设覆盖当天最后一秒');
{
  const env = makeSandbox({});
  await sleep(150);
  env.byId('spreset').value = 'yday';
  env.byId('spreset').fire('change');
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(150);
  const from = q1(env.lastSearch(), /[?&]from=([^&]*)/);
  const to = q1(env.lastSearch(), /[?&]to=([^&]*)/);
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const day = yesterday.getFullYear() + '-' + pad2b(yesterday.getMonth() + 1) + '-' + pad2b(yesterday.getDate());
  ok(from === day + 'T00:00:00', '昨天从零点开始', from);
  ok(to === day + 'T23:59:59', '昨天包含最后一秒', to);
}

console.log('\n[场景5i] 外部起止时间校验覆盖搜索及开放范围');
{
  const env = makeSandbox({});
  await sleep(150);
  const setTimes = (from, to) => {
    env.byId('sfrom').value = from;
    env.byId('sfrom').fire('input');
    env.byId('sto').value = to;
    env.byId('sto').fire('input');
  };
  for (const [from, to, label] of [
    ['2026-12-11T11:00:00', '2026-12-11T10:00:00', '同日结束早于开始'],
    ['2026-12-11T00:00:00', '2026-12-10T23:59:59', '跨日结束早于开始'],
  ]) {
    env.byId('timeDetail').open = false;
    setTimes(from, to);
    ok(!env.byId('timeDetail').open && env.byId('sto').getAttribute('aria-invalid') === 'true' && !!env.byId('timeError').textContent,
      label + '直接提示外部字段且不打开快捷弹层');
    const before = env.searchUrls().length;
    env.byId('sform').fire('submit', { preventDefault() {} });
    await sleep(30);
    ok(env.searchUrls().length === before, label + '时搜索不发请求');
  }
  const start = env.byId('sfrom'), end = env.byId('sto'), error = env.byId('timeError');
  const startField = start.parentNode, endField = end.parentNode;
  ok(error.parentNode === endField && endField.children.indexOf(error) > endField.children.indexOf(end),
    '倒序时间错误显示在结束输入框之后');
  ok(end.getAttribute('aria-describedby') === 'timeError' && start.getAttribute('aria-describedby') !== 'timeError',
    '错误描述只关联无效的结束输入框');
  start.value = ''; start.validity = { badInput: true };
  start.fire('input');
  ok(error.parentNode === startField && startField.children.indexOf(error) > startField.children.indexOf(start) && !endField.children.includes(error),
    '开始时间格式错误移到开始字段且不遗留旧提示');
  ok(start.getAttribute('aria-describedby') === 'timeError' && end.getAttribute('aria-describedby') !== 'timeError',
    '错误描述随开始字段更新');
  start.validity = { badInput: false };
  setTimes('2026-12-11T11:00:00', '2026-12-11T10:00:00');
  ok(error.parentNode === endField && !startField.children.includes(error) && endField.children.filter(c => c === error).length === 1,
    '错误重新归到结束字段且提示节点唯一');
  for (const [from, to, label] of [
    ['2026-12-11T10:00:00', '2026-12-11T10:00:00', '相等时刻'],
    ['2026-12-11T10:00:00', '', '只有开始时间'],
    ['', '2026-12-11T10:00:00', '只有结束时间'],
    ['', '', '不限时间'],
  ]) {
    setTimes(from, to);
    const before = env.searchUrls().length;
    env.byId('sform').fire('submit', { preventDefault() {} });
    await sleep(150);
    ok(env.searchUrls().length === before + 1 && q1(env.lastSearch(), /[?&]from=([^&]*)/) === from && q1(env.lastSearch(), /[?&]to=([^&]*)/) === to,
      label + '继续支持查询');
    ok(!env.byId('timeError').textContent, label + '清除之前的时间错误');
  }
  const state = env.byId('queryState').textContent, before = env.searchUrls().length;
  ok(error.classList.contains('hidden') && start.getAttribute('aria-describedby') !== 'timeError' && end.getAttribute('aria-describedby') !== 'timeError',
    '纠正时间后隐藏提示并清除两个字段的错误描述');
  env.byId('timeDetail').open = true;
  env.docListeners.click.forEach(f => f({ target: end }));
  ok(!env.byId('timeDetail').open && env.byId('queryState').textContent === state && env.searchUrls().length === before,
    '点击外部仅关闭弹层，保持查询状态且不发请求');
  env.byId('timeDetail').open = true;
  env.docListeners.keydown.forEach(f => f({ key: 'Escape' }));
  ok(!env.byId('timeDetail').open && env.byId('queryState').textContent === state && env.searchUrls().length === before,
    'Escape 仅关闭弹层，保持查询状态且不发请求');
}

console.log('\n[场景5j] 旧最近 N 存档按原固定范围恢复');
{
  const from = '2026-11-20T09:00:00', to = '2026-11-20T10:00:00';
  for (const [duration, label] of [
    [{}, '缺少时长的旧存档'],
    [{ durNum: '60', durUnit: 'm' }, '带时长和单位的旧存档'],
  ]) {
    const env = makeSandbox({ 'lb-query': JSON.stringify({ test: { svcs: ['dir:svc-a'], preset: 'custom', from, to, ...duration } }) });
    await sleep(150);
    ok(env.byId('spreset').value === '' && q1(env.lastSearch(), /[?&]from=([^&]*)/) === from && q1(env.lastSearch(), /[?&]to=([^&]*)/) === to,
      label + '按原固定起止时间查询');
    const saved = JSON.parse(env.store['lb-query']).test;
    ok(saved.preset === '' && !Object.prototype.hasOwnProperty.call(saved, 'durNum') && !Object.prototype.hasOwnProperty.call(saved, 'durUnit'),
      label + '保存后移除已删除的时长字段');
    const reloaded = makeSandbox(env.store);
    await sleep(150);
    ok(reloaded.byId('spreset').value === '' && reloaded.searchUrls().length === 1 && q1(reloaded.lastSearch(), /[?&]from=([^&]*)/) === from && q1(reloaded.lastSearch(), /[?&]to=([^&]*)/) === to,
      label + '刷新后继续查询原时间范围');
  }
}

console.log('\n[场景5k] 快捷入口与外部起止时间保持一致');
{
  ok(!/id=["']stimeOk["']/.test(indexHtml), '快捷弹层不再显示完成按钮');
  const clock = Date.parse('2026-12-11T11:30:00');
  const env = makeSandbox({}, { now: clock });
  await sleep(150);
  const presetButton = value => env.timeButtons.find(button => button.getAttribute('data-time-preset') === value);
  ok(/最近\s*15\s*分钟/.test(env.byId('rangeSummary').textContent), '相对时间入口显示当前快捷范围');
  env.byId('timeDetail').open = true;
  const before = env.searchUrls().length;
  presetButton('1h').click();
  ok(!env.byId('timeDetail').open && env.searchUrls().length === before && env.sandbox.document.activeElement === env.byId('rangeSummary'), '点击快捷按钮关闭弹层、返回入口焦点且等待主搜索提交');
  let from = env.byId('sfrom').value, to = env.byId('sto').value;
  ok(/最近\s*1\s*小时/.test(env.byId('rangeSummary').textContent) && new Date(to) - new Date(from) === 60 * 60 * 1000,
    '选择预设同步外部起止时间与快捷入口');
  ok(env.byId('spreset').value === '1h' && pressedPreset(env).join(',') === '1h', '真实点击同步隐藏预设值，只有当前按钮按下');
  env.setNow(clock + 60000);
  env.byId('timeDetail').open = true;
  presetButton('1h').click();
  ok(new Date(env.byId('sfrom').value) - new Date(from) === 60000 && new Date(env.byId('sto').value) - new Date(to) === 60000 && env.searchUrls().length === before && !env.byId('timeDetail').open,
    '再次点击当前预设仍按现在重算时间，关闭弹层且不查询');
  for (const [preset, duration] of [['15m', 15], ['6h', 360], ['3d', 4320], ['7d', 10080]]) {
    env.byId('timeDetail').open = true;
    presetButton(preset).click();
    ok(new Date(env.byId('sto').value) - new Date(env.byId('sfrom').value) === duration * 60000 && pressedPreset(env).join(',') === preset && !env.byId('timeDetail').open && env.searchUrls().length === before,
      '点击 ' + preset + ' 按钮应用正确时长和按下状态，不查询');
  }
  for (const [preset, start, end] of [['today', '2026-12-11T00:00:00', '2026-12-11T11:31:00'], ['yday', '2026-12-10T00:00:00', '2026-12-10T23:59:59']]) {
    presetButton(preset).click();
    ok(env.byId('sfrom').value === start && env.byId('sto').value === end && pressedPreset(env).join(',') === preset && env.searchUrls().length === before,
      '点击 ' + preset + ' 按钮正确应用当天边界和按下状态，不查询');
  }
  const escapeState = env.byId('queryState').textContent;
  env.byId('timeDetail').open = true;
  presetButton('yday').focus();
  env.docListeners.keydown.forEach(f => f({ key: 'Escape' }));
  ok(!env.byId('timeDetail').open && env.sandbox.document.activeElement === env.byId('rangeSummary') && env.byId('queryState').textContent === escapeState && env.searchUrls().length === before,
    '焦点位于快捷按钮时 Escape 关闭弹层并回到入口，不改变查询');
  from = env.byId('sfrom').value; to = env.byId('sto').value;
  env.byId('timeDetail').open = true;
  presetButton('').click();
  ok(!env.byId('timeDetail').open && env.byId('sfrom').value === from && env.byId('sto').value === to && env.searchUrls().length === before,
    '选择指定时间关闭弹层并保留外部起止时间，等待搜索');
  ok(env.byId('spreset').value === '' && pressedPreset(env).length === 1 && pressedPreset(env)[0] === '' && env.sandbox.document.activeElement === env.byId('sfrom'),
    '指定时间按钮同步按下状态并聚焦开始时间');
  presetButton('1h').click();
  env.byId('sfrom').value = '2026-12-11T10:00:00';
  env.byId('sfrom').fire('input');
  env.byId('sto').value = '2026-12-11T11:00:00';
  env.byId('sto').fire('input');
  ok(env.byId('rangeSummary').textContent === '指定时间', '编辑外部时间后快捷入口显示指定时间');
  ok(env.byId('spreset').value === '' && pressedPreset(env).length === 1 && pressedPreset(env)[0] === '', '手动编辑时间取消相对项，同步指定时间按钮');
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(150);
  ok(q1(env.lastSearch(), /[?&]from=([^&]*)/) === env.byId('sfrom').value && q1(env.lastSearch(), /[?&]to=([^&]*)/) === env.byId('sto').value,
    '同日查询参数与外部显示的起止时间完全一致');
  env.byId('sfrom').value = '2026-12-10T23:00:00';
  env.byId('sfrom').fire('input');
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(150);
  ok(q1(env.lastSearch(), /[?&]from=([^&]*)/) === '2026-12-10T23:00:00' && q1(env.lastSearch(), /[?&]to=([^&]*)/) === '2026-12-11T11:00:00' &&
    env.byId('sfrom').value === '2026-12-10T23:00:00' && env.byId('sto').value === '2026-12-11T11:00:00',
    '跨日查询保留外部两端完整日期和时间');
}

console.log('\n[场景5l] SSH 日期范围上限在提交前提示，ES 不套用 SSH 上限');
{
  const env = makeSandbox({}, { envs: [{ id: 'test', label: '测试', src: 'test', root: '/test', maxQueryDays: 16 }] });
  await sleep(150);
  const setTimes = (from, to) => {
    env.byId('sfrom').value = from; env.byId('sfrom').fire('input');
    env.byId('sto').value = to; env.byId('sto').fire('input');
  };
  setTimes('2026-11-01T00:00:00', '2026-11-17T23:59:59');
  const before = env.searchUrls().length;
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(30);
  ok(env.searchUrls().length === before && env.byId('timeError').textContent.includes('16'), '超过 16 个日期时搜索提示且不发请求');
  setTimes('2026-11-01T00:00:00', '2026-11-16T23:59:59');
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(150);
  ok(env.searchUrls().length === before + 1 && !env.byId('timeError').textContent, '恰好 16 个日期允许查询');

  const es = makeSandbox({ 'lb-env': 'prod' }, { envs: [{ id: 'prod', label: '生产', type: 'es', src: 'es', root: '/logs', maxQueryDays: null }] });
  await sleep(150);
  es.byId('sfrom').value = '2026-11-01T00:00:00'; es.byId('sfrom').fire('input');
  es.byId('sto').value = '2026-12-01T23:59:59'; es.byId('sto').fire('input');
  const esBefore = es.searchUrls().length;
  es.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(150);
  ok(es.searchUrls().length === esBefore + 1 && q1(es.lastSearch(), /[?&]env=([^&]*)/) === 'prod' && !es.byId('timeError').textContent,
    'ES 环境允许超过 SSH 上限的日期范围');
}

console.log('\n[场景5m] 勾选按查询隔离，展开和加载更多保留');
{
  const env = makeSandbox({}, { envs: [{ id: 'test', label: '测试', src: 'test', root: '/test' }, { id: 'pre', label: '预生产', src: 'pre', root: '/pre' }] });
  await sleep(150);
  const rows = () => env.byId('results').children.filter(c => c.classList.contains('row'));
  const choose = (row) => {
    const box = makeEl('input'); box.className = 'rowck'; box.checked = true; row.appendChild(box);
    env.byId('results').fire('change', { target: box });
  };
  choose(rows()[0]);
  ok(rows()[0].classList.contains('sel') && env.byId('sExport').textContent.includes('(1)'), '勾选结果行后显示选中状态与导出数量');
  env.byId('sfrom').value = '2026-12-11T11:00:00'; env.byId('sfrom').fire('input');
  env.byId('sto').value = '2026-12-11T10:00:00'; env.byId('sto').fire('input');
  env.byId('sform').fire('submit', { preventDefault() {} });
  ok(rows()[0].classList.contains('sel'), '无效查询未执行时保留原勾选');
  env.byId('spreset').value = '15m'; env.byId('spreset').fire('change');
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(150);
  ok(rows().every(r => !r.classList.contains('sel')) && env.byId('sExport').textContent === '导出', '有效新查询清空旧勾选和导出数量');
  choose(rows()[0]);
  env.byId('envSwitch').children[1].fire('click');
  await sleep(150);
  ok(rows().every(r => !r.classList.contains('sel')) && env.byId('sExport').textContent === '导出', '切换环境后相同日志不会沿用旧勾选');

  const paging = makeSandbox({});
  await sleep(150);
  await selectSvc(paging, 'dir:svc-page');
  const pageRows = () => paging.byId('results').children.filter(c => c.classList.contains('row'));
  const selected = pageRows()[0];
  const box = makeEl('input'); box.className = 'rowck'; box.checked = true; selected.appendChild(box);
  paging.byId('results').fire('change', { target: box });
  const fold = makeEl('button'); fold.className = 'fold'; fold.setAttribute('data-k', 'msg'); selected.appendChild(fold);
  paging.byId('results').fire('click', { target: fold });
  ok(pageRows()[0].classList.contains('sel'), '展开消息重新渲染仍保留勾选');
  const more = paging.byId('results').children.find(c => c.classList.contains('more'));
  more.children[0].fire('click');
  await sleep(150);
  ok(pageRows().length === 403 && pageRows().filter(r => r.classList.contains('sel')).length === 1 && paging.byId('sExport').textContent.includes('(1)'),
    '加载更多追加结果后保留原来的一条勾选');
}

console.log('\n[场景5n] 查询关键词按字面高亮，日志中的 HTML 安全转义');
{
  const message = 'before <img src=x onerror="alert(1)"> A&B a+b axb a+b';
  const env = makeSandbox({}, { searchReply: () => ({ data: { lines: [{ file: 'info.log', line: 10, text: line('10:00:00.000', 'INFO', 'literal', message) }] }, delay: 5 }) });
  await sleep(150);
  const rows = () => env.byId('results').children.filter(c => c.classList.contains('row'));
  env.byId('sq').value = 'a+b'; env.byId('sq').fire('input');
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(150);
  const html = rows()[0].innerHTML;
  ok((html.match(/<mark>a\+b<\/mark>/g) || []).length === 2 && !html.includes('<mark>axb</mark>'), '正则元字符按字面匹配，重复命中都高亮');
  ok(!html.includes('<img') && html.includes('&lt;img') && html.includes('A&amp;B'), '日志 HTML 标签和特殊字符经过转义');
  env.byId('sq').value = 'axb'; env.byId('sq').fire('input');
  ok(rows()[0].innerHTML === html, '未提交的新关键词不改变旧结果高亮');
  env.byId('sq').value = 'absent'; env.byId('sq').fire('input');
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(150);
  ok(!rows()[0].innerHTML.includes('<mark>') && rows()[0].innerHTML.includes('a+b axb a+b'), '没有匹配时保留完整原消息且不添加高亮');
  env.byId('sq').value = '<img src=x onerror="alert(1)">'; env.byId('sq').fire('input');
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(150);
  const highlightedHtml = rows()[0].innerHTML;
  ok(highlightedHtml.includes('<mark>&lt;img') && !highlightedHtml.includes('<img'), '关键词本身包含 HTML 时高亮内容也安全转义');
}

console.log('\n[场景5o] 长消息预览定位命中，展开和详情保留全文');
{
  const prefix = 'start '.repeat(220);
  const message = prefix + 'needle near the tail <svg onload="alert(1)"> ' + 'suffix '.repeat(30);
  const env = makeSandbox({}, { search: '?svc=dir:svc-a&q=needle', searchReply: () => ({ data: { lines: [{ file: 'info.log', line: 10, text: line('10:00:00.000', 'INFO', 'long', message) }] }, delay: 5 }) });
  await sleep(150);
  const rows = () => env.byId('results').children.filter(c => c.classList.contains('row'));
  const body = (html) => (html.match(/<span[^>]*class="msg-body[^\"]*"[^>]*>([\s\S]*?)<\/span>/) || [])[1] || '';
  const preview = body(rows()[0].innerHTML);
  ok(preview.startsWith('… ') && preview.includes('<mark>needle</mark>') && !preview.includes('start '.repeat(100)), '预览从命中附近开始并标明省略的前文');
  const toggle = makeEl('button'); toggle.className = 'fold'; toggle.setAttribute('data-k', 'msg'); rows()[0].appendChild(toggle);
  env.byId('results').fire('click', { target: toggle });
  const expanded = body(rows()[0].innerHTML);
  ok(expanded.startsWith(prefix) && expanded.includes('<mark>needle</mark>') && expanded.includes('&lt;svg'), '展开后恢复完整前文并保持高亮和转义');
  const op = makeEl('button'); op.className = 'c-op'; rows()[0].appendChild(op);
  env.byId('results').fire('click', { target: op });
  const detail = env.byId('sideBody').children.flatMap(c => c.children).find(c => c.classList.contains('msg'));
  ok(detail && detail.textContent === message, '详情中的完整消息没有被预览截掉');
}

console.log('\n[场景5p] 查询中改关键词和加载更多都使用提交时的高亮快照');
{
  const env = makeSandbox({}, { searchReply: p => {
    const older = /T10:00:00$/.test(p.get('to') || '');
    return { data: { lines: [{ file: 'info.log', line: older ? 9 : 10, text: line(older ? '09:59:00.000' : '10:00:00.000', 'INFO', older ? 'older' : 'first', 'needle ' + (older ? 'older' : 'first') + ' message') }], truncated: !older }, delay: 80 };
  } });
  await sleep(220);
  env.byId('sq').value = 'needle'; env.byId('sq').fire('input');
  env.byId('sform').fire('submit', { preventDefault() {} });
  env.byId('sq').value = 'changed'; env.byId('sq').fire('input');
  await sleep(150);
  const rows = () => env.byId('results').children.filter(c => c.classList.contains('row'));
  ok(rows().length === 1 && rows()[0].innerHTML.includes('<mark>needle</mark>'), '查询中编辑关键词不会污染返回结果的高亮');
  const more = env.byId('results').children.find(c => c.classList.contains('more'));
  more.children[0].fire('click');
  await sleep(150);
  ok(q1(env.lastSearch(), /[?&]q=([^&]*)/) === 'needle', '加载更多继续按已提交关键词查询');
  ok(rows().length === 2 && rows().every(r => r.innerHTML.includes('<mark>needle</mark>')), '追加结果重绘仍按已提交关键词高亮');
}

console.log('\n[场景5q] 结果操作区与分布开关，新查询和换环境保留收起偏好');
{
  const formHtml = (indexHtml.match(/<form\b[^>]*id="sform"[\s\S]*?<\/form>/) || [''])[0];
  const metaStart = indexHtml.indexOf('<div class="meta">');
  let metaEnd = metaStart, depth = 0;
  for (const tag of indexHtml.slice(metaStart).matchAll(/<\/?div\b[^>]*>/g)) {
    depth += tag[0].startsWith('</') ? -1 : 1;
    if (!depth) { metaEnd = metaStart + tag.index + tag[0].length; break; }
  }
  const metaHtml = indexHtml.slice(metaStart, metaEnd);
  ok(!/id="sExport"|id="exportConfirm"/.test(formHtml) && /class="result-actions"[\s\S]*id="sExport"[\s\S]*id="exportConfirm"/.test(metaHtml),
    '导出与确认弹层一起位于结果 meta 的操作区');
  ok(/id="exportFeedback"/.test(metaHtml) && !/id="exportFeedback"/.test(formHtml), '导出反馈位于结果 meta 中');
  ok(/id="sShare"[\s\S]*id="sreset"[\s\S]*id="sgo"/.test(formHtml), '查询表单保留分享、重置与搜索');
  const toggleHtml = (indexHtml.match(/<button\b[^>]*id="chartToggle"[^>]*>/) || [''])[0];
  ok(/type="button"/.test(toggleHtml) && /aria-controls="chart"/.test(toggleHtml) && /aria-expanded="true"/.test(toggleHtml) && /class="[^"]*\bhidden\b/.test(toggleHtml),
    '分布开关具有按钮类型、关联图表和初始隐藏的展开状态');

  const env = makeSandbox({}, {
    envs: [{ id: 'test', label: '测试', src: 'test', root: '/test' }, { id: 'pre', label: '预生产', src: 'pre', root: '/pre' }],
    searchReply: p => ({ data: p.get('q') === 'failed' ? { error: '模拟：查询失败', lines: [] } : { lines: p.get('q') === 'empty' ? [] : p.get('q') === 'fresh' ? [
      { file: 'info.log', line: 90, text: line('11:00:00.000', 'INFO', 'fresh', 'new query result') },
    ] : SEARCH_LINES }, delay: 5 }),
  });
  await sleep(150);
  const beforeExport = env.searchUrls().length;
  env.byId('sExport').fire('click', { shiftKey: false });
  ok(!env.byId('exportConfirm').classList.contains('hidden') && env.byId('exportConfirm').innerHTML.includes('导出确认') && env.searchUrls().length === beforeExport,
    '移动后的导出按钮仍打开确认弹层且不查询');
  env.byId('expNo').fire('click');
  ok(env.byId('exportConfirm').classList.contains('hidden'), '取消导出仍关闭确认弹层');

  const toggle = env.byId('chartToggle'), chart = env.byId('chart');
  const saved = JSON.stringify(env.store);
  toggle.fire('click');
  ok(JSON.stringify(env.store) === saved, '分布展开偏好仅留在当前会话，不写入存档');
  env.byId('sq').value = 'fresh'; env.byId('sq').fire('input');
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(150);
  ok(chart.classList.contains('hidden') && !toggle.classList.contains('hidden') && toggle.getAttribute('aria-expanded') === 'false' && env.byId('chartTo').textContent === '11:00:00',
    '新查询保留收起偏好，并更新隐藏图表的时间范围');
  env.byId('envSwitch').children[1].fire('click');
  await sleep(150);
  ok(chart.classList.contains('hidden') && !toggle.classList.contains('hidden') && toggle.getAttribute('aria-expanded') === 'false' && env.byId('chartTo').textContent === '10:06:00',
    '换环境保留收起偏好，分布数据随新环境查询更新');
  env.byId('sq').value = 'empty'; env.byId('sq').fire('input');
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(150);
  ok(chart.classList.contains('hidden') && toggle.classList.contains('hidden') && env.byId('chartBody').children.length === 0,
    '无结果时隐藏分布图与开关，并清除旧柱子');
  env.byId('sq').value = 'fresh'; env.byId('sq').fire('input');
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(150);
  ok(chart.classList.contains('hidden') && !toggle.classList.contains('hidden') && toggle.getAttribute('aria-expanded') === 'false',
    '重新有结果时继续采用收起偏好');
  const beforeExpand = env.searchUrls().length;
  toggle.fire('click');
  ok(!chart.classList.contains('hidden') && toggle.getAttribute('aria-expanded') === 'true' && toggle.textContent === '收起分布' && env.byId('chartTo').textContent === '11:00:00' && env.searchUrls().length === beforeExpand,
    '再次展开显示当前查询分布并同步状态，不额外查询');
  env.byId('sq').value = 'failed'; env.byId('sq').fire('input');
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(150);
  ok(chart.classList.contains('hidden') && toggle.classList.contains('hidden') && env.byId('queryState').classList.contains('error'),
    '展开图表后查询全部失败，隐藏旧分布与开关并显示错误状态');
  env.byId('sq').value = 'fresh'; env.byId('sq').fire('input');
  env.byId('sform').fire('submit', { preventDefault() {} });
  await sleep(150);
  ok(!chart.classList.contains('hidden') && !toggle.classList.contains('hidden') && toggle.getAttribute('aria-expanded') === 'true' && !env.byId('queryState').classList.contains('error'),
    '失败后成功查询恢复图表和开关，并保留展开偏好');
}

console.log('\n[场景5r] 导出和数据源反馈独立于查询状态，重复操作重新计时');
{
  const headerHtml = (indexHtml.match(/<header\b[\s\S]*?<\/header>/) || [''])[0];
  ok(/class="status"[\s\S]*id="sourceCopy"[\s\S]*id="sourceFeedback"/.test(headerHtml), '数据源复制和独立反馈位于顶部状态区');
  const env = makeSandbox({}, { feedbackClock: true });
  await sleep(150);
  ok(['exportFeedback', 'sourceFeedback'].every(id => env.byId(id).tagName === 'SPAN' && env.byId(id).getAttribute('role') === 'status' && env.byId(id).classList.contains('action-feedback') && env.byId(id).classList.contains('hidden')),
    '两处反馈使用初始隐藏的独立状态提示');
  ok(env.byId('sourceCopy').tagName === 'BUTTON' && env.byId('sourceCopy').type === 'button' && !!env.byId('sourceCopy').getAttribute('aria-label'), '数据源复制使用有名称的原生按钮');
  env.byId('sq').value = 'pending keyword'; env.byId('sq').fire('input');
  const querySnapshot = () => JSON.stringify([env.byId('queryState').className, env.byId('queryState').textContent, env.searchUrls().length]);
  const state = querySnapshot();
  env.byId('sExport').fire('click', { shiftKey: false });
  env.byId('expOk').click();
  ok(env.downloads.length === 1 && /\.xls$/.test(env.downloads[0].name) && env.byId('exportConfirm').classList.contains('hidden'), '确认后生成一次 Excel 下载并关闭弹层');
  const excel = env.downloads.length ? await env.downloads[0].blob.text() : '';
  ok((excel.match(/<Row>/g) || []).length === 5 && SEARCH_LINES.every(entry => excel.includes(entry.text)) && excel.includes('ss:WrapText="1"'), 'Excel 下载保留全部四行日志全文和换行格式');
  ok(env.byId('exportFeedback').classList.contains('success') && env.byId('exportFeedback').textContent.includes('4 行') && querySnapshot() === state,
    '导出成功只显示独立成功反馈，保留未应用查询状态且不查询');
  env.byId('sourceCopy').click(); await sleep(10);
  ok(env.clip.at(-1) === (env.byId('sourceCopy').title || env.byId('src').textContent) && !!env.clip.at(-1) && env.byId('sourceFeedback').classList.contains('success') && env.byId('sourceFeedback').textContent === '数据源已复制' && querySnapshot() === state,
    '数据源复制写入当前来源并单独提示，保留查询状态');
  env.advanceFeedback(1000);
  env.byId('sourceCopy').click(); await sleep(10);
  env.advanceFeedback(1000);
  ok(env.byId('exportFeedback').classList.contains('hidden') && !env.byId('exportFeedback').textContent && !env.byId('sourceFeedback').classList.contains('hidden') && env.byId('sourceFeedback').textContent === '数据源已复制',
    '旧导出提示按时清除，第二次复制不被第一次复制的计时器提前清除');
  env.advanceFeedback(999);
  ok(!env.byId('sourceFeedback').classList.contains('hidden'), '重复复制的新反馈保留满两秒');
  env.advanceFeedback(1);
  ok(env.byId('sourceFeedback').classList.contains('hidden') && !env.byId('sourceFeedback').textContent && querySnapshot() === state, '反馈到期清除内容与状态，不影响查询状态');

  const selected = makeSandbox({}, { feedbackClock: true });
  await sleep(150);
  const row = selected.byId('results').children.filter(c => c.classList.contains('row'))[1];
  const box = makeEl('input'); box.className = 'rowck'; box.checked = true; row.appendChild(box);
  selected.byId('results').fire('change', { target: box });
  const selectedState = JSON.stringify([selected.byId('queryState').className, selected.byId('queryState').textContent, selected.searchUrls().length]);
  selected.byId('sExport').fire('click', { shiftKey: true });
  selected.byId('expOk').click();
  const csv = selected.downloads.length ? await selected.downloads[0].blob.text() : '';
  ok(selected.downloads.length === 1 && /\.csv$/.test(selected.downloads[0].name) && csv.split('\r\n').length === 2 && csv.includes(SEARCH_LINES[1].text) && !csv.includes(SEARCH_LINES[3].text), 'Shift 导出 CSV 只包含勾选的一行全文');
  ok(row.classList.contains('sel') && selected.byId('sExport').textContent.includes('(1)') && selected.byId('exportFeedback').classList.contains('success') && selected.byId('exportFeedback').textContent.includes('（勾选）') && JSON.stringify([selected.byId('queryState').className, selected.byId('queryState').textContent, selected.searchUrls().length]) === selectedState,
    '选中导出保留勾选数量和查询状态，反馈说明导出范围');

  const empty = makeSandbox({}, { feedbackClock: true, searchReply: () => ({ data: { lines: [] }, delay: 5 }) });
  await sleep(150);
  const emptyState = JSON.stringify([empty.byId('queryState').className, empty.byId('queryState').textContent, empty.searchUrls().length]);
  empty.byId('sExport').fire('click', { shiftKey: false });
  ok(!empty.downloads.length && empty.byId('exportConfirm').classList.contains('hidden') && empty.byId('exportFeedback').classList.contains('warning') && empty.byId('exportFeedback').textContent === '没有可导出的日志' && JSON.stringify([empty.byId('queryState').className, empty.byId('queryState').textContent, empty.searchUrls().length]) === emptyState,
    '空导出显示独立警告，不下载、不打开确认弹层、不修改空查询状态');
  empty.advanceFeedback(1000);
  empty.byId('sExport').fire('click', { shiftKey: true });
  empty.advanceFeedback(1000);
  ok(empty.byId('exportFeedback').classList.contains('warning') && !empty.byId('exportFeedback').classList.contains('hidden'), '再次空导出更新警告计时，旧计时器不会提前清除');
  empty.advanceFeedback(1000);
  ok(empty.byId('exportFeedback').classList.contains('hidden') && !empty.byId('exportFeedback').textContent, '空导出警告两秒后清除');

  const failed = makeSandbox({}, { copyFailure: true, feedbackClock: true, searchReply: () => ({ data: { error: '模拟：查询失败', lines: [] }, delay: 5 }) });
  await sleep(150);
  const failedState = JSON.stringify([failed.byId('queryState').className, failed.byId('queryState').textContent, failed.searchUrls().length]);
  failed.byId('sourceCopy').click(); await sleep(10);
  ok(failed.execCopies() === 1 && !failed.clip.length && failed.byId('sourceFeedback').classList.contains('error') && failed.byId('sourceFeedback').textContent === '复制失败' && JSON.stringify([failed.byId('queryState').className, failed.byId('queryState').textContent, failed.searchUrls().length]) === failedState,
    'Clipboard 与兼容复制均失败时独立提示错误，保留查询失败状态');
  failed.advanceFeedback(2000);
  ok(failed.byId('sourceFeedback').classList.contains('hidden') && !failed.byId('sourceFeedback').textContent && failed.byId('queryState').classList.contains('error'), '复制失败提示到期清除，查询错误仍可见');
}

/* ---------- 场景 7：生产环境（ES） ---------- */
console.log('\n[场景7] 生产环境（ES）：没有行号、服务端并好的堆栈、search_after 翻页');
{
  const ES_ENVS = [
    { id: 'test', label: '测试', type: 'ssh', src: 'dev@h:22', root: '/r' },
    { id: 'prod', label: '生产', type: 'es', src: 'kibana.example.com · log*', root: '/data/logs' },
  ];
  const seen = [];
  const hit1 = { file: 'error.log', line: 0, id: 'e1', ts: Date.parse('2026-11-23T08:00:05.000Z'), day: '2026-11-23', text: line('16:00:05.000', 'ERROR', 'c1', 'boom'), cont: ['\tat a.B.c(B.java:1)', '\tat d.E.f(E.java:2)'] };
  const hit2 = { file: 'info.log', line: 0, id: 'i1', ts: Date.parse('2026-11-23T08:00:06.000Z'), day: '2026-11-23', text: line('16:00:06.000', 'INFO', 'c1', 'ok'), cont: [] };
  const hit3 = { file: 'info.log', line: 0, id: 'i0', ts: Date.parse('2026-11-23T08:00:00.000Z'), day: '2026-11-23', text: line('16:00:00.000', 'INFO', 'c1', 'older'), cont: [] };
  const env = makeSandbox({ 'lb-env': 'prod', 'lb-query': JSON.stringify({ svcs: ['dir:es-svc'] }) }, {
    envs: ES_ENVS,
    searchReply(p) {
      seen.push(p.toString());
      if (p.get('after')) return { data: { lines: [hit3], truncated: false, after: 'A2', dayExact: true }, delay: 5 };
      return { data: { lines: [hit1, hit2], truncated: true, after: 'A1', dayExact: true }, delay: 5 };
    },
  });
  await sleep(260);
  ok(seen.length >= 1 && /(^|[?&])env=prod/.test(seen[0]), '生产环境查询带 env=prod', seen[0] || '');
  const migrated = JSON.parse(env.store['lb-query'] || 'null');
  ok(migrated && migrated.prod && migrated.prod.svcs[0] === 'dir:es-svc', '旧版单份存档自动迁移到当前环境', JSON.stringify(migrated));
  const rowsOf = () => env.byId('results').children.filter((c) => String(c.className).indexOf('row') >= 0);
  ok(rowsOf().length === 2, '两条 ES 行都渲染', 'rows=' + rowsOf().length);
  const errRow = rowsOf().map((r) => String(r.innerHTML)).find((h) => h.indexOf('ERROR') >= 0) || '';
  ok(/2 行堆栈/.test(errRow), '服务端并好的堆栈折叠成「2 行堆栈」', errRow.slice(0, 140));
  ok(errRow.indexOf('>error<') >= 0 && errRow.indexOf('error:0') < 0 && errRow.indexOf('error.log:0') < 0, '没有行号时来源列只显示文件名', errRow.slice(0, 160));
  const more = env.byId('results').children.find((c) => String(c.className).indexOf('more') === 0);
  const btn = more && more.children.find((c) => String(c.textContent).indexOf('加载更多') >= 0);
  ok(!!btn, '还有更早的：显示加载更多');
  const before = env.searchUrls().length;
  btn.fire('click', { target: btn });
  await sleep(200);
  ok(env.searchUrls().length === before + 1, '点一次只发一次请求');
  ok(/[?&]after=A1/.test(env.lastSearch()), '翻页带 search_after 游标', env.lastSearch());
  ok(rowsOf().length === 3, '追加了更早的一条', 'rows=' + rowsOf().length);
  env.byId('sShare').fire('click', { preventDefault() {} });
  await sleep(30);
  ok(/[?&]env=prod/.test(String(env.byId('sShare').title || '')), '分享链接带当前环境', String(env.byId('sShare').title || ''));
}

/* ---------- 场景 6：静态检查（实时代码是否真的删干净） ---------- */
console.log('\n[场景6] 静态检查：实时流代码已从前后端移除');
{
  ok(!/EventSource/.test(code), 'app.js 里没有 EventSource');
  ok(!/\/api\/stream/.test(code), 'app.js 里没有 /api/stream');
  ok(!/viewLive|mergeMode|TABS_ON|applyTabLayout|detachLive/.test(code), 'app.js 里没有实时视图/合并/tab 残留');
  ok(!/\/api\/stream/.test(serverCode), 'server.mjs 里没有 /api/stream 路由');
  ok(!/streamLog|activeStreams|maxStreams/.test(serverCode), 'server.mjs 里没有流式实现');
  ok(/\/api\/search/.test(code) && /\/api\/search/.test(serverCode), '搜索接口两边都在');
  ok(!/fileList|fileSection|fileAll|fileFilter/.test(indexHtml), '页面里没有文件列表');
  ok(!/metaFileS|mf-name|m-file/.test(indexHtml), '面包屑（服务/文件）已移除');
  ok(!/addEventListener\('scroll'/.test(code), '没有滚动自动加载，只有「加载更多」按钮触发');
  ok(!/fileList|renderFiles|setTarget/.test(code), 'app.js 里没有文件列表代码');
}

console.log(fails.length ? '\nFAILED: ' + fails.join(' | ') : '\nALL PASS');
process.exit(fails.length ? 1 : 0);
