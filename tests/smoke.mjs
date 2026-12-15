// 冒烟测试: 验证服务 / 文件列表 / 搜索 / 上下文接口（实时流已移除）
const BASE = 'http://127.0.0.1:7801';
const j = async (p) => (await fetch(BASE + p)).json();

const svc = (await j('/api/services')).items || [];
console.log('services:', svc.length, '| first:', svc.slice(0, 3).map((s) => s.name).join(', '));

const dir = svc.find((s) => s.kind === 'dir') || svc[0];
const files = (await j('/api/files?service=' + encodeURIComponent(dir.id))).items || [];
console.log('files(' + dir.name + '):', files.length, '|', files.slice(0, 6).map((f) => f.name + (f.live ? '(LIVE)' : '')).join(', '));

// 最近 15 分钟、三个核心文件（就是前端打开时自动发的那个查询）
const now = new Date();
const p = (n) => (n < 10 ? '0' : '') + n;
const fmt = (d) => d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes());
const core = ['info.log', 'error.log', 'debug.log'].filter((n) => files.some((f) => f.name === n));
const q1 = await j('/api/search?env=test&service=' + encodeURIComponent(dir.id) +
  (core.length >= 2 ? '&files=' + core.join(',') : '&file=' + encodeURIComponent((files[0] || {}).name || '')) +
  '&from=' + fmt(new Date(now.getTime() - 15 * 60000)) + '&to=' + fmt(now) + '&max=50');
console.log('最近15分钟:', (q1.lines || []).length, '行 | dayExact =', q1.dayExact, '|', q1.error || 'ok');
if ((q1.lines || []).length) console.log('  first:', q1.lines[0].file + ':' + q1.lines[0].line, q1.lines[0].text.slice(0, 100));

// 半截堆栈检测：没有时间戳的续行，其同文件父条目（行号更小的最近一条）必须在本次结果里。
// 服务端按条目边界截断，所以这里正常应该是 0；>0 说明又出现了「只有堆栈、没有异常头」的孤儿行。
const ENT = (t) => /^\d\d:\d\d:\d\d[.,]/.test(t);
const byFile = {};
(q1.lines || []).forEach((r) => { if (ENT(r.text)) (byFile[r.file] = byFile[r.file] || []).push(r.line); });
const orphans = (q1.lines || []).filter((r) => {
  if (ENT(r.text)) return false;
  const list = byFile[r.file] || [];
  return !list.some((x) => x < r.line);
});
console.log('孤儿续行:', orphans.length, orphans.length ? '(⚠ 服务端未按条目边界截断？)' : '(没有半截堆栈)');
if (orphans.length) console.log('  e.g.', orphans.slice(0, 3).map((r) => r.file + ':' + r.line).join(' , '));

// 最新条目丢堆栈检测：结果里最新那条日志，如果它在文件里后面还跟着续行（用 context 看 line+1），
// 那么结果里必须也带上那个续行。以前反向扫描时「窗口内最新条目」的堆栈会因为还没见到父条目被整段丢掉。
const newest = (q1.lines || []).filter((r) => ENT(r.text)).sort((a, b) => b.line - a.line)[0];
if (newest) {
  const ctx = await j('/api/context?env=test&service=' + encodeURIComponent(dir.id) +
    '&file=' + encodeURIComponent(newest.file) + '&line=' + newest.line + '&n=5');
  const next = (ctx.lines || []).find((x) => x.no === newest.line + 1 || x.line === newest.line + 1);
  const nextText = next && (next.text !== undefined ? next.text : next);
  if (next && !ENT(String(nextText))) {
    const got = (q1.lines || []).some((r) => r.file === newest.file && r.line === newest.line + 1);
    console.log('最新条目续行:', got ? '保留 ✓' : '丢失 ✗ (反向扫描把最新条目的堆栈吃掉了)');
  }
}

// 关键词搜索 + 上下文
const target = (q1.lines && q1.lines[0]) || null;
if (target) {
  const kw = (target.text.match(/[A-Za-z]{4,}/) || [])[0];
  if (kw) {
    const q2 = await j('/api/search?env=test&service=' + encodeURIComponent(dir.id) + '&file=' + encodeURIComponent(target.file) + '&q=' + encodeURIComponent(kw) + '&max=3');
    console.log('关键词 ' + kw + ':', (q2.lines || []).length, '行');
  }
  const c = await j('/api/context?env=test&service=' + encodeURIComponent(dir.id) + '&file=' + encodeURIComponent(target.file) + '&line=' + target.line + '&n=2');
  console.log('context:', (c.lines || []).length, '行, from', c.from, 'to', c.to);
}

// 平铺单文件服务（预生产）
const flat = svc.find((s) => s.kind === 'file');
if (flat) {
  const f2 = await j('/api/files?env=pre&service=' + encodeURIComponent(flat.id));
  console.log('预生产平铺文件:', ((f2.items || [])[0] || {}).name, '| size', ((f2.items || [])[0] || {}).size);
}