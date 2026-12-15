(function () {
  'use strict';

  var $ = function (s) { return document.querySelector(s); };
  function el(tag, cls, txt) {
    var d = document.createElement(tag);
    if (cls) d.className = cls;
    if (txt != null) d.textContent = txt;
    return d;
  }
  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c];
    });
  }
  var HEAD = /^(\d{2}:\d{2}:\d{2}[.,]\d{3})\s+\[([^\]]*)\]\s+([A-Za-z]{3,8})\s+(\S+)\s+-\s+\[([^\]]*)\]\s+-\s+([\s\S]*)$/;
  var TRACE = /^\[(?:traceId=)?([^\]\s]+)\]\s+-\s+([\s\S]*)$/;
  var LEVELS = ['ERROR', 'WARN', 'INFO', 'DEBUG', 'TRACE'];
  var CORE_FILES = ['info.log', 'error.log', 'debug.log'];

  var S = {
    services: [], service: null, serviceLabel: '',
    selected: [],                       // 选中的服务（可多选）；文件目标按服务实时解析
    env: '', envs: [],
    svcFilter: '',
    autoDone: false,        // 每个服务只自动查一次「最近 15 分钟」
    savedQuery: null,       // 刷新时恢复的上次查询条件（用掉一次就清空）
    querySeq: 0, queryBusy: false, queryDirty: false,
  };

  var entryOf = new WeakMap();
  var selEl = null;      // 详情面板里当前选中的行

  /* ---------------- parse ---------------- */

  function normLevel(lv) {
    lv = String(lv || '').toUpperCase();
    if (LEVELS.indexOf(lv) >= 0) return lv;
    if (lv === 'FATAL' || lv === 'SEVERE') return 'ERROR';
    if (lv === 'WARNING') return 'WARN';
    if (lv === 'FINE' || lv === 'FINER' || lv === 'FINEST') return 'DEBUG';
    return 'OTHER';
  }

  function parse(raw) {
    var m = HEAD.exec(raw);
    if (!m) return null;
    var rest = m[6], trace = '';
    var t = TRACE.exec(rest);
    if (t) { trace = t[1]; rest = t[2]; }
    return {
      time: m[1], thread: m[2], level: normLevel(m[3]), logger: m[4],
      loc: m[5], trace: trace, msg: rest, raw: raw, cont: []
    };
  }

  /* ---------------- row rendering ---------------- */

  /** 列单元格：值 + 一个小按钮（点了才把值带进搜索框） */
  function cellHtml(cls, shown, full, field, tip) {
    return '<span class="' + cls + '">' +
      '<span class="cv" title="' + esc(full || '') + '">' + esc(shown || '') + '</span>' +
      (full ? '<button class="cb" type="button" data-f="' + field + '" title="' + tip + '" aria-label="' + tip + '"></button>' : '') +
      '</span>';
  }

  /** 服务列的紧凑写法：dir:demo-service → demo-service */
  function svcShort(id) { return String(id || '').replace(/^(dir|file):/, ''); }

  function keywordPattern(keyword) {
    return new RegExp(keyword.replace(/[.*+?^{}$()|[\]\\]/g, '\\$&'), 'gi');
  }

  function highlightMessage(text, keyword) {
    if (!keyword) return esc(text);
    var pattern = keywordPattern(keyword);
    var parts = [];
    var offset = 0;
    var match;
    while ((match = pattern.exec(text))) {
      parts.push(esc(text.slice(offset, match.index)), '<mark>', esc(match[0]), '</mark>');
      offset = match.index + match[0].length;
    }
    parts.push(esc(text.slice(offset)));
    return parts.join('');
  }

  function rowEl(e) {
    var d = document.createElement('div');
    d.className = 'row lvl-' + e.level;
    d.setAttribute('data-lv', e.level);
    var raw = e.msg || '';
    var start = 0;
    if (!e.msgExpanded && e.query) {
      var match = keywordPattern(e.query).exec(raw);
      if (match) start = Math.max(raw.lastIndexOf('\n', match.index) + 1, match.index - 80, 0);
    }
    var msg = '<span class="msg-body' + (e.msgExpanded ? '' : ' clamped') + '"' +
      (start ? ' data-excerpt="true"' : '') + '>' + (start ? '… ' : '') +
      highlightMessage(raw.slice(start), e.query) + '</span>' +
      '<button class="fold msg-toggle' + (e.msgExpanded ? '' : ' hidden') + '" type="button" data-k="msg" aria-expanded="' + !!e.msgExpanded + '">' +
      (e.msgExpanded ? '收起消息' : '展开全文') + '</button>';
    if (e.cont.length) {
      msg += e.expanded
        ? '<span class="msg-stack">' + esc(e.cont.join('\n')) + '</span>'
        : '<button class="fold" type="button" title="展开这段堆栈">' + e.cont.length + ' 行堆栈</button>';
    }
    d.innerHTML =
        '<span class="c-sel"><input type="checkbox" class="rowck" aria-label="选择这条日志"></span>' +
        (e.time
          ? '<span class="c-time">' + (e.day ? '<span class="cd">' + esc(e.day) + '</span> ' : '') + esc(e.time) + '</span>'
          : '<span class="c-time" title="这一行日志本身没有时间戳（第三方打印），无法定位到时间轴">—</span>') +
      '<span class="c-lv">' + e.level + '</span>' +
      (e.svc ? '<span class="c-svc" title="' + esc(e.svc) + '">' + esc(svcShort(e.svc)) + '</span>' : '') +
      (e.srcTag ? '<span class="c-src" title="' + esc(e.srcTag) + '">' + esc(e.srcShort || e.srcTag) + '</span>' : '') +
      cellHtml('c-th', e.thread, e.thread, 'thread', '按此线程搜') +
      cellHtml('c-tr', e.trace ? e.trace.slice(0, 8) : '', e.trace, 'trace', '按此 traceId 搜') +
      '<span class="c-msg">' + msg + '</span>' +
      '<button class="c-op" type="button" title="查看详情" aria-label="查看日志详情" aria-expanded="false"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></button>';
    entryOf.set(d, e);
    if (selectedKeys.has(ekey(e))) d.classList.add('sel');
    return d;
  }

  function updateMessagePreviews(root) {
    var changes = [];
    Array.prototype.forEach.call((root || $('#results')).querySelectorAll('.msg-body'), function (body) {
      var button = body.parentNode.querySelector('.msg-toggle');
      if (button) changes.push({ button: button, hidden: body.classList.contains('clamped') &&
        body.getAttribute('data-excerpt') !== 'true' && body.scrollHeight <= body.clientHeight + 1 });
    });
    changes.forEach(function (change) { change.button.classList.toggle('hidden', change.hidden); });
  }

  var readingFrame = 0;
  function scheduleReadingLayout() {
    if (readingFrame) return;
    readingFrame = requestAnimationFrame(function () {
      readingFrame = 0;
      updateSideLayout();
      updateMessagePreviews();
    });
  }


  /* ---------------- 勾选与导出 ---------------- */

  var selectedKeys = new Set();

  function ekey(e) {
    if (!e) return '';
    var env = e.env || S.env;
    if (e.id) return env + '|' + e.id;
    return [env, e.day || '', e.svc || '', e.file || '', e.line || '', e.time || '', String(e.msg || '').slice(0, 24)].join('|');
  }

  function renderedRows() { return Array.prototype.slice.call(document.querySelectorAll('#results .row')); }

  function pickedRows() {
    return renderedRows().filter(function (r) {
      var e = entryOf.get(r);
      return e && selectedKeys.has(ekey(e));
    });
  }

  function showActionFeedback(targetId, message, kind) {
    var target = $('#' + targetId);
    if (!target) return;
    clearTimeout(target.actionFeedbackTimer);
    target.textContent = message || '';
    target.className = 'action-feedback' + (message ? ' ' + kind : ' hidden');
    if (message) target.actionFeedbackTimer = setTimeout(function () {
      target.textContent = '';
      target.className = 'action-feedback hidden';
      target.actionFeedbackTimer = 0;
    }, 2000);
  }

  /** 重绘后恢复勾选状态，并同步全选框与按钮文案 */
  function syncSelection() {
    showActionFeedback('exportFeedback', '');
    var rows = renderedRows();
    var on = 0;
    rows.forEach(function (r) {
      var e = entryOf.get(r);
      var cb = r.querySelector('.rowck');
      var hit = !!(e && selectedKeys.has(ekey(e)));
      if (cb) cb.checked = hit;
      if (hit) on++;
      if (r.classList) r.classList.toggle('sel', hit);
    });
    var all = $('#selAll');
    if (all) {
      all.checked = rows.length > 0 && on === rows.length;
      all.indeterminate = on > 0 && on < rows.length;
      all.disabled = rows.length === 0;
    }
    var btn = $('#sExport');
    if (btn) btn.textContent = on ? '导出选中 (' + on + ')' : '导出';
  }

  function csvCell(v) {
    var t = v == null ? '' : String(v);
    return '"' + t.replace(/"/g, '""') + '"';
  }

  function entryField(e, k) {
    if (k === 'time') return (e.day ? e.day + ' ' : '') + (e.time || (e.notime ? '' : ''));
    if (k === 'level') return e.level || '';
    if (k === 'svc') return svcShort(e.svc || '');
    if (k === 'src') return e.srcTag || e.srcShort || e.file || '';
    if (k === 'thread') return e.thread || '';
    if (k === 'trace') return e.trace || '';
    if (k === 'msg') {
      var body = e.raw || e.msg || '';
      if (e.cont && e.cont.length && !e.raw) body += '\n' + e.cont.join('\n');
      return body;
    }
    return '';
  }

  /** 每列的宽度上限（字符）。长消息不撑爆表格，靠自动换行展示全文 */
  var COL_WIDTH_CAP = { time: 23, level: 8, svc: 30, src: 34, thread: 30, trace: 18, msg: 110 };

  /** 组装当前要导出的矩阵：列＝可见列，行＝勾选行（没勾选则为全部可见行） */
  function buildMatrix() {
    var picked = pickedRows();
    var rows = picked.length ? picked : renderedRows();
    var cols = COL_META.filter(function (c) { return !isColHidden(c.k); });
    var data = [];
    rows.forEach(function (r) {
      var e = entryOf.get(r);
      if (!e) return;
      data.push(cols.map(function (c) { return entryField(e, c.k); }));
    });
    return { cols: cols, data: data, usedPicked: picked.length };
  }

  function stamp() {
    var d = new Date();
    function two(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + two(d.getMonth() + 1) + two(d.getDate()) + '_' + two(d.getHours()) + two(d.getMinutes()) + two(d.getSeconds());
  }

  function download(blob, name) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 0);
  }

  function csvCell(v) {
    var t = v == null ? '' : String(v);
    return '"' + t.replace(/"/g, '""') + '"';
  }

  function exportCsv() {
    var m = buildMatrix();
    if (!m.data.length) { showActionFeedback('exportFeedback', '没有可导出的日志', 'warning'); return; }
    var out = [m.cols.map(function (c) { return csvCell(c.label); }).join(',')];
    m.data.forEach(function (row) { out.push(row.map(csvCell).join(',')); });
    download(new Blob(['\uFEFF' + out.join('\r\n')], { type: 'text/csv;charset=utf-8' }), 'log-dashboard_' + stamp() + '.csv');
    showActionFeedback('exportFeedback', '已导出 ' + m.data.length + ' 行' + (m.usedPicked ? '（勾选）' : ''), 'success');
  }

  function xmlEsc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
      .replace(/\r\n/g, '&#10;').replace(/\n/g, '&#10;');
  }

  /** Excel 2003 XML：唯一能在这个无依赖项目里控制列宽、且 Excel 双击即可打开的格式 */
  function exportExcel() {
    var m = buildMatrix();
    if (!m.data.length) { showActionFeedback('exportFeedback', '没有可导出的日志', 'warning'); return; }
    var widths = m.cols.map(function (c, ci) {
      var cap = COL_WIDTH_CAP[c.k] || 30;
      var w = String(c.label).length;
      m.data.forEach(function (row) {
        var txt = String(row[ci] == null ? '' : row[ci]);
        var lines = txt.split('\n');
        for (var i = 0; i < lines.length; i++) { if (lines[i].length > w) w = lines[i].length; }
      });
      return Math.min(Math.max(w, 6), cap) * 7;
    });
    var xml = ['<?xml version="1.0"?>', '<?mso-application progid="Excel.Sheet"?>',
      '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">',
      '<Styles>',
      '<Style ss:ID="h"><Font ss:Bold="1"/><Interior ss:Color="#EEF2F7" ss:Pattern="Solid"/></Style>',
      '<Style ss:ID="c"><Alignment ss:Vertical="Top" ss:WrapText="1"/></Style>',
      '</Styles>',
      '<Worksheet ss:Name="logs"><Table>'];
    widths.forEach(function (w) { xml.push('<Column ss:AutoFitWidth="0" ss:Width="' + w + '"/>'); });
    xml.push('<Row>' + m.cols.map(function (c) {
      return '<Cell ss:StyleID="h"><Data ss:Type="String">' + xmlEsc(c.label) + '</Data></Cell>';
    }).join('') + '</Row>');
    m.data.forEach(function (row) {
      xml.push('<Row>' + row.map(function (v) {
        return '<Cell ss:StyleID="c"><Data ss:Type="String">' + xmlEsc(v) + '</Data></Cell>';
      }).join('') + '</Row>');
    });
    xml.push('</Table></Worksheet></Workbook>');
    download(new Blob([xml.join('\r\n')], { type: 'application/vnd.ms-excel;charset=utf-8' }), 'log-dashboard_' + stamp() + '.xls');
    showActionFeedback('exportFeedback', '已导出 ' + m.data.length + ' 行' + (m.usedPicked ? '（勾选）' : ''), 'success');
  }

  /** 默认导 Excel（带自适应列宽）；按住 Shift 点导出得到 CSV */
  function exportLogs(ev) {
    if (ev && ev.shiftKey) exportCsv(); else exportExcel();
  }

  function bindSelection() {
    var res = $('#results');
    if (res) {
      res.addEventListener('change', function (ev) {
        var t = ev.target;
        if (!t || !t.classList || !t.classList.contains('rowck')) return;
        var r = t.closest ? t.closest('.row') : null;
        var e = r ? entryOf.get(r) : null;
        if (!e) return;
        var k = ekey(e);
        if (t.checked) selectedKeys.add(k); else selectedKeys.delete(k);
        if (r.classList) r.classList.toggle('sel', t.checked);
        syncSelection();
      });
    }
    var all = $('#selAll');
    if (all) {
      all.addEventListener('change', function () {
        var rows = renderedRows();
        rows.forEach(function (r) {
          var e = entryOf.get(r);
          if (!e) return;
          if (all.checked) selectedKeys.add(ekey(e)); else selectedKeys.delete(ekey(e));
        });
        syncSelection();
      });
    }
    var btn = $('#sExport');
    var pop = $('#exportConfirm');
    if (btn && pop) {
      btn.addEventListener('click', function (ev) {
        var m = buildMatrix();
        if (!m.data.length) { showActionFeedback('exportFeedback', '没有可导出的日志', 'warning'); return; }
        var fmt = ev.shiftKey ? 'CSV' : 'Excel（列宽自适应）';
        pop.innerHTML = '<div class="ptitle">导出确认</div>' +
          '<div class="exp-sum">将导出 <b>' + m.data.length + '</b> 行 × <b>' + m.cols.length + '</b> 列<br>' +
          '格式：' + fmt + '<br>' +
          (m.usedPicked ? '范围：已勾选的 ' + m.data.length + ' 条' : '范围：当前条件下全部可见行') + '</div>' +
          '<div class="exp-acts"><button class="btn ghost tiny" type="button" id="expNo">取消</button>' +
          '<button class="btn primary tiny" type="button" id="expOk">开始导出</button></div>';
        pop.classList.remove('hidden');
        var ok = $('#expOk'), no = $('#expNo');
        if (ok) ok.addEventListener('click', function () {
          pop.classList.add('hidden');
          if (ev.shiftKey) exportCsv(); else exportExcel();
        });
        if (no) no.addEventListener('click', function () { pop.classList.add('hidden'); });
      });
      document.addEventListener('click', function (e2) {
        if (!pop || pop.classList.contains('hidden')) return;
        var t = e2.target;
        if (t && t.closest && (t.closest('#exportConfirm') || t.closest('#sExport'))) return;
        pop.classList.add('hidden');
      });
      document.addEventListener('keydown', function (e2) {
        if (e2.key === 'Escape' && !pop.classList.contains('hidden')) pop.classList.add('hidden');
      });
    }
  }

  /** 一个服务的查询目标：全部核心文件；一个核心文件都没有（只剩滚动分片）就用最新的那个，
      服务端会按前缀 + 日期自己解析到具体分片。 */
  function pickTargets(items) {
    var have = {};
    (items || []).forEach(function (f) { have[f.name] = f; });
    var core = CORE_FILES.filter(function (n) { return !!have[n]; });
    return core.length ? core : (items && items.length ? [items[0].name] : []);
  }

  var TARGET_TTL = 300000;
  var targetsCache = {};   // svc → { at, files }

  /** 保证拿到某服务的查询目标（缓 5 分钟；平铺服务直接是文件名） */
  function fetchTargets(svc) {
    var env = S.env;
    var hit = targetsCache[svc];
    if (hit && Date.now() - hit.at < TARGET_TTL) return Promise.resolve(hit.files);
    function save(files) {
      if (env === S.env) targetsCache[svc] = { at: Date.now(), files: files };
      return files;
    }
    if (String(svc || '').indexOf('file:') === 0) return Promise.resolve(save([String(svc).slice(5)]));
    return api(withEnv('/api/files?service=' + encodeURIComponent(svc) + '&quick=1', env)).then(function (qk) {
      if (qk && qk.items && qk.items.length) return save(pickTargets(qk.items));
      return api(withEnv('/api/files?service=' + encodeURIComponent(svc), env))
        .then(function (d) { return save(pickTargets((d && d.items) || [])); })
        .catch(function () { return save([]); });
    }).catch(function () { return save([]); });
  }
  function api(p) { return fetch(p).then(function (r) { return r.json(); }); }

  function setQueryState(kind, label) {
    var badge = $('#queryState');
    if (badge) { badge.className = 'query-state ' + kind; badge.textContent = label; }
  }

  function setQueryBusy(busy) {
    S.queryBusy = busy;
    var btn = $('#sgo');
    if (btn) {
      btn.disabled = busy || !S.selected.length;
      btn.textContent = busy ? '搜索中…' : '搜索';
      btn.classList.toggle('dirty', S.queryDirty);
    }
    $('#results').setAttribute('aria-busy', String(busy));
    if ($('#sreset')) $('#sreset').disabled = busy;
    var back = $('#chartBack');
    if (back) back.disabled = busy;
  }

  /** 查询中：旧结果淡出但**不清空**（清空再填会闪一下），结果卡顶部走一条不确定进度 */
  function setResultsBusy(busy) {
    var r = $('#results');
    if (r) r.classList.toggle('stale', !!busy && !!r.querySelector('.row'));
    var card = $('.resultcard');
    if (card) card.classList.toggle('busy', !!busy);
  }

  function resultState(kind, title, note) {
    if (kind !== 'loading') updateChartVisibility(false);
    var box = $('#results');
    box.innerHTML = '';
    var state = el('div', 'empty ' + kind);
    state.appendChild(el('div', 'empty-title', title));
    if (note) state.appendChild(el('div', '', note));
    box.appendChild(state);
  }

  function withEnv(path, env) {
    return path + (path.indexOf('?') >= 0 ? '&' : '?') + 'env=' + encodeURIComponent(env === undefined ? S.env : env);
  }

  /** 品牌：名称 / 副标题 / 图标（URL 或 1~2 个字符）/ 底色，来自 config.local.json 的 BRAND_* */
  function applyBrand(b) {
    var brand = document.querySelector('.brand');
    if (!brand) return;
    var mark = brand.querySelector('.mark');
    var textNode = null;
    for (var i = 0; i < brand.childNodes.length; i++) {
      var n = brand.childNodes[i];
      if (n.nodeType === 3 && String(n.nodeValue || '').trim()) { textNode = n; break; }
    }
    if (textNode && b.name) textNode.nodeValue = b.name;
    var sub = brand.querySelector('.sub');
    if (sub && b.sub !== undefined) sub.textContent = b.sub;
    document.title = [b.name, b.sub].filter(Boolean).join(' ') || document.title;
    if (mark) {
      var icon = String(b.icon || '').trim();
      mark.style.backgroundImage = '';
      mark.style.outline = '';
      if (/^(https?:|data:|\/)/i.test(icon)) {
        mark.textContent = '';
        mark.style.backgroundImage = 'url(' + JSON.stringify(icon) + ')';
        mark.style.backgroundSize = 'contain';
        mark.style.backgroundRepeat = 'no-repeat';
        mark.style.backgroundPosition = 'center';
        mark.style.backgroundColor = 'transparent';
        mark.style.outline = '1px solid var(--line)';
        mark.style.outlineOffset = '-1px';
      } else if (icon) {
        mark.textContent = icon.slice(0, 2);
        mark.style.display = 'flex';
        mark.style.alignItems = 'center';
        mark.style.justifyContent = 'center';
        mark.style.font = '600 9px/1 var(--sans)';
        mark.style.color = '#fff';
      }
      // 用 backgroundColor：background 简写会把 backgroundImage 一起清空
      // 图片图标不垫色块，只在文字/空图标时用底色
      if (!/^(https?:|data:|\/)/i.test(icon)) {
        if (b.color) mark.style.backgroundColor = b.color;
      }
    }
  }

  function buildEnvSwitch() {
    updateTimeLimitHint();
    var box = $('#envSwitch');
    if (box) {
      box.innerHTML = '';
      S.envs.forEach(function (e) {
        var b = el('button', 'env' + (e.id === S.env ? ' active' : ''), e.label);
        b.dataset.env = e.id;
        b.title = e.label + ' · ' + e.src + ' · ' + e.root;
        b.addEventListener('click', function () { switchEnv(e.id); });
        box.appendChild(b);
      });
    }
    for (var i = 0; i < S.envs.length; i++) {
      if (S.envs[i].id === S.env) {
        var shown = String(S.envs[i].src).replace(/[^\s→]*@/g, '');   // 只显示 host:port
        $('#src').textContent = shown;
        $('#src').title = S.envs[i].label + ' · ' + S.envs[i].src + ' · ' + S.envs[i].root;
      }
    }
  }

  function switchEnv(id) {
    if (!id || id === S.env) return;
    saveQuery();                       // 先把当前环境的服务 + 条件存回它自己那一份
    S.env = id;
    try { localStorage.setItem('lb-env', id); } catch (e) {}
    S.service = null; S.serviceLabel = ''; S.selected = [];
    S.autoDone = false;
    targetsCache = {};
    S.deepLink = null;                                     // 手动换环境后，链接里的一次性条件不再沿用
    S.savedQuery = restoreQuery(id);                       // 换到该环境自己的条件（没有就清空）
    var nm = $('#svcName');
    if (nm) nm.textContent = '选择服务';
    updateSvcButton();
    clearResults();
    buildEnvSwitch();
    loadServices();
  }

  function loadServices(force) {
    var box = $('#svcList');
    var env = S.env;
    if (box) box.innerHTML = '<div class="empty sm">加载中…</div>';
    return api(withEnv('/api/services' + (force ? '?refresh=1' : ''))).then(function (d) {
      if (env !== S.env) return;
      S.services = d.items || [];
      if (d.error) { if (box) { box.innerHTML = ''; box.appendChild(el('div', 'empty sm', '读取失败：' + d.error)); } return; }
      renderServices();
      // 刷新时优先回到上次选的服务（可能是多选、也可能是"一个都没选"）
      if (S.deepLink && S.deepLink.svcs.length) {
        S.savedQuery = { svcs: S.deepLink.svcs };
      }
      var haveSaved = !!(S.savedQuery && Array.isArray(S.savedQuery.svcs));
      var want = haveSaved ? S.savedQuery.svcs.slice(0, MAX_SVC) : [];
      var pick = S.services.filter(function (x) { return want.indexOf(x.id || x.name) >= 0; });
      // 没存档 / 存档里的服务都不存在了 → 默认第一个；存档明确是空数组 → 保持"没选服务"
      if (!pick.length && want.length) {
        // 深链接指定的服务在该环境里不存在：明确提示，不要静默改查别的服务
        var near = S.services.filter(function (x) {
          var sx = String(x.id || x.name).replace(/-service$/, '');
          return want.some(function (w) { return String(w).replace(/-service$/, '') === sx || sx.indexOf(String(w).replace(/-service$/, '')) >= 0; });
        }).slice(0, 3).map(function (x) { return (x.id || x.name); });
        S.selected = [];
        S.autoDone = true;
        updateSvcButton();
        renderServices();
        setQueryState('error', '服务不存在');
        resultState('empty', '当前环境找不到服务',
          '环境「' + S.env + '」中没有服务：' + want.join('，') + (near.length ? '；你是不是要找：' + near.join('，') : ''));
        S.deepLink = null;
        return;
      }
      if (!pick.length && !haveSaved) pick = S.services.slice(0, 1);
      if (pick.length) {
        setSelection(pick.map(function (x) { return x.id || x.name; }));
        firstQuery();
      } else {
        clearResults();
      }
    });
  }

  /* ---------------- 搜索条件：每个环境各存一份（互不共享） ---------------- */

  var QUERY_KEY = 'lb-query';

  function writeQueryMap(map) {
    try { localStorage.setItem(QUERY_KEY, JSON.stringify(map)); } catch (e) {}
  }

  /** 读整个存档：{ envId: {svcs, sq, …} }；旧版是"单份条件"，迁移到当前环境 */
  function readQueryMap() {
    var raw = null;
    try { raw = JSON.parse(localStorage.getItem(QUERY_KEY) || 'null'); } catch (e) {}
    if (!raw || typeof raw !== 'object') return {};
    var legacy = Object.keys(raw).some(function (k) {
      var v = raw[k];
      return !v || typeof v !== 'object' || Array.isArray(v);
    });
    if (!legacy) return raw;
    var moved = {};
    if (S.env) moved[S.env] = raw;      // 旧版只有一份，归到当前环境
    writeQueryMap(moved);
    return moved;
  }

  /** 把当前搜索条件记到"当前环境"那一份（切换环境、刷新都各归各的） */
  function saveQuery() {
    if (!S.env) return;
    var map = readQueryMap();
    map[S.env] = {
      svcs: S.selected.slice(),
      sq: $('#sq') ? $('#sq').value : '',
      thread: $('#sthread') ? $('#sthread').value : '',
      trace: $('#strace') ? $('#strace').value : '',
      preset: $('#spreset') ? $('#spreset').value : '',
      from: $('#sfrom') ? $('#sfrom').value : '',
      to: $('#sto') ? $('#sto').value : '',
      levels: selectedLevels(),
      levelTouched: !!levelTouched,
    };
    writeQueryMap(map);
  }

  /** 恢复某个环境自己的条件（没有存档就清空表单，绝不回退到别的环境）；相对区间按"现在"重算 */
  function restoreQuery(envId) {
    var map = readQueryMap();
    var q = map[envId] || null;
    if ($('#sq')) $('#sq').value = q ? (q.sq || '') : '';
    if ($('#sthread')) $('#sthread').value = q ? (q.thread || '') : '';
    if ($('#strace')) $('#strace').value = q ? (q.trace || '') : '';
    if (q && q.levelTouched && q.levels && q.levels.length) {
      levelTouched = true;
      LEVEL_LIST.forEach(function (l) { levelOn[l] = q.levels.indexOf(l) >= 0; });
    } else {
      levelTouched = false;
      LEVEL_LIST.forEach(function (l) { levelOn[l] = true; });
    }
    renderLevelMenu();
    updateLevelBtn();
    clearTimeErrors();
    if (q && q.preset && q.preset !== 'custom') {
      var r = presetRange(q.preset);
      if ($('#spreset')) $('#spreset').value = q.preset;
      if ($('#sfrom')) $('#sfrom').value = fmtDT(r.from);
      if ($('#sto')) $('#sto').value = fmtDT(r.to);
    } else {
      if ($('#spreset')) $('#spreset').value = '';
      if ($('#sfrom')) $('#sfrom').value = q ? (q.from || '') : '';
      if ($('#sto')) $('#sto').value = q ? (q.to || '') : '';
    }
    ['sq', 'sthread', 'strace', 'sfrom', 'sto'].forEach(function (id) { syncField($('#' + id)); });
    return q;
  }

  var limitTimer = 0;
  /** 到上限时就地提示（服务下拉底部那行），2 秒后恢复计数显示 */
  function showLimitHint() {
    var cnt = $('#svcCount');
    if (!cnt) return;
    cnt.textContent = '最多同时选 ' + MAX_SVC + ' 个服务';
    if (cnt.classList) cnt.classList.add('warn');
    clearTimeout(limitTimer);
    limitTimer = setTimeout(function () {
      if (cnt.classList) cnt.classList.remove('warn');
      renderServices();
    }, 2000);
  }

  /** 服务下拉里的候选列表（按输入过滤），每项前面一个复选框（可多选） */
  function renderServices() {
    var box = $('#svcList');
    if (!box) return;
    box.innerHTML = '';
    var f = (S.svcFilter || '').toLowerCase();
    var shown = 0;
    S.services.forEach(function (item) {
      var id = item.id || item;
      var name = item.name || String(item);
      if (f && name.toLowerCase().indexOf(f) < 0) return;
      shown++;
      var it = el('div', 'item');
      it.dataset.svc = id;
      if (S.selected.indexOf(id) >= 0) it.classList.add('active');

      var isOn = S.selected.indexOf(id) >= 0;
      var atLimit = !isOn && S.selected.length >= MAX_SVC;
      var cb = el('button', 'svc-cb' + (isOn ? ' on' : '') + (atLimit ? ' off' : ''), isOn ? '✓' : '');
      cb.type = 'button';
      cb.setAttribute('role', 'checkbox');
      cb.setAttribute('aria-checked', String(isOn));
      cb.setAttribute('aria-disabled', String(atLimit));
      cb.setAttribute('aria-label', name);
      cb.title = isOn ? '取消勾选' : (atLimit ? '最多同时选 ' + MAX_SVC + ' 个服务' : '加入多选');
      cb.addEventListener('click', function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        toggleSelection(id);
      });
      it.appendChild(cb);

      if (item.kind === 'file') it.appendChild(el('span', 'flatmark', '·'));
      var nm = el('span', 'nm', name);
      it.appendChild(nm);
      // 只能点前面的复选框（勾选不触发查询，按「搜索」才查）
      box.appendChild(it);
    });
    if (!shown) box.appendChild(el('div', 'empty sm', S.services.length ? '没有匹配的服务' : '没有服务'));
    var cnt = $('#svcCount');
    if (cnt) {
      var selN = S.selected.length;
      cnt.textContent = (selN ? '已选 ' + selN + ' / 最多 ' + MAX_SVC + ' 个 · ' : '') +
        (shown === S.services.length ? shown + ' 个服务' : shown + ' / ' + S.services.length + ' 个服务');
    }
  }

  function svcLabelOf(id) {
    for (var i = 0; i < S.services.length; i++) {
      var x = S.services[i];
      if ((x.id || x) === id) return x.name || String(x);
    }
    return id;
  }

  /** 设定选中的服务列表 */
  function setSelection(ids) {
    var list = (ids || []).filter(function (x, i, arr) { return x && arr.indexOf(x) === i; });
    if (list.join(',') !== S.selected.join(',')) S.autoDone = false;
    S.selected = list;
    afterSelectionChange();
  }

  /** 选择变化后统一收尾（不开查！要按「搜索」才查） */
  function afterSelectionChange() {
    S.service = S.selected[0] || null;
    S.serviceLabel = S.service ? svcLabelOf(S.service) : '';
    updateSvcButton();
    renderServices();
    setQueryBusy(S.queryBusy);
    if (!S.selected.length) {
      clearResults();
      return;
    }
    if (page || S.queryBusy) markQueryDirty();
    saveQuery();
  }

    /** 条件改了但还没查：提示一下，等用户自己点「搜索」 */
  function markQueryDirty() {
    S.queryDirty = true;
    if (page && !S.queryBusy) {
      $('#smeta').innerHTML = '<span>条件已变更，点「搜索」更新结果</span>';
      setQueryState('dirty', '条件未应用');
    }
    if ($('#sgo')) $('#sgo').classList.add('dirty');
  }

  /** 没有任何已选服务：清空列表 */
  function clearResults() {
    S.querySeq++;
    S.queryDirty = false;
    page = null;
    selectedKeys.clear();
    setQueryBusy(false);
    setResultsBusy(false);
    resultState('idle', '先选择服务', '可同时选择最多 5 个服务，再点搜索查看日志');
    syncSelection();
    setQueryState('idle', '等待选择');
    if ($('#smeta')) $('#smeta').textContent = '关键词 / 线程 / trace-id 可组合';
    rangeHistory = [];
    updateRangeBack();
    closeSide();
    saveQuery();
  }

  /** 复选框切换：只改选择，不自动查 */
  function toggleSelection(id) {
    var i = S.selected.indexOf(id);
    if (i >= 0) {
      S.selected.splice(i, 1);
    } else {
      if (S.selected.length >= MAX_SVC) {
        showLimitHint();
        return;
      }
      S.selected.push(id);
    }
    afterSelectionChange();
  }

  function updateSvcButton() {
    var nm = $('#svcName');
    var btn = $('#svcBtn');
    // 只选 1 个时按钮里不再重复显示服务名（名字看旁边的芯片），按钮只显示「服务 ▾」
    if (S.selected.length === 1) {
      if (nm) nm.textContent = '';
      if (btn) btn.title = '选择服务（可勾选多个，跨服务查同一个 traceId）';
    } else if (S.selected.length > 1) {
      if (nm) nm.textContent = S.selected.length + ' 个';
      if (btn) btn.title = '已选：' + String.fromCharCode(10) + S.selected.map(svcLabelOf).join(String.fromCharCode(10));
    } else if (nm) {
      nm.textContent = '选择服务';
    }
    renderSvcChips();
  }

  /** 已选服务做成带 × 的芯片（选一个也显示），点 × 移除该服务 */
  function renderSvcChips() {
    var box = $('#svcChips');
    if (!box) return;
    box.innerHTML = '';
    if (!S.selected.length) return;
    S.selected.forEach(function (id) {
      var chip = el('span', 'svc-chip');
      chip.appendChild(el('span', 'cn', svcShort(id)));
      var x = el('button', 'x', '✕');
      x.type = 'button';
      x.title = '移出「' + svcShort(id) + '」';
      x.addEventListener('click', function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        removeSelection(id);
      });
      chip.appendChild(x);
      chip.title = svcShort(id);
      box.appendChild(chip);
    });
  }

  /** 从已选里去掉一个服务（可以去掉最后一个 = 清空选择），不自动查 */
  function removeSelection(id) {
    var i = S.selected.indexOf(id);
    if (i < 0) return;
    S.selected.splice(i, 1);
    afterSelectionChange();
  }

  /* ---------------- search ---------------- */

  /** datetime-local 的值（带秒，输入框 step=1） */
  function fmtDT(d) {
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
      'T' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  function fmtDTS(d) { return fmtDT(d); }

  function syncField(inp) {
    if (!inp) return;
    var w = inp.parentNode;
    if (w && w.classList && w.classList.contains('field')) w.classList.toggle('filled', !!inp.value);
    if (inp === $('#sfrom') || inp === $('#sto')) syncTimeSummary();
  }

  function syncTimeSummary() {
    var summary = $('#rangeSummary');
    if (!summary) return;
    var from = $('#sfrom').value, to = $('#sto').value;
    var preset = $('#spreset').value;
    var labels = { '15m': '最近 15 分钟', '1h': '最近 1 小时', '6h': '最近 6 小时',
      today: '今天', yday: '昨天', '3d': '最近 3 天', '7d': '最近 7 天' };
    if (labels[preset]) {
      summary.textContent = labels[preset];
    } else {
      summary.textContent = from || to ? '指定时间' : '不限时间';
    }
    summary.title = (from || '不限') + ' — ' + (to || '不限') + ' · 选择快捷范围';
    Array.prototype.forEach.call(document.querySelectorAll('#timeDetail [data-time-preset]'), function (button) {
      button.setAttribute('aria-pressed', String(button.getAttribute('data-time-preset') === preset));
    });
  }

  /** 进入服务后自动查最近 15 分钟（每个服务一次，静态结果）；
      如果刷新时带了上次的查询条件，就先按上次条件查一次，别用 15 分钟把它覆盖掉。 */
  function firstQuery() {
    if (S.deepLink && applyDeepLink()) {
      S.deepLink = null;
      S.autoDone = true;
      saveQuery();
      runSearch();
      return;
    }
    if (S.savedQuery) {
      S.savedQuery = null;
      S.autoDone = true;
      runSearch();
      return;
    }
    autoRecent15();
  }

  function autoRecent15() {
    if (S.autoDone || !S.selected.length) return;
    S.autoDone = true;
    var now = new Date();
    var from = new Date(now.getTime() - 15 * 60000);
    if ($('#sfrom')) $('#sfrom').value = fmtDT(from);
    if ($('#sto')) $('#sto').value = fmtDT(now);
    if ($('#spreset')) $('#spreset').value = '15m';
    syncField($('#sfrom')); syncField($('#sto'));
    runSearch();
  }

  /** 来源列的紧凑写法：info.2026-11-19.5.log:123 → info:123（完整值放 title）；生产 ES 行没有行号 */
  function srcLabel(file, line) {
    var base = String(file || '').replace(/\.log$/, '');
    var pref = base.replace(/\.\d{4}-\d{2}-\d{2}(\.\d+)?$/, '');
    return line ? pref + ':' + line : pref;
  }

  /* ---------------- 结果分页：一直往下拉更早的 ---------------- */

  var MAX_ROWS = 400;
  var MAX_SVC = 5;   // 同时勾选的服务上限
  var page = null;      // { base, rows, keys, cursor, loading, hasMore, retries, dayExact }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function todayStr() { var d = new Date(); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
  function lineKey(ln) { return ln.id || ((ln.file || '') + ':' + ln.line); }   // 生产 ES 行用文档 _id 去重
  function dayOf(ln, fallback) {
    if (ln.day) return ln.day;            // ES 行由 @timestamp 直接给出
    var m = /(\d{4}-\d{2}-\d{2})/.exec(ln.file || '');
    return m ? m[1] : fallback;
  }
  function timeOf(ln) { var m = /(\d{2}:\d{2}:\d{2})/.exec(ln.text || ''); return m ? m[1] : '00:00:00'; }
  function sortKeyOf(ln, fallbackDay) {
    var mm = /(\d{2}:\d{2}:\d{2})[.,](\d{3})/.exec(ln.text || '');
    return dayOf(ln, fallbackDay) + ' ' + (mm ? mm[1] + '.' + mm[2] : '00:00:00.000');
  }
  function cursorOf(ln, fallbackDay) { return dayOf(ln, fallbackDay) + 'T' + timeOf(ln); }

  function shiftSeconds(cursor, delta) {
    var d = new Date(cursor.replace('T', ' '));
    if (isNaN(d.getTime())) return '';
    d.setSeconds(d.getSeconds() + delta);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      'T' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  /** 某一条服务请求翻页时的参数：上界 = 当前已显示的最旧一行 */
  function pageParamsFor(base) {
    var p = new URLSearchParams(base.params.toString());
    if (page.after && page.after[base.svc]) {
      p.set('after', page.after[base.svc]);       // 生产 ES：search_after 游标
      return p;
    }
    if (page.cursor) {
      p.set('to', page.cursor);
      if (!base.params.get('from')) p.set('from', page.cursor.slice(0, 10) + 'T00:00');
    }
    return p;
  }

  function renderResults(keepScroll) {
    setResultsBusy(false);          // 数据已到：解除淡出，紧跟着就是一次性重绘（同一帧内完成，不会闪）
    var box = $('#results');
    var scrollBox = $('#logTable');
    var oldTop = scrollBox.scrollTop;

      // 1) 先解析出正式条目；没有时间戳前缀的行（第三方 SDK 裸打印）不是独立日志，
      //    按「同一文件里最近的上一条正式日志」并入它的续行（跟堆栈一样折叠显示）
      var entries = [];
      var byFile = {};
      page.rows.forEach(function (ln) {
        var e = parse(ln.text);
        if (!e) return;
        e.file = ln.file;
        e.line = ln.line;
        e.id = ln.id || '';
        e.env = page.env;
        e.query = page.query;
        e.fromSearch = true;
        e.day = ln._k ? String(ln._k).slice(0, 10) : '';
        e.srcTag = ln.line ? ln.file + ':' + ln.line : ln.file;
        if (ln.cont && ln.cont.length) {                 // 生产 ES：服务端已把堆栈续行并回条目
          e.cont = (e.cont || []).concat(ln.cont);
          e.raw = String(e.raw || '').replace(/\s+$/, '') + '\n' + ln.cont.join('\n');
        }
        e.srcShort = srcLabel(ln.file, ln.line);
        e.svc = ln.svc || S.service;
        e.ts = ln.ts || 0;                                // 生产 ES 上下文按时间戳定位
        entries.push(e);
        var fk = e.svc + '|' + e.file;
        (byFile[fk] = byFile[fk] || []).push(e);
      });

      // 2) 续行挂到父条目（同一文件里行号小于它的最近一条）；父行不在这一页的保留成「无时间戳」行
      Object.keys(byFile).forEach(function (k) { byFile[k].sort(function (a2, b2) { return a2.line - b2.line; }); });
      var orphans = [];
      page.rows.forEach(function (ln) {
        if (parse(ln.text)) return;
        var list = byFile[(ln.svc || S.service) + '|' + ln.file];
        var parent = null;
        if (list && list.length) {
          for (var i = list.length - 1; i >= 0; i--) {
            if (list[i].line < ln.line) { parent = list[i]; break; }
          }
        }
        if (!parent) { orphans.push(ln); return; }
        (parent._cont = parent._cont || []).push({ line: ln.line, text: ln.text });
      });
      entries.forEach(function (e) {
        if (!e._cont) return;
        e._cont.sort(function (a, b) { return a.line - b.line; });
        e._cont.forEach(function (c) { e.cont.push(c.text); e.raw += '\n' + c.text; });
        delete e._cont;
      });
      orphans.forEach(function (ln) {
        var e = { time: '', level: 'OTHER', thread: '', logger: '', loc: '', trace: '', msg: ln.text, raw: ln.text, cont: [] };
        e.id = ln.id || '';
        e.env = page.env;
        e.query = page.query;
        e.file = ln.file;
        e.line = ln.line;
        e.fromSearch = true;
        e.day = '';
        e.notime = true;                       // 没有时间戳：时间列显示「—」
        e.srcTag = ln.line ? ln.file + ':' + ln.line : ln.file;
        e.srcShort = srcLabel(ln.file, ln.line);
        e.svc = ln.svc || S.service;
        entries.push(e);
      });

      // 3) 渲染
      var frag = document.createDocumentFragment();
      var visible = 0;
      entries.forEach(function (e) {
        if (page.levels.indexOf(e.level) < 0) return;   // 按已提交的条件渲染，未应用的筛选不改变旧结果。
        visible++;
        frag.appendChild(rowEl(e));
      });
      box.innerHTML = '';
      if (!entries.length) {
        resultState('empty', '没有命中', '试试扩大时间范围，或减少关键词和级别限制');
      } else {
        if (!visible) frag.appendChild(el('div', 'empty', '当前级别下这一页没有命中（点「加载更多」继续往前找）'));
        box.appendChild(frag);
      }

    // 底部：还有更早就给一条「加载更多」栏，没有就收尾
    var more = el('div', 'more' + (page.hasMore ? '' : ' end'));
    if (page.hasMore) {
      var moreBtn = el('button', 'loadmore', '\u2193 加载更多（再取 ' + MAX_ROWS + ' 行）');
      moreBtn.title = '继续往前取 ' + MAX_ROWS + ' 行更早的日志';
      moreBtn.addEventListener('click', function () { fetchPage(); });
      more.appendChild(moreBtn);
      page.moreBtn = moreBtn;
    } else {
      page.moreBtn = null;
      more.textContent = '— 没有更早的日志了 —';
    }
    if (page.rows.length) box.appendChild(more);

    applyColVisibility();
    updateMessagePreviews();
    syncSelection();
    scrollBox.scrollTop = keepScroll ? oldTop : 0;

    $('#smeta').innerHTML = '<span>已显示 ' + visible + ' 行' +
      (page.hasMore ? '（可加载更多）' : '') + '</span>' +
      (page.levelParam ? '<span style="margin-left:10px">级别：' + esc(page.levelParam.split(',').join(' / ')) + '</span>' : '') +
      (page.dayExact === false ? '<span style="margin-left:10px">该文件不按天滚动，已在整份文件内按时间过滤</span>' : '') +
      (page.failNote ? '<span style="margin-left:10px;color:var(--warn)">' + esc(page.failNote) + '</span>' : '');
    renderChart();
    setQueryState(page.failNote ? 'warning' : (visible ? 'ready' : 'empty'), page.failNote ? '部分查询失败' : (visible ? '查询完成' : '没有命中'));
    if (S.queryDirty) markQueryDirty();
  }

  /* ---------------- 命中分布（分钟/秒级柱状图） ---------------- */

  var CHART_STEPS = [1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000, 600000, 1800000, 3600000, 10800000, 86400000];
  var chartCollapsed = false;

  function updateChartVisibility(hasData) {
    $('#chart').classList.toggle('hidden', !hasData || chartCollapsed);
    var toggle = $('#chartToggle');
    toggle.classList.toggle('hidden', !hasData);
    toggle.textContent = chartCollapsed ? '显示分布' : '收起分布';
    toggle.setAttribute('aria-expanded', String(hasData && !chartCollapsed));
  }

  function stepLabel(ms) {
    if (ms < 60000) return (ms / 1000) + ' 秒';
    if (ms < 3600000) return (ms / 60000) + ' 分';
    if (ms < 86400000) return (ms / 3600000) + ' 小时';
    return (ms / 86400000) + ' 天';
  }
  function clockLabel(ms, withDate) {
    var d = new Date(ms);
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    var hms = p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    return withDate ? (p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + hms) : hms;
  }

  /** 按当前已加载的结果算命中分布：跨度越大粒度越粗（跨度窄时就是每秒） */
  function renderChart() {
    var box = $('#chart'), body = $('#chartBody');
    if (!box || !body) return;
    var pts = [];
    (page && page.rows ? page.rows : []).forEach(function (ln) {
      if (!ln._k) return;
      var ms = Date.parse(String(ln._k).replace(' ', 'T'));
      if (isFinite(ms)) pts.push(ms);
    });
    if (!pts.length) {
      updateChartVisibility(false);
      body.innerHTML = '';
      if ($('#chartSub')) $('#chartSub').textContent = '';
      return;
    }
    updateChartVisibility(true);
    var minRaw = Math.min.apply(null, pts), maxRaw = Math.max.apply(null, pts);
    var span = Math.max(maxRaw - minRaw, 1);
    var step = CHART_STEPS[CHART_STEPS.length - 1];
    for (var i = 0; i < CHART_STEPS.length; i++) {
      if (span / CHART_STEPS[i] <= 90) { step = CHART_STEPS[i]; break; }
    }
    var min = Math.floor(minRaw / step) * step;   // 对齐到整粒度，方便点柱子按秒下钻
    var n = Math.floor((maxRaw - min) / step) + 1;
    var counts = [];
    for (var z = 0; z < n; z++) counts.push(0);
    var i2;
    for (i2 = 0; i2 < pts.length; i2++) {
      var idx = Math.floor((pts[i2] - min) / step);
      if (idx >= 0 && idx < n) counts[idx]++;
    }
    var maxC = 1;
    for (i2 = 0; i2 < counts.length; i2++) if (counts[i2] > maxC) maxC = counts[i2];

    body.innerHTML = '';
    var frag = document.createDocumentFragment();
    for (var b = 0; b < n; b++) {
      var bar = document.createElement('button');
      bar.type = 'button';
      bar.className = 'chart-bar' + (counts[b] ? '' : ' zero');
      bar.style.height = counts[b] ? Math.max(6, Math.round(counts[b] / maxC * 100)) + '%' : '2px';
      var a = min + b * step, e2 = a + step;
      bar.title = clockLabel(a, step >= 3600000) + ' ~ ' + clockLabel(e2, step >= 3600000) + '：' + counts[b] + ' 行'
        + (counts[b] ? '（点击查这段）' : '');
      bar.setAttribute('aria-label', bar.title);
      bar.disabled = !counts[b];
      if (counts[b]) {
        bar.addEventListener('click', (function (aa, bb) { return function () { drillTo(aa, bb); }; })(a, e2));
      }
      frag.appendChild(bar);
    }
    body.appendChild(frag);
    if ($('#chartSub')) $('#chartSub').textContent = '每 ' + stepLabel(step) + ' · 峰值 ' + maxC + ' 行';
    var withDate = (maxRaw - minRaw) >= 86400000;
    if ($('#chartFrom')) $('#chartFrom').textContent = clockLabel(min, withDate);
    if ($('#chartTo')) $('#chartTo').textContent = clockLabel(maxRaw, withDate);
  }

  /** 点柱子：把时间窗口切到这一段并重查 */
  var rangeHistory = [];

  function updateRangeBack() {
    var btn = $('#chartBack');
    if (btn) btn.classList.toggle('hidden', !rangeHistory.length);
  }

  function drillTo(a, b) {
    if (S.queryBusy) return;
    rangeHistory.push({ from: $('#sfrom').value, to: $('#sto').value, preset: $('#spreset').value });
    // 服务端上界按秒 + .999 过滤，所以结束时间给「段末前 1 秒」，正好覆盖整段不多带下一秒
    if ($('#sfrom')) $('#sfrom').value = fmtDTS(new Date(a));
    if ($('#sto')) $('#sto').value = fmtDTS(new Date(b - 1000));
    if ($('#spreset')) $('#spreset').value = '';
    syncField($('#sfrom')); syncField($('#sto'));
    S.autoDone = true;
    runSearch(null, true);
  }

  function previousRange() {
    if (S.queryBusy || !rangeHistory.length) return;
    var range = rangeHistory.pop();
    $('#sfrom').value = range.from;
    $('#sto').value = range.to;
    $('#spreset').value = range.preset;
    syncTimeSummary();
    runSearch(null, true);
  }

  function fetchPage() {
    if (!page || page.loading) return;
    page.loading = true;
    var currentPage = page, querySeq = S.querySeq;
    if (!page.rows.length) {
      $('#smeta').textContent = '搜索中…';
    } else if (page.moreBtn) {
      page.moreBtn.textContent = '加载中…';
      page.moreBtn.disabled = true;
    }
    var endDay0 = page.bases[0] ? pageParamsFor(page.bases[0]).get('to') : '';
    var endDay = (endDay0 || todayStr()).slice(0, 10);

    var jobs = page.bases.map(function (b) {
      return api('/api/search?' + pageParamsFor(b).toString())
        .then(function (d) { return { base: b, d: d }; })
        .catch(function (e) { return { base: b, d: { error: String((e && e.message) || e) } }; });
    });

    Promise.all(jobs).then(function (res) {
      if (page !== currentPage || querySeq !== S.querySeq) return;
      page.loading = false;
      if (!page.rows.length) setQueryBusy(false);
      var errs = res.filter(function (r) { return r.d && r.d.error; });
      page.failNote = errs.length && errs.length < res.length
        ? errs.map(function (r) { return svcShort(r.base.svc); }).join('、') + ' 查询失败：' + errs[0].d.error
        : '';
      if (errs.length === res.length) {                 // 全部失败才报错
        page.hasMore = false;
        var msg = errs[0].d.error;
        if (!page.rows.length) {
          setResultsBusy(false);
          resultState('error', '查询失败', msg);
          $('#smeta').textContent = msg;
          setQueryState('error', '查询失败');
          return;
        }
        renderResults(true);
        return;
      }

      var fresh = [];
      var anyFull = false;
      res.forEach(function (r) {
        if (!r.d || r.d.error) return;
        var lines = r.d.lines || [];
        // 服务端按「日志条数」配额：堆栈/续行跟着条目一起返回，所以这里也按条目数算满没满
        var ent = 0;
        lines.forEach(function (ln) { if (parse(ln.text)) ent++; });
        if (ent >= page.perMax || r.d.truncated) anyFull = true;
        if (page.dayExact === undefined && r.d) page.dayExact = r.d.dayExact;
        if (r.d.after) page.after[r.base.svc] = r.d.after;   // 生产 ES 翻页游标
        lines.forEach(function (ln) {
          var k = r.base.svc + '|' + lineKey(ln);
          if (page.keys[k]) return;                     // 跨页/跨服务重叠的同一行
          page.keys[k] = 1;
          ln.svc = r.base.svc;
          ln._k = parse(ln.text) ? sortKeyOf(ln, endDay) : '';   // 没时间戳的行不进时间轴
          fresh.push(ln);
        });
      });

      if (!fresh.length) {
        // 这一页全是已显示过的：游标退一秒再试，兜底收工
        if (anyFull && page.retries < 2) { page.retries++; page.cursor = shiftSeconds(page.cursor, -1); return fetchPage(); }
        page.hasMore = false;
        renderResults(true);
        return;
      }
      page.retries = 0;
      page.rows = page.rows.concat(fresh);
      page.rows.sort(function (a, b) { return a._k < b._k ? 1 : (a._k > b._k ? -1 : 0); });   // 新的在前
      var oldest = null;
      for (var oi = page.rows.length - 1; oi >= 0; oi--) {
        if (page.rows[oi]._k) { oldest = page.rows[oi]; break; }   // 游标只认有时间戳的行
      }
      if (oldest) page.cursor = cursorOf(oldest, endDay);
      page.hasMore = anyFull;   // 任何一个服务还有下一页就继续
      // 第一页（新查询）回到顶部；「加载更多」保持当前位置
      renderResults(page.rows.length > fresh.length);
    });
  }

  /* ---------------- LEVEL 多选过滤 ---------------- */

  var LEVEL_LIST = ['ERROR', 'WARN', 'INFO', 'DEBUG', 'TRACE', 'OTHER'];
  var levelOn = {};
  var levelTouched = false;          // 用户动过才算过滤；默认全选 = 不过滤

  function initLevels() { LEVEL_LIST.forEach(function (l) { levelOn[l] = true; }); }
  function selectedLevels() { return LEVEL_LIST.filter(function (l) { return levelOn[l]; }); }

  /** '' = 不过滤（全选或没动过） */
  function levelParam() {
    var s = selectedLevels();
    if (!s.length || !levelTouched || s.length === LEVEL_LIST.length) return '';
    return s.join(',');
  }

  function updateLevelBtn() {
    var lbl = $('#levelLbl');
    if (!lbl) return;
    var s = selectedLevels();
    lbl.textContent = (!levelTouched || s.length === LEVEL_LIST.length) ? '全部' : (s.length === 1 ? s[0] : s.length + ' 项');
    var btn = $('#levelBtn');
    if (btn && btn.classList) btn.classList.toggle('on', !!levelParam());
  }

  function renderLevelMenu() {
    var menu = $('#levelMenu');
    if (!menu) return;
    menu.innerHTML = '<div class="ptitle">按级别过滤（可多选）</div>';
    LEVEL_LIST.forEach(function (lv) {
      var lab = document.createElement('label');
      var inp = document.createElement('input');
      inp.type = 'checkbox';
      inp.setAttribute('data-lv', lv);
      inp.checked = !!levelOn[lv];
      inp.addEventListener('change', function () {
        if (!inp.checked && selectedLevels().length === 1) { inp.checked = true; return; }   // 至少留一个
        levelOn[lv] = inp.checked;
        levelTouched = true;
        updateLevelBtn();
        markQueryDirty();   // 只改条件，不自动查
        saveQuery();
      });
      lab.appendChild(inp);
      lab.appendChild(el('span', null, lv));
      menu.appendChild(lab);
    });
  }

  function bindLevelMenu() {
    initLevels();
    var menu = $('#levelMenu');
    renderLevelMenu();
    updateLevelBtn();
    var btn = $('#levelBtn');
    if (btn) {
      btn.addEventListener('click', function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        if (menu) { menu.classList.toggle('hidden'); btn.setAttribute('aria-expanded', String(!menu.classList.contains('hidden'))); }
      });
    }
    document.addEventListener('click', function (ev) {
      if (!menu || menu.classList.contains('hidden')) return;
      var t = ev.target;
      if (t && t.closest && (t.closest('#levelMenu') || t.closest('#levelBtn'))) return;
      menu.classList.add('hidden');
      btn.setAttribute('aria-expanded', 'false');
    });
  }

  function runSearch(ev, keepRangeHistory) {
    if (ev) ev.preventDefault();
    if (S.queryBusy) return;
    var svcs = S.selected.slice();
    if (!svcs.length) {
      clearResults();
      return;
    }
    refreshRelativeRange();   // 相对区间（最近 15 分钟…）按"现在"重算，别用上次填的旧时间
    saveQuery();
    if (!validateTimeRange(true)) return;
    selectedKeys.clear();
    syncSelection();
    var querySeq = ++S.querySeq, env = S.env;
    S.queryDirty = false;
    page = null;
    if (!keepRangeHistory) rangeHistory = [];
    updateRangeBack();
    closeSide();
    closeQueryMenus();
    setQueryBusy(true);
    setQueryState('loading', '正在查询');
    // 旧结果留着淡出：先清空再填充会让整块结果闪一下；没有旧结果时才给占位
    if (!($('#results') && $('#results').querySelector('.row'))) resultState('loading', '搜索中…');
    setResultsBusy(true);

    var qv = $('#sq').value.trim();
    var th = $('#sthread').value.trim();
    var tr = $('#strace').value.trim();
    var sfrom = $('#sfrom') ? $('#sfrom').value : '';
    var sto = $('#sto') ? $('#sto').value : '';
    var lv = levelParam();
    var appliedLevels = selectedLevels();
    var perMax = Math.max(60, Math.ceil(MAX_ROWS / svcs.length));   // 多服务时每服务分摊上限

    $('#smeta').textContent = svcs.length > 1 ? ('搜索中…（' + svcs.length + ' 个服务）') : '搜索中…';

    Promise.all(svcs.map(function (svc) {
      return fetchTargets(svc).then(function (files) { return { svc: svc, files: files }; });
    })).then(function (list) {
      if (querySeq !== S.querySeq) return;
      var noFile = list.filter(function (x) { return !x.files.length; }).map(function (x) { return x.svc; });
      var usable = list.filter(function (x) { return x.files.length > 0; });
      if (!usable.length) {
        setQueryBusy(false); setResultsBusy(false);
        setQueryState('error', '没有可查的日志文件');
        resultState('empty', '该服务下没有可查询的日志文件',
          '已检查默认核心文件（可由 CORE_FILES 配置）；服务：' + noFile.join('，'));
        return;
      }
      var bases = usable.map(function (x) {
        var p = new URLSearchParams();
        p.set('env', env);
        p.set('service', x.svc);
        if (x.files.length >= 2) p.set('files', x.files.join(','));
        else if (x.files.length === 1) p.set('file', x.files[0]);
        if (qv) p.set('q', qv);
        if (th) p.set('thread', th);
        if (tr) p.set('trace', tr);
        if (sfrom) p.set('from', sfrom);
        if (sto) p.set('to', sto);
        if (lv) p.set('levels', lv);
        p.set('max', String(perMax));
        return { svc: x.svc, params: p };
      });
      if (!bases.length) { setQueryBusy(false); setResultsBusy(false); resultState('empty', '没有可查的服务'); setQueryState('empty', '没有可查的服务'); return; }
      page = { bases: bases, env: env, query: qv, levels: appliedLevels, levelParam: lv, perMax: perMax, rows: [], keys: {}, cursor: '', after: {}, loading: false, hasMore: true, retries: 0, dayExact: undefined };
      fetchPage();
    }).catch(function (e) {
      if (querySeq !== S.querySeq) return;
      setQueryBusy(false);
      setResultsBusy(false);
      resultState('error', '请求失败', String(e && e.message || e));
      $('#smeta').textContent = '请求失败';
      setQueryState('error', '查询失败');
    });
  }
  /* ---------------- side panel ---------------- */

  var sideRequest = 0;

  function updateSideLayout() {
    var side = $('#side');
    if (side.classList.contains('hidden')) return;
    var main = side.parentNode;
    // 先按抽屉测量完整表格；并排后给正文至少留 560px。
    main.classList.remove('side-inline');
    var message = $('#results .row .c-msg') || $('.thead .c-msg');
    var width = Math.min(640, Math.max(480, window.innerWidth * .32));
    var inline = !!(message && message.getBoundingClientRect && message.getBoundingClientRect().width - width >= 560);
    main.classList.toggle('side-inline', inline);
    if (!inline && side.getAttribute('aria-modal') !== 'true') {
      closeQueryMenus();
      $('#sideClose').focus();
    }
    side.setAttribute('role', inline ? 'complementary' : 'dialog');
    side.setAttribute('aria-modal', String(!inline));
  }

  function openSide(title) {
    sideRequest++;
    var s = $('#side');
    s.classList.remove('hidden');
    s.setAttribute('aria-hidden', 'false');
    $('#sideBackdrop').classList.remove('hidden');
    $('#sideTitle').textContent = title;
    var body = $('#sideBody');
    body.innerHTML = '';
    updateSideLayout();
    updateMessagePreviews();
    $('#sideClose').focus();
    return body;
  }
  function closeSide() {
    sideRequest++;
    $('#side').classList.add('hidden');
    $('#side').setAttribute('aria-hidden', 'true');
    $('#side').parentNode.classList.remove('side-inline');
    $('#side').removeAttribute('aria-modal');
    $('#sideBackdrop').classList.add('hidden');
    if (selEl) {
      selEl.classList.remove('current');
      var op = selEl.querySelector('.c-op');
      if (op) { op.setAttribute('aria-expanded', 'false'); op.focus(); }
      selEl = null;
    }
    scheduleReadingLayout();
  }
  function block(title, text, cls) {
    var b = el('div', 'block');
    b.appendChild(el('div', 'block-title', title));
    b.appendChild(el('div', cls, text));
    return b;
  }
  function fact(k, v) {
    var d = el('div');
    d.appendChild(el('dt', null, k));
    var dd = el('dd', null, v);
    dd.title = v;
    d.appendChild(dd);
    return d;
  }

  function openDetail(e, row) {
    if (selEl) {
      selEl.classList.remove('current');
      var oldOp = selEl.querySelector('.c-op');
      if (oldOp) oldOp.setAttribute('aria-expanded', 'false');
    }
    selEl = row;
    if (row) {
      row.classList.add('current');
      var op = row.querySelector('.c-op');
      if (op) op.setAttribute('aria-expanded', 'true');
    }

    var body = openSide('日志详情');
    var head = el('div', 'dhead');
    head.appendChild(el('span', 'dbadge ' + e.level, e.level));
    head.appendChild(el('span', 'dtime', (e.day ? e.day + ' ' : '') + e.time));
    if (e.loc) head.appendChild(el('span', 'dtime', e.loc));
    body.appendChild(head);

    var facts = el('dl', 'facts');
    facts.appendChild(fact('thread', e.thread || '—'));
    facts.appendChild(fact('logger', e.logger || '—'));
    var traceFact = fact('trace-id', e.trace || '—');
    traceFact.className = 'fact-wide';
    facts.appendChild(traceFact);
    if (e.svc) facts.appendChild(fact('service', svcShort(e.svc)));
    if (e.file) facts.appendChild(fact('source', e.file + (e.line ? ' : ' + e.line : '')));

    var message = block('消息', e.msg, 'msg');
    body.appendChild(message);
    if (e.cont.length) body.appendChild(block('堆栈 / 续行', e.cont.join('\n'), 'msg'));
    body.appendChild(facts);

    var acts = el('div', 'actions');
    var bThread = el('button', 'btn', '仅按此线程搜');
    bThread.title = '清空关键词和 trace-id，按此线程查询';
    bThread.disabled = !e.thread;
    bThread.addEventListener('click', function () {
      $('#sq').value = ''; $('#strace').value = '';
      $('#sthread').value = e.thread;
      syncField($('#sq')); syncField($('#sthread')); syncField($('#strace'));
      runSearch(); closeSide();
    });
    var bTrace = el('button', 'btn', '仅按此 trace-id 搜');
    bTrace.title = '清空关键词和线程，按此 trace-id 查询';
    bTrace.disabled = !e.trace;
    bTrace.addEventListener('click', function () {
      $('#sq').value = ''; $('#sthread').value = '';
      $('#strace').value = e.trace;
      syncField($('#sq')); syncField($('#sthread')); syncField($('#strace'));
      runSearch(); closeSide();
    });
    var bCopy = el('button', 'btn ghost', '复制原文');
    var copyTimer = 0;
    bCopy.addEventListener('click', function () {
      copyText(e.raw).then(function (ok) {
        bCopy.textContent = ok ? '已复制' : '复制失败';
        bCopy.classList.toggle('copy-success', ok);
        bCopy.classList.toggle('copy-error', !ok);
        clearTimeout(copyTimer);
        copyTimer = setTimeout(function () {
          bCopy.textContent = '复制原文';
          bCopy.classList.remove('copy-success');
          bCopy.classList.remove('copy-error');
        }, 1200);
      });
    });
    var bCtx = null;
    if (e.file) {
      bCtx = el('button', 'btn ghost', '查看上下文');
      bCtx.addEventListener('click', function () { openContext({ file: e.file, line: e.line, svc: e.svc, ts: e.ts, text: e.msg }); });
    }
    acts.appendChild(bThread); acts.appendChild(bTrace);
    if (bCtx) acts.appendChild(bCtx);
    acts.appendChild(bCopy);
    body.insertBefore(acts, message);

    var raw = el('details', 'block raw-block');
    raw.appendChild(el('summary', 'block-title', '原始行'));
    raw.appendChild(el('div', 'raw', e.raw));
    body.appendChild(raw);
  }

  function openContext(ln) {
    var body = openSide(ln.file + (ln.line ? ' : ' + ln.line : ''));
    var request = sideRequest;
    body.appendChild(el('div', 'block-title', '上下文 ±25 条'));
    var wrap = el('div', 'block');
    wrap.style.padding = '6px 0';
    body.appendChild(wrap);
    var p = new URLSearchParams({ env: S.env, service: ln.svc || S.service, file: ln.file, line: String(ln.line || 0), n: '25' });
    if (ln.ts) p.set('ts', String(ln.ts));        // 生产 ES：按 @timestamp 前后各取 N 条
    api('/api/context?' + p.toString()).then(function (r) {
      if (request !== sideRequest) return;
      wrap.innerHTML = '';
      if (r.error) { wrap.appendChild(el('div', 'empty error', r.error)); return; }
      var frag = document.createDocumentFragment();
      var hitDone = false;
      (r.lines || []).forEach(function (text, i) {
        var no = (r.from || 1) + i;
        // SSH 行用行号定位；ES 行没有行号，用原文高亮一次
        var isHit = ln.line ? no === ln.line : (!hitDone && text === ln.text);
        if (isHit) hitDone = true;
        var row = el('div', 'ctx' + (isHit ? ' hit' : ''));
        row.appendChild(el('span', 'ln', String(no)));
        row.appendChild(el('span', null, text));
        frag.appendChild(row);
      });
      wrap.appendChild(frag);
      var hit = wrap.querySelector('.ctx.hit');
      if (hit) hit.scrollIntoView({ block: 'center' });
    }).catch(function (e) {
      if (request !== sideRequest) return;
      wrap.innerHTML = '';
      wrap.appendChild(el('div', 'empty error', '上下文读取失败：' + (e && e.message || e)));
    });
  }

  

  /* ---------------- events ---------------- */

  /** 把某一列的值带进搜索框并重查 */
  function applyColFilter(field, e) {
    if (field === 'thread') $('#sthread').value = e.thread || '';
    else if (field === 'logger') $('#sq').value = e.logger || '';
    else if (field === 'trace') $('#strace').value = e.trace || '';
    syncField($('#sq')); syncField($('#sthread')); syncField($('#strace'));
    runSearch();
  }

  /** 点搜索/回车时：如果当前选的是相对区间（最近 15 分钟等），把起止时间刷新到"现在" */
  function refreshRelativeRange() {
    var key = $('#spreset') ? $('#spreset').value : '';
    if (!key) return;
    var r = presetRange(key);
    if ($('#sfrom')) $('#sfrom').value = fmtDT(r.from);
    if ($('#sto')) $('#sto').value = fmtDT(r.to);
    syncField($('#sfrom')); syncField($('#sto'));
  }

  /** 重置：清空所有条件，回到「最近 15 分钟」 */
  function resetAll() {
    ['sq', 'sthread', 'strace'].forEach(function (id) { if ($('#' + id)) $('#' + id).value = ''; });
    levelTouched = false;
    LEVEL_LIST.forEach(function (l) { levelOn[l] = true; });
    renderLevelMenu();
    updateLevelBtn();
    var r = presetRange('15m');
    if ($('#spreset')) $('#spreset').value = '15m';
    if ($('#sfrom')) $('#sfrom').value = fmtDT(r.from);
    if ($('#sto')) $('#sto').value = fmtDT(r.to);
    ['sq', 'sthread', 'strace', 'sfrom', 'sto'].forEach(function (id) { syncField($('#' + id)); });
    S.autoDone = true;
    runSearch();
  }

  /** 当前条件拼成可分享的链接（和 readDeepLink 的参数一致） */
  function shareUrl() {
    var u = new URLSearchParams();
    if (S.env) u.set('env', S.env);                  // 测试/生产：链接要能还原环境
    if (S.selected.length) u.set('svc', S.selected.join(','));
    var from = $('#sfrom') ? $('#sfrom').value : '';
    var to = $('#sto') ? $('#sto').value : '';
    if (from) u.set('from', from);
    if (to) u.set('to', to);
    var q = $('#sq') ? $('#sq').value.trim() : '';
    if (q) u.set('q', q);
    var th = $('#sthread') ? $('#sthread').value.trim() : '';
    if (th) u.set('thread', th);
    var tr = $('#strace') ? $('#strace').value.trim() : '';
    if (tr) u.set('trace', tr);
    var lv = levelParam();
    if (lv) u.set('levels', lv);
    var base = '';
    try {
      if (typeof location !== 'undefined' && location.origin) base = location.origin + location.pathname;
    } catch (e) {}
    return base + '?' + u.toString();
  }

  /** 复制到剪贴板：优先 Clipboard API，不可用/被拒时退回 execCommand。返回 Promise<boolean> */
  function copyText(t) {
    var s = String(t == null ? '' : t);

    function viaExec() {
      try {
        var ta = document.createElement('textarea');
        ta.value = s;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        ta.style.top = '0';
        document.body.appendChild(ta);
        ta.select();
        try { ta.setSelectionRange(0, s.length); } catch (e2) {}
        var ok = false;
        try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
        document.body.removeChild(ta);
        return !!ok;
      } catch (e2) { return false; }
    }

    var nav = typeof navigator !== 'undefined' ? navigator : null;
    var secure = true;
    try { secure = (typeof isSecureContext === 'undefined') ? true : !!isSecureContext; } catch (e3) { secure = true; }
    if (nav && nav.clipboard && nav.clipboard.writeText && secure) {
      try {
        var p = nav.clipboard.writeText(s);
        if (p && typeof p.then === 'function') {
          return p.then(function () { return true; }, function () { return viaExec(); });
        }
        return Promise.resolve(true);
      } catch (e4) { /* 落到 execCommand */ }
    }
    return Promise.resolve(viaExec());
  }

  /** 「分享链接」按钮：把当前条件拼成链接复制到剪贴板（不改地址栏） */
  function bindShare() {
    var btn = $('#sShare');
    if (!btn) return;
    var label = btn.textContent || '分享链接';
    var timer = 0;
    btn.addEventListener('click', function (ev) {
      if (ev && ev.preventDefault) ev.preventDefault();
      var url = shareUrl();
      btn.title = url;                       // 悬停能看到完整链接
      copyText(url).then(function (ok) {
        btn.textContent = ok ? '已复制' : '复制失败';
        if (ok) btn.classList.add('on'); else btn.classList.remove('on');
        clearTimeout(timer);
        timer = setTimeout(function () { btn.textContent = label; btn.classList.remove('on'); }, 1500);
      });
    });
  }

  function bindSearch() {
    $('#sform').addEventListener('submit', runSearch);
    var resetBtn = $('#sreset');
    if (resetBtn) resetBtn.addEventListener('click', function () { resetAll(); });

    Array.prototype.forEach.call(document.querySelectorAll('[data-clear]'), function (btn) {
      btn.addEventListener('click', function (ev) {
        if (ev && ev.preventDefault) ev.preventDefault();
        var id = btn.dataset.clear;
        var inp = $('#' + id);
        if (!inp) return;
        inp.value = '';
        syncField(inp);
        inp.focus();
        markQueryDirty();
        saveQuery();
      });
    });
    ['sq', 'sthread', 'strace', 'sfrom', 'sto'].forEach(function (id) { syncField($('#' + id)); });
    ['sq', 'sthread', 'strace'].forEach(function (id) {
      $('#' + id).addEventListener('input', function () { syncField($('#' + id)); markQueryDirty(); saveQuery(); });
    });
    $('#chartBack').addEventListener('click', previousRange);
    $('#chartToggle').addEventListener('click', function () {
      chartCollapsed = !chartCollapsed;
      renderChart();
    });

    // 结果行：展开堆栈 / 列小按钮 / 详情
    function onRowClick(ev) {
      var t = ev.target;
      var fd = t.closest ? t.closest('.fold') : null;
      if (fd) {
        var r = fd.closest('.row');
        var en = r ? entryOf.get(r) : null;
        if (en) {
          var focused = document.activeElement === fd;
          if (fd.getAttribute && fd.getAttribute('data-k') === 'msg') en.msgExpanded = !en.msgExpanded;
          else en.expanded = true;
          var nu = rowEl(en);
          if (selEl === r) {
            nu.classList.add('current'); selEl = nu;
            var selectedOp = nu.querySelector('.c-op');
            if (selectedOp) selectedOp.setAttribute('aria-expanded', 'true');
          }
          r.replaceWith(nu);
          syncSelection();
          updateMessagePreviews(nu);
          var nextOp = nu.querySelector('.c-op');
          var nextToggle = nu.querySelector('.msg-toggle');
          if (focused) {
            if (fd.getAttribute('data-k') === 'msg' && nextToggle && !nextToggle.classList.contains('hidden')) nextToggle.focus();
            else if (nextOp) nextOp.focus();
          }
        }
        return;
      }
      var cb = t.closest ? t.closest('.cb') : null;
      if (cb) {
        var rw0 = cb.closest('.row');
        var en0 = rw0 ? entryOf.get(rw0) : null;
        if (en0) applyColFilter(cb.dataset.f, en0);
        return;
      }
      var op = t.closest ? t.closest('.c-op') : null;
      if (op) {
        var row2 = op.closest('.row');
        if (row2 && entryOf.has(row2)) openDetail(entryOf.get(row2), row2);
      }
    }
    $('#results').addEventListener('click', onRowClick);

    $('#sideClose').addEventListener('click', closeSide);
    $('#sideBackdrop').addEventListener('click', closeSide);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { closeSide(); closeQueryMenus(); }
      if (e.key === 'Tab' && !$('#side').parentNode.classList.contains('side-inline') && !$('#side').classList.contains('hidden')) {
        var buttons = $('#side').querySelectorAll('button:not(:disabled),summary');
        var first = buttons[0], last = buttons[buttons.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    });
  }

  /** 服务选择：搜索框 + 下拉 */
  function bindSvcPicker() {
    var btn = $('#svcBtn');
    var menu = $('#svcMenu');
    var inp = $('#svcSearch');
    if (!btn || !menu) return;

    function openMenu(openIt) {
      menu.classList.toggle('hidden', !openIt);
      btn.setAttribute('aria-expanded', String(openIt));
      if (openIt) {
        S.svcFilter = '';
        if (inp) { inp.value = ''; inp.focus(); }
        renderServices();
      }
    }
    btn.addEventListener('click', function (ev) {
      if (ev && ev.stopPropagation) ev.stopPropagation();
      openMenu(menu.classList.contains('hidden'));
    });
    if (inp) {
      inp.addEventListener('input', function () { S.svcFilter = inp.value.trim(); renderServices(); });
      inp.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') {                       // 回车选第一个匹配
          ev.preventDefault();
          var first = $('#svcList').firstElementChild;
          if (first && first.dataset && first.dataset.svc) toggleSelection(first.dataset.svc);
        } else if (ev.key === 'Escape') {
          openMenu(false);
          btn.focus();
        }
      });
    }
    var rf = $('#refreshSvc');
    if (rf) rf.addEventListener('click', function () { loadServices(true); });

    document.addEventListener('click', function (ev) {
      if (menu.classList.contains('hidden')) return;
      var t = ev.target;
      if (t && t.closest && (t.closest('#svcMenu') || t.closest('#svcBtn'))) return;
      openMenu(false);
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && !menu.classList.contains('hidden')) openMenu(false);
    });
  }


  /* ---------------- theme ---------------- */

  function currentTheme() {
    var root = document.documentElement;
    return root && root.getAttribute && root.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
  }

  function setTheme(t) {
    var root = document.documentElement || document.body;
    if (root && root.setAttribute) {
      if (root.classList) root.classList.add('no-anim');
      root.setAttribute('data-theme', t);
      if (root.classList) {
        requestAnimationFrame(function () {
          requestAnimationFrame(function () { root.classList.remove('no-anim'); });
        });
      }
    }
    try { localStorage.setItem('lb-theme', t); } catch (e) {}
    var b = $('#themeBtn');
    if (b) { b.title = t === 'dark' ? '切换到浅色主题' : '切换到深色主题'; b.setAttribute('aria-label', b.title); }
  }

  function bindTheme() {
    var b = $('#themeBtn');
    if (b) b.addEventListener('click', function () { setTheme(currentTheme() === 'light' ? 'dark' : 'light'); });
    setTheme(currentTheme());
  }

  /* ---------------- 列宽拖拽 ---------------- */

  var COLW = { svc: '--w-svc', time: '--w-time', level: '--w-level', thread: '--w-thread', trace: '--w-trace', src: '--w-src' };
  var COLW_MIN = { svc: 80, time: 150, level: 44, thread: 60, trace: 52, src: 70 };
  var colwSaved = {};

  function persistColw() {
    try { localStorage.setItem('lb-colw', JSON.stringify(colwSaved)); } catch (e) {}
  }

  function startResize(ev, cell, col) {
    if (ev.preventDefault) ev.preventDefault();
    if (ev.stopPropagation) ev.stopPropagation();
    var startX = ev.clientX;
    var startW = cell.getBoundingClientRect ? cell.getBoundingClientRect().width : 120;
    var min = COLW_MIN[col] || 52;
    if (document.body && document.body.classList) document.body.classList.add('resizing');

    function onMove(e2) {
      var w = Math.max(min, Math.round(startW + (e2.clientX - startX)));
      colwSaved[col] = w;
      document.documentElement.style.setProperty(COLW[col], w + 'px');
      scheduleReadingLayout();
    }
    function onUp() {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      if (document.body && document.body.classList) document.body.classList.remove('resizing');
      persistColw();
    }
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  function bindColResize() {
    try { colwSaved = JSON.parse(localStorage.getItem('lb-colw') || '{}') || {}; } catch (e) { colwSaved = {}; }
    // 列的含义变过，旧的存档宽度作废：source 改紧凑写法、timestamp 现在带年月日、logger 列已删除
    var staleColw = false;
    try {
      if (localStorage.getItem('lb-colw-version') !== '2') {
        ['src', 'time', 'logger'].forEach(function (k) {
          if (colwSaved[k] != null) { delete colwSaved[k]; staleColw = true; }
        });
        localStorage.setItem('lb-colw-version', '2');
      }
    } catch (e) {}
    if (staleColw) persistColw();
    Object.keys(colwSaved).forEach(function (k) {
      if (COLW[k] && isFinite(colwSaved[k])) document.documentElement.style.setProperty(COLW[k], Math.max(COLW_MIN[k], colwSaved[k]) + 'px');
    });

    Array.prototype.forEach.call(document.querySelectorAll('.thead [data-col]'), function (cell) {
      var col = cell.getAttribute('data-col');
      if (!COLW[col] || (cell.querySelector && cell.querySelector('.col-resize'))) return;
        var h = el('span', 'col-resize');
        h.title = '拖动调整列宽（双击恢复默认）';
      h.addEventListener('mousedown', function (ev) { startResize(ev, cell, col); });
      h.addEventListener('click', function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); });
      h.addEventListener('dblclick', function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        document.documentElement.style.removeProperty(COLW[col]);
        delete colwSaved[col];
        persistColw();
        scheduleReadingLayout();
      });
      cell.appendChild(h);
    });
  }

  /* ---------------- 列显示开关 ---------------- */

  // 顺序与表头一致；默认收起辅助列，用户明确选择过的列继续保留。
  var COL_META = [
    { k: 'time', label: 'timestamp' },
    { k: 'level', label: 'level' },
    { k: 'svc', label: 'service' },
    { k: 'src', label: 'source' },
    { k: 'thread', label: 'thread' },
    { k: 'trace', label: 'trace-id' },
    { k: 'msg', label: 'message' },
  ];
  var hiddenCols = {};

  function colPreferenceKey() { return 'lb-hidecols'; }

  function readColPreferences() {
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem(colPreferenceKey()) || 'null'); } catch (e) {}
    hiddenCols = saved && typeof saved === 'object' && Object.keys(saved).length ? saved : { src: true, thread: true };
  }

  function isColHidden(key) {
    if (key === 'svc' && !Object.prototype.hasOwnProperty.call(hiddenCols, key)) return !!(page && page.bases.length === 1);
    return !!hiddenCols[key];
  }

  function applyColVisibility() {
    var v = $('#viewSearch');
    if (v && v.classList) COL_META.forEach(function (c) { v.classList.toggle('hide-' + c.k, isColHidden(c.k)); });
    if (v) v.style.setProperty('--table-gaps', (COL_META.filter(function (c) { return !isColHidden(c.k); }).length + 1) * 12 + 'px');
    Array.prototype.forEach.call(document.querySelectorAll('#colMenu input[data-colk]'), function (inp) {
      inp.checked = !isColHidden(inp.getAttribute('data-colk'));
    });
    try { localStorage.setItem(colPreferenceKey(), JSON.stringify(hiddenCols)); } catch (e) {}
    scheduleReadingLayout();
  }

  function renderColMenu() {
    var menu = $('#colMenu');
    if (!menu) return;
    menu.innerHTML = '<div class="ptitle">显示列</div>';
    COL_META.forEach(function (c) {
      var lab = document.createElement('label');
      var inp = document.createElement('input');
      inp.type = 'checkbox';
      inp.setAttribute('data-colk', c.k);
      inp.checked = !isColHidden(c.k);
      inp.addEventListener('change', function () {
        hiddenCols[c.k] = !inp.checked;
        applyColVisibility();
        renderColMenu();
      });
      lab.appendChild(inp);
      lab.appendChild(el('span', null, c.label));
      menu.appendChild(lab);
    });
  }

  function bindColMenu() {
    readColPreferences();
    var menu = $('#colMenu');
    if (menu) renderColMenu();
    var btn = $('#colBtn');
    if (btn) {
      btn.addEventListener('click', function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        if (menu) { menu.classList.toggle('hidden'); btn.setAttribute('aria-expanded', String(!menu.classList.contains('hidden'))); }
      });
    }
    document.addEventListener('click', function (ev) {
      if (!menu || menu.classList.contains('hidden')) return;
      var t = ev.target;
      if (t && t.closest && (t.closest('#colMenu') || t.closest('#colBtn'))) return;
      menu.classList.add('hidden');
      btn.setAttribute('aria-expanded', 'false');
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && menu && !menu.classList.contains('hidden')) menu.classList.add('hidden');
    });
    applyColVisibility();
  }

  /* ---------------- 时间快捷区间 ---------------- */

  /** 快捷区间的起止时间（相对时间按"现在"重算） */
  function presetRange(key) {
    var now = new Date();
    var f = new Date(now.getTime());
    var to = new Date(now.getTime());
    if (key === '15m') f = new Date(now.getTime() - 15 * 60000);
    else if (key === '1h') f = new Date(now.getTime() - 60 * 60000);
    else if (key === '6h') f = new Date(now.getTime() - 6 * 60 * 60000);
    else if (key === '3d') f = new Date(now.getTime() - 3 * 24 * 60 * 60000);
    else if (key === '7d') f = new Date(now.getTime() - 7 * 24 * 60 * 60000);
    else if (key === 'today') { f = new Date(now.getTime()); f.setHours(0, 0, 0, 0); }
    else if (key === 'yday') {
      f = new Date(now.getTime()); f.setDate(f.getDate() - 1); f.setHours(0, 0, 0, 0);
      to.setTime(f.getTime()); to.setHours(23, 59, 59, 0);
    }
    return { from: f, to: to };
  }

  function applyPreset(key) {
    clearTimeErrors();
    if (!key) {
      $('#timeDetail').open = false;
      syncTimeSummary();
      markQueryDirty();
      saveQuery();
      $('#sfrom').focus();
      return;
    }
    var r = presetRange(key);
    $('#sfrom').value = fmtDT(r.from);
    $('#sto').value = fmtDT(r.to);
    syncField($('#sfrom')); syncField($('#sto'));
    S.autoDone = true;
    markQueryDirty();
    saveQuery();
    syncTimeSummary();
    $('#timeDetail').open = false;
    $('#rangeSummary').focus();
  }

  function timeQueryDayLimit() {
    for (var i = 0; i < S.envs.length; i++) {
      if (S.envs[i].id === S.env) return Number(S.envs[i].maxQueryDays) || 0;
    }
    return 0;
  }

  function updateTimeLimitHint() {
    var hint = $('#timeLimitHint');
    if (!hint) return;
    var limit = timeQueryDayLimit();
    hint.textContent = limit ? '最多覆盖 ' + limit + ' 个日期（含起止日期）' : '';
    hint.classList.toggle('hidden', !limit);
  }

  function clearTimeErrors() {
    ['sfrom', 'sto'].forEach(function (id) {
      var input = $('#' + id);
      input.removeAttribute('aria-invalid');
      input.removeAttribute('aria-describedby');
      if (input.setCustomValidity) input.setCustomValidity('');
    });
    $('#timeError').textContent = '';
    $('#timeError').classList.add('hidden');
  }

  function showTimeError(input, message, focus) {
    var error = $('#timeError');
    var field = input.closest('.time-range-field');
    if (field) field.appendChild(error);
    error.textContent = message;
    error.classList.remove('hidden');
    input.setAttribute('aria-invalid', 'true');
    input.setAttribute('aria-describedby', 'timeError');
    if (input.setCustomValidity) input.setCustomValidity(message);
    if (focus) input.focus();
    return false;
  }

  function validateTimeRange(focus) {
    clearTimeErrors();
    var from = $('#sfrom');
    var to = $('#sto');
    var inputs = [from, to];
    for (var i = 0; i < inputs.length; i++) {
      var input = inputs[i];
      if ((input.validity && input.validity.badInput) || (input.value && !isFinite(new Date(input.value).getTime()))) {
        return showTimeError(input, '请输入完整、有效的时间', focus);
      }
      if (input.validity && input.validity.stepMismatch) return showTimeError(input, '时间请精确到秒', focus);
    }
    if (from.value && to.value && new Date(to.value).getTime() < new Date(from.value).getTime()) {
      return showTimeError(to, '结束时间不能早于开始时间', focus);
    }
    var limit = timeQueryDayLimit();
    if (limit && from.value && to.value) {
      var startDay = Date.parse(from.value.slice(0, 10) + 'T00:00:00Z');
      var endDay = Date.parse(to.value.slice(0, 10) + 'T00:00:00Z');
      if ((endDay - startDay) / 86400000 + 1 > limit) {
        return showTimeError(to, '本环境每次最多覆盖 ' + limit + ' 个日期，请缩小时间范围', focus);
      }
    }
    return true;
  }

  function closeQueryMenus() {
    [['svcMenu', 'svcBtn'], ['levelMenu', 'levelBtn'], ['colMenu', 'colBtn']].forEach(function (pair) {
      $('#' + pair[0]).classList.add('hidden');
      $('#' + pair[1]).setAttribute('aria-expanded', 'false');
    });
    var time = $('#timeDetail');
    var focusInTime = time.open && document.activeElement && document.activeElement.closest && document.activeElement.closest('#timeDetail');
    time.open = false;
    if (focusInTime) $('#rangeSummary').focus();
  }

  function bindTimeRange() {
    $('#sform').addEventListener('invalid', function (ev) {
      if (['sfrom', 'sto'].indexOf(ev.target.id) < 0) return;
      ev.preventDefault();
      validateTimeRange(true);
    }, true);
    var sel = $('#spreset');
    if (sel) sel.addEventListener('change', function () { applyPreset(sel.value); });
    Array.prototype.forEach.call(document.querySelectorAll('#timeDetail [data-time-preset]'), function (button) {
      button.addEventListener('click', function () {
        sel.value = button.getAttribute('data-time-preset');
        applyPreset(sel.value);
      });
    });
    // 手动改时间后，快捷项回到「自定义」，避免显示与实际不符
    ['#sfrom', '#sto'].forEach(function (sel2) {
      var el2 = $(sel2);
      if (el2) el2.addEventListener('input', function () {
        if ($('#spreset')) $('#spreset').value = '';
        syncField(el2);
        validateTimeRange(false);
        markQueryDirty();
        saveQuery();
      });
    });
    var clr = $('#sclear');
    if (clr) {
      clr.addEventListener('click', function () {
        $('#sfrom').value = '';
        $('#sto').value = '';
        $('#spreset').value = '';
        clearTimeErrors();
        syncField($('#sfrom')); syncField($('#sto'));
        markQueryDirty();
        saveQuery();
      });
    }
    document.addEventListener('click', function (ev) {
      if (ev.target.closest && !ev.target.closest('#timeDetail') && !ev.target.closest('#spreset')) $('#timeDetail').open = false;
    });
    syncTimeSummary();
  }

  /* ---------------- boot ---------------- */

  /** URL 里带的查询条件（可分享链接）：?svc=dir:a,dir:b&from=&to=&q=&thread=&trace=&levels= */
  function readDeepLink() {
    var out = null;
    try {
      if (typeof location === 'undefined' || !location.search) return null;
      var u = new URLSearchParams(location.search);
      if (!u.get('svc') && !u.get('from') && !u.get('to') && !u.get('q')) return null;
      out = {
        env: u.get('env') || '',
        svcs: (u.get('svc') || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean).slice(0, MAX_SVC),
        sq: u.get('q') || '', thread: u.get('thread') || '', trace: u.get('trace') || '',
        from: u.get('from') || '', to: u.get('to') || '',
        levels: (u.get('levels') || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean),
      };
    } catch (e) { return null; }
    return out;
  }

  /** 把 URL 条件填进表单；返回是否真的用上了 */
  function applyDeepLink() {
    var dl = S.deepLink;
    if (!dl) return false;
    if ($('#sq')) $('#sq').value = dl.sq;
    if ($('#sthread')) $('#sthread').value = dl.thread;
    if ($('#strace')) $('#strace').value = dl.trace;
    if (dl.sq) syncField($('#sq'));
    if (dl.thread) syncField($('#sthread'));
    if (dl.trace) syncField($('#strace'));
    if (dl.from || dl.to) {
      if ($('#spreset')) $('#spreset').value = '';
      if ($('#sfrom')) $('#sfrom').value = dl.from;
      if ($('#sto')) $('#sto').value = dl.to;
      syncField($('#sfrom')); syncField($('#sto'));
    }
    if (dl.levels.length) {
      levelTouched = true;
      LEVEL_LIST.forEach(function (l) { levelOn[l] = dl.levels.indexOf(l) >= 0; });
      if (!selectedLevels().length) LEVEL_LIST.forEach(function (l) { levelOn[l] = true; });
      renderLevelMenu();
      updateLevelBtn();
    }
    return true;
  }

  function boot() {
    if (window.addEventListener) window.addEventListener('resize', scheduleReadingLayout);
    bindSearch();
    bindShare();
    bindSvcPicker();
    bindLevelMenu();
    bindTheme();
    bindColResize();
    var sl = $('#sourceCopy');
    if (sl) sl.addEventListener('click', function () {
      copyText(sl.title || ($('#src') ? $('#src').textContent : '')).then(function (ok) {
        showActionFeedback('sourceFeedback', ok ? '数据源已复制' : '复制失败', ok ? 'success' : 'error');
      });
    });
    bindColMenu();
    bindSelection();
    bindTimeRange();
    S.deepLink = readDeepLink();
    S.savedQuery = null;   // 恢复"当前环境那一份"要等 /api/config 确定环境后（每个环境各存一份）

    api('/api/config').then(function (c) {
      if (c.brand) applyBrand(c.brand);
      if (c.coreFiles && c.coreFiles.length) CORE_FILES = c.coreFiles.slice();
      S.envs = c.envs || [];
      var saved = null;
      try { saved = localStorage.getItem('lb-env'); } catch (e) {}
      var hit = S.envs.filter(function (x) { return x.id === saved; })[0];
      var dlEnv = S.deepLink && S.deepLink.env;
      var dlHit = dlEnv ? S.envs.filter(function (x) { return x.id === dlEnv; })[0] : null;
      if (dlHit) { hit = dlHit; try { localStorage.setItem('lb-env', dlHit.id); } catch (e) {} }   // 分享链接里的环境优先
      S.env = hit ? hit.id : (c.defaultEnv || (S.envs[0] && S.envs[0].id) || '');
      if (!S.deepLink) S.savedQuery = restoreQuery(S.env);   // 只恢复当前环境自己那一份条件
      buildEnvSwitch();
      loadServices();
    }).catch(function () { loadServices(); });
  }

  document.addEventListener('DOMContentLoaded', boot);
})();


/* ---------------- 首次配置向导（独立模块，不影响看板逻辑） ---------------- */
(function setupWizard() {
  function boot() {
  var box = document.getElementById('setupView');
  if (!box) return;

  var listEl = document.getElementById('setupList');
  var msgEl = document.getElementById('setupMsg');
  var envs = [];

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }


  /* ---- 品牌区（可选） ---- */
  var brandEls = {
    name: document.getElementById('brandName'),
    sub: document.getElementById('brandSub'),
    icon: document.getElementById('brandIcon'),
    color: document.getElementById('brandColor'),
    pvMark: document.getElementById('brandPreview'),
    pvName: document.getElementById('brandPreviewName'),
    pvSub: document.getElementById('brandPreviewSub'),
  };

  function readBrand() {
    return {
      name: brandEls.name ? brandEls.name.value.trim() : '',
      sub: brandEls.sub ? brandEls.sub.value.trim() : '',
      icon: brandEls.icon ? brandEls.icon.value.trim() : '',
      color: brandEls.color ? brandEls.color.value : '',
    };
  }

  function paintBrand() {
    var b = readBrand();
    if (brandEls.pvName) brandEls.pvName.textContent = b.name || 'XX公司';
    if (brandEls.pvSub) brandEls.pvSub.textContent = b.sub || '';
    var m = brandEls.pvMark;
    if (!m) return;
    m.textContent = '';
    m.style.backgroundImage = '';
    m.style.outline = '';
    m.style.border = '';
    if (/^(https?:|data:|\/)/i.test(b.icon)) {
      m.style.backgroundImage = 'url(' + JSON.stringify(b.icon) + ')';
      m.style.backgroundColor = 'transparent';
      m.style.outline = '1px solid var(--line)';
      m.style.outlineOffset = '-1px';
    } else {
      m.style.backgroundColor = b.color || 'var(--accent)';
      if (b.icon) m.textContent = b.icon.slice(0, 2);
    }
    if (m.textContent) m.style.color = '#fff';
  }

  var upBtn = document.getElementById('brandUploadBtn');
  var upInput = document.getElementById('brandUpload');
  if (upBtn && upInput) {
    upBtn.addEventListener('click', function () { upInput.click(); });
    upInput.addEventListener('change', function () {
      var f = upInput.files && upInput.files[0];
      if (!f) return;
      if (f.size > 200 * 1024) {
        if (msgEl) { msgEl.className = 'setup-msg bad'; msgEl.textContent = '图片太大（' + Math.round(f.size / 1024) + ' KB），请控制在 200 KB 内'; }
        upInput.value = '';
        return;
      }
      var reader = new FileReader();
      reader.onload = function () {
        brandEls.icon.value = String(reader.result || '');
        paintBrand();
        if (msgEl) { msgEl.className = 'setup-msg'; msgEl.textContent = '已载入图片（' + Math.round(f.size / 1024) + ' KB）'; }
      };
      reader.readAsDataURL(f);
      upInput.value = '';
    });
  }

  if (brandEls.name) {
    ['name', 'sub', 'icon', 'color'].forEach(function (k) {
      var el = brandEls[k];
      if (el) { el.addEventListener('input', paintBrand); el.addEventListener('change', paintBrand); }
    });
    paintBrand();
  }

  function fillBrand(b) {
    if (!b || !brandEls.name) return;
    brandEls.name.value = b.name || '';
    brandEls.sub.value = b.sub || '';
    brandEls.icon.value = b.icon || '';
    if (brandEls.color) brandEls.color.value = /^#[0-9a-f]{6}$/i.test(b.color || '') ? b.color : '#2f6fed';
    paintBrand();
  }

  var ID_MAP = { '测试': 'test', '预生产': 'pre', '生产': 'prod', '开发': 'dev', '预发布': 'staging', '本地': 'local' };

  function deriveId(label, i) {
    var t = String(label || '').trim();
    if (!t) return '';
    if (ID_MAP[t]) return ID_MAP[t];
    var g = t.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
    return g || ('env' + (i + 1));
  }

  function blank(transport) {
    return {
      id: '', label: '', transport: transport || 'ssh',
      sshHost: '', sshPort: '22', via: '', root: '', layout: 'nested',
      kibana: '', host: '', port: '9200', index: 'log*', exclude: '',
      user: '', pass: '', insecure: '',
    };
  }

  function field(key, label, value, opts) {
    opts = opts || {};
    var required = opts.required ? '<span class="req">*</span>' : '';
    var input = opts.options
      ? '<select data-k="' + key + '">' + opts.options.map(function (o) {
          return '<option value="' + esc(o[0]) + '"' + (String(value) === String(o[0]) ? ' selected' : '') + '>' + esc(o[1]) + '</option>';
        }).join('') + '</select>'
      : '<input data-k="' + key + '" value="' + esc(value) + '" placeholder="' + esc(opts.ph || '') + '"' + (opts.type ? ' type="' + opts.type + '"' : '') + '>';
    if (opts.type === 'password') {
      input = '<span class="se-passwrap">' + input + '<button type="button" class="se-eye" data-eye="1" title="显示/隐藏密码">显示</button></span>';
    }
    return '<label class="se-field"><span>' + label + ' ' + required + '</span>' + input + '</label>';
  }

  function cardHtml(e, i) {
    var tLabel = e.transport === 'ssh' ? 'SSH' : (e.transport === 'kibana' ? 'Kibana 代理' : 'ES 直连');
    var head = '<div class="se-head"><strong>环境 ' + (i + 1) + '</strong>' +
      '<span class="se-tag">' + tLabel + '</span>' +
      (envs.length > 1 ? '<button class="btn ghost tiny se-del" type="button" data-del="' + i + '">删除</button>' : '') + '</div>';
    var common = field('id', '环境 id', e.id, { required: true, ph: '如 test / prod' }) +
      field('label', '显示名称', e.label, { ph: '如 测试 / 生产' }) +
      field('transport', '数据来源', e.transport, { options: [['ssh', 'SSH（日志文件）'], ['kibana', 'Kibana 代理（ES）'], ['es', 'ES 直连']] });
    var body = '';
    if (e.transport === 'ssh') {
      body = field('sshHost', 'SSH 目标（本地能直连的机器）', e.sshHost, { required: true, ph: 'user@host' }) +
        field('sshPort', 'SSH 端口', e.sshPort, { ph: '22' }) +
        field('via', '第二跳目标（走跳板才填）', e.via, { ph: 'user@internal-host' }) +
        field('root', '日志根目录', e.root, { required: true, ph: '/data/logs' }) +
        field('layout', '目录结构', e.layout, { options: [['nested', '每服务一个子目录'], ['auto', '目录 + 平铺文件']] }) +
        (e.layout === 'auto' ? field('exclude', '排除文件（正则，可选）', e.exclude, { ph: 'access\\.log$' }) : '');
    } else {
      body = (e.transport === 'kibana'
        ? field('kibana', 'Kibana 地址', e.kibana, { required: true, ph: 'https://kibana.example.com' })
        : field('host', 'ES 地址', e.host, { required: true, ph: 'es.example.com' }) +
          field('port', 'ES 端口', e.port, { ph: '9200' })) +
        field('index', '索引模式', e.index, { ph: 'log*' }) +
        field('user', '用户名', e.user, { required: true }) +
        field('pass', '密码', e.pass, { required: true, type: 'password' }) +
        field('root', '日志路径前缀', e.root, { required: true, ph: '/data/logs' }) +
        (e.transport === 'es'
          ? '<label class="se-check"><input type="checkbox" data-k="insecure" data-bool="1"' + (String(e.insecure) === '1' ? ' checked' : '') + '><span>跳过 TLS 证书校验（自签证书时勾选）</span></label>'
          : '');
    }
    var hint = e.transport === 'ssh'
      ? '<div class="se-hint">' + (e.via
          ? '两跳：本机 → ' + esc(e.sshHost || 'SSH 目标') + '（跳板）→ ' + esc(e.via) + '（目标）'
          : '单跳：本机直接连 ' + esc(e.sshHost || 'SSH 目标')) + '</div>'
      : '';
    return '<div class="se-card" data-i="' + i + '">' + head +
      '<div class="se-grid">' + common + body + '</div>' + hint +
      '<div class="se-foot"><button class="btn ghost tiny" type="button" data-test="' + i + '" style="border:1px solid var(--line2)">测试连接</button>' +
      '<span class="se-result" data-res="' + i + '"></span></div></div>';
  }

  function render() {
    listEl.innerHTML = envs.map(cardHtml).join('');
  }

  function readCard(i) {
    var card = listEl.querySelector('.se-card[data-i="' + i + '"]');
    if (!card) return;
    Array.prototype.forEach.call(card.querySelectorAll('[data-k]'), function (el) {
      envs[i][el.getAttribute('data-k')] = el.value;
    });
  }

  function readAll() { envs.forEach(function (_, i) { readCard(i); }); }

  listEl.addEventListener('input', function (ev) {
    var k = ev.target.getAttribute && ev.target.getAttribute('data-k');
    if (!k) return;
    var card = ev.target.closest('.se-card');
    if (!card) return;
    var i = +card.getAttribute('data-i');
    envs[i][k] = ev.target.value;
    if (k === 'id') envs[i].idTouched = true;
    if (k === 'label' && !envs[i].idTouched) {
      var gen = deriveId(ev.target.value, i);
      if (gen && envs[i].id !== gen) {
        envs[i].id = gen;
        var idInp = card.querySelector('[data-k="id"]');
        if (idInp) idInp.value = gen;
      }
    }
    if (card.classList) card.classList.remove('se-err');
  });

  listEl.addEventListener('change', function (ev) {
    var k = ev.target.getAttribute && ev.target.getAttribute('data-k');
    if (!k) return;
    if (ev.target.getAttribute('data-bool')) envs[+ev.target.closest('.se-card').getAttribute('data-i')][k] = ev.target.checked ? '1' : '';
    var card = ev.target.closest('.se-card');
    if (!card) return;
    var i = +card.getAttribute('data-i');
    envs[i][k] = ev.target.value;
    if (k === 'transport' || k === 'layout') render();
  });

  listEl.addEventListener('click', function (ev) {
    var eye = ev.target.closest && ev.target.closest('[data-eye]');
    if (eye) {
      var wrap = eye.parentNode;
      var inp = wrap.querySelector('input');
      if (inp) {
        inp.type = inp.type === 'password' ? 'text' : 'password';
        eye.textContent = inp.type === 'password' ? '显示' : '隐藏';
      }
      return;
    }
    var del = ev.target.closest && ev.target.closest('[data-del]');
    if (del) {
      readAll();
      envs.splice(+del.getAttribute('data-del'), 1);
      if (!envs.length) envs.push(blank('ssh'));
      render();
      return;
    }
    var test = ev.target.closest && ev.target.closest('[data-test]');
    if (test) {
      var i = +test.getAttribute('data-test');
      readCard(i);
      var res = listEl.querySelector('[data-res="' + i + '"]');
      res.className = 'se-result';
      res.textContent = '测试中…';
      fetch('/api/setup/test', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ env: envs[i] }),
      }).then(function (r) { return r.json(); }).then(function (d) {
        res.className = 'se-result ' + (d.ok ? 'ok' : 'bad');
        if (d.ok) { res.textContent = d.detail; }
        else {
          var list = d.errors || [];
          res.textContent = '失败：' + (list.length ? list[0] : (d.error || d.detail)) +
            (list.length > 1 ? ('（共 ' + list.length + ' 项待填）') : '');
        }
      }).catch(function (e) {
        res.className = 'se-result bad';
        res.textContent = '失败：' + e.message;
      });
    }
  });

  document.getElementById('setupAdd').addEventListener('click', function () {
    readAll();
    envs.push(blank('ssh'));
    render();
  });

  function domTransport(i) {
    var card = listEl.querySelector('.se-card[data-i="' + i + '"]');
    var sel = card && card.querySelector('[data-k="transport"]');
    var t = sel ? sel.value : envs[i].transport;
    if (t) envs[i].transport = t;      // 以页面为准，顺手同步回状态
    return t;
  }

  function validateClient() {
    var errs = [];
    var seen = {};
    envs.forEach(function (e, i) {
      var card = listEl.querySelector('.se-card[data-i="' + i + '"]');
      if (card && card.classList) card.classList.remove('se-err');
      var msg = '';
      var tp = domTransport(i);
      var id = String(e.id || '').trim();
      if (!id) msg = '缺少环境 id';
      else if (!/^[A-Za-z0-9._-]+$/.test(id)) msg = 'id 只能包含字母、数字、点、下划线、横线';
      else if (seen[id]) msg = 'id 重复：「' + id + '」';
      else if (tp === 'ssh') {
        if (!String(e.sshHost || '').trim()) msg = '缺少 SSH 目标';
        else if (!String(e.root || '').trim()) msg = '缺少日志根目录';
      } else if (tp === 'kibana') {
        if (!String(e.kibana || '').trim()) msg = '缺少 Kibana 地址';
        else if (!String(e.user || '').trim()) msg = '缺少用户名';
        else if (!String(e.pass || '').trim()) msg = '缺少密码';
      } else {
        if (!String(e.host || '').trim()) msg = '缺少 ES 地址';
        else if (!String(e.user || '').trim()) msg = '缺少用户名';
        else if (!String(e.pass || '').trim()) msg = '缺少密码';
      }
      if (id) seen[id] = 1;
      if (msg) {
        errs.push({ i: i, msg: msg });
        if (card && card.classList) card.classList.add('se-err');
      }
    });
    return errs;
  }

  document.getElementById('setupSave').addEventListener('click', function () {
    readAll();
    var errs = validateClient();
    if (errs.length) {
      msgEl.className = 'setup-msg bad';
      msgEl.textContent = '环境 ' + (errs[0].i + 1) + '：' + errs[0].msg + (errs.length > 1 ? ('（共 ' + errs.length + ' 处待填）') : '');
      var card = listEl.querySelector('.se-card[data-i="' + errs[0].i + '"]');
      if (card && card.scrollIntoView) card.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return;
    }
    msgEl.className = 'setup-msg';
    msgEl.textContent = '保存中…';
    fetch('/api/setup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ envs: envs, brand: readBrand(), force: forceSetup }),
    }).then(function (r) { return r.json().then(function (d) { return { status: r.status, d: d }; }); })
      .then(function (x) {
        if (x.status === 200 && x.d.ok) {
          msgEl.className = 'setup-msg ok';
          msgEl.textContent = '已保存，正在刷新…';
          setTimeout(function () { location.reload(); }, 600);
        } else {
          msgEl.className = 'setup-msg bad';
          msgEl.textContent = x.d.error || '保存失败';
        }
      }).catch(function (e) {
        msgEl.className = 'setup-msg bad';
        msgEl.textContent = '保存失败：' + e.message;
      });
  });

  var forceSetup = false;
  try { forceSetup = new URLSearchParams(location.search).get('setup') === '1'; } catch (e) {}
  fetch('/api/setup' + (forceSetup ? '?setup=1' : '')).then(function (r) { return r.json(); }).then(function (d) {
    if (!d.needed) return;                       // 已配置，直接进看板
    if (d.current && d.current.length) {
      envs = d.current.map(function (x) {
        var b = blank(x.transport || 'ssh');
        ['id', 'label', 'transport', 'sshHost', 'sshPort', 'via', 'root', 'layout', 'exclude',
         'kibana', 'host', 'port', 'index', 'user', 'pass'].forEach(function (k) {
          if (x[k] !== undefined && x[k] !== null) b[k] = String(x[k]);
        });
        b.insecure = x.insecure ? '1' : '';
        b.idTouched = true;      // 回填的 id 不随名称自动改写
        return b;
      });
    } else {
      envs = [blank('ssh')];
    }
    render();
    fillBrand(d.brand);
    box.classList.remove('hidden');
    document.body.classList.add('setup-mode');
    if (!d.editable) {
      msgEl.className = 'setup-msg bad';
      msgEl.textContent = '配置写入只允许从本机（127.0.0.1）访问，请在本机打开这个页面完成初始化。';
    }
  }).catch(function () {});
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();

