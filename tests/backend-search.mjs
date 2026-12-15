// 后端查询回归。提取实际函数并模拟传输层，不启动 HTTP、SSH 或 Elasticsearch。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');

function functionSource(name) {
  const start = source.search(new RegExp('(?:async )?function ' + name + '\\('));
  assert.ok(start >= 0, 'missing function ' + name);
  const end = source.indexOf('\n}', start);
  assert.ok(end >= 0, 'missing function end ' + name);
  return source.slice(start, end + 2);
}

const functions = ['assertSeg', 'parseSvc', 'getEnv', 'esIso', 'localDayOf', 'esSearch', 'prefixOf', 'normTime', 'parseDT', 'nextDay', 'splitDays', 'grepSearch', 'envSummary'];
const extracted = [
  source.match(/^const MAX_QUERY_DAYS = .*;$/m)[0],
  "const SAFE_SEG = /^[A-Za-z0-9._-]+$/;",
  "const ES_ENT = /^[0-9]{2}:[0-9]{2}:[0-9]{2}[.,]/;",
  ...functions.map(functionSource),
].join('\n');

function sandbox(outputs = []) {
  const commands = [];
  const esBodies = [];
  const envs = {
    test: { label: '测试', root: '/logs', sshHost: 'mock', sshPort: 22 },
    prod: { label: '生产', type: 'es', root: '/logs', kibana: 'https://mock', index: 'log*' },
  };
  const context = vm.createContext({
    ENVS: envs,
    ENV_IDS: Object.keys(envs),
    process: { env: {} },
    console,
    q: value => "'" + String(value).replace(/'/g, "'\\''") + "'",
    run: async (_env, command) => {
      commands.push(command);
      assert.ok(outputs.length, 'unexpected SSH operation');
      return { code: 0, out: outputs.shift(), err: '' };
    },
    esRequest: async (_env, _path, body) => {
      esBodies.push(body);
      return { hits: { hits: [] } };
    },
  });
  vm.runInContext(extracted, context, { filename: 'server-query-functions.js' });
  return { context, commands, esBodies };
}

let checks = 0;
function check(condition, label) {
  assert.ok(condition, label);
  checks++;
  console.log('  OK   ' + label);
}

function log(file, line, time, message) {
  return file + ':' + line + ':' + time + ' [main] INFO demo.Some - [run:1] - [traceId=test] - ' + message;
}

{
  const { context } = sandbox();
  const summaries = context.envSummary();
  check(summaries.find(env => env.id === 'test').maxQueryDays === 16, 'SSH 元数据公开 16 个日期上限');
  check(summaries.find(env => env.id === 'prod').maxQueryDays === null, 'ES 不套用 SSH 日期上限');
  const days = context.splitDays('2026-11-26', '10:00:00', '2026-12-11', '11:00:00');
  check(days.length === 16 && days[15].day === '2026-12-11', '16 个日期完整覆盖到结束日期');
  assert.throws(() => context.splitDays('2026-11-25', '10:00:00', '2026-12-11', '11:00:00'), /最多覆盖 16/);
  checks++;
}

{
  const { context, commands } = sandbox();
  await assert.rejects(context.grepSearch({ env: 'test', service: 'dir:svc', file: 'info.log', from: '2026-11-25T10:00:00', to: '2026-12-11T11:00:00' }), /最多覆盖 16/);
  check(commands.length === 0, '超限范围在 SSH 执行前拒绝');
  await assert.rejects(context.grepSearch({ env: 'test', service: 'dir:svc', file: 'info.log', from: '2026-12-11T11:00:00', to: '2026-12-11T10:00:00' }), /不能早于/);
  check(commands.length === 0, '同日倒序范围在 SSH 执行前拒绝');
}

{
  const candidates = [];
  for (let day = 26; day <= 30; day++) candidates.push(log('info.2026-11-' + day + '.0.log', 10, '23:59:00.000', 'older November'));
  for (let day = 1; day <= 10; day++) candidates.push(log('info.2026-12-' + String(day).padStart(2, '0') + '.0.log', 10, '23:59:00.000', 'older December'));
  candidates.push(log('info.2026-12-11.0.log', 10, '00:01:00.000', 'newest midnight'));
  candidates.push('info.2026-12-11.0.log:11:    at demo.Some.run(Some.java:1)');
  const { context, commands } = sandbox(['__LB_TODAY__:2026-12-11\n' + candidates.join('\n')]);
  const result = await context.grepSearch({ env: 'test', service: 'dir:svc', file: 'info.log', from: '2026-11-26T00:00:00', to: '2026-12-11T11:00:00', max: 1 });
  check(result.lines.length === 2 && result.lines[0].text.includes('newest midnight'), '跨日全局配额保留最新日期的日志');
  check(result.lines[0].day === '2026-12-11' && result.lines[1].day === '2026-12-11', '条目和续行携带分片日期');
  check(result.lines[1].text.includes('at demo.Some'), '截取条目时保留完整堆栈');
  check(result.truncated === true, '较旧候选被配额截断时继续支持翻页');
  // 此前的全局 head 在排序前丢掉较新日期，候选合并必须越过这个裁剪点。
  check(!/\}\s*\|\s*head -n/.test(commands[0]), '日期候选合并不在排序前执行全局 head');
}

{
  const { context } = sandbox(['__LB_TODAY__:2026-12-11\n' + [
    log('info.2026-12-10.0.log', 10, '23:59:00.000', 'older shard'),
    log('info.log', 10, '00:01:00.000', 'remote live'),
  ].join('\n')]);
  const result = await context.grepSearch({ env: 'test', service: 'dir:svc', file: 'info.log', from: '2026-12-10T23:00:00', to: '2026-12-11T01:00:00', max: 1 });
  check(result.lines[0].file === 'info.log' && result.lines[0].day === '2026-12-11', 'live 文件使用远端当天日期排序');
}

{
  const { context, commands } = sandbox(['', log('flat.log', 10, '10:30:00.000', 'undated flat')]);
  const result = await context.grepSearch({ env: 'test', service: 'file:flat.log', file: 'flat.log', from: '2026-12-10T10:00:00', to: '2026-12-10T11:00:00', max: 2 });
  check(result.dayExact === false && !('day' in result.lines[0]), '非日期滚动文件不编造日志日期');
  check(commands.length === 2, '平铺文件探测后沿用单日时间过滤');
}

{
  const { context, commands } = sandbox(['flat.log.2026-12-10.0', '__LB_TODAY__:2026-12-11\n' + [
    log('flat.log.2026-12-10.0', 10, '23:59:00.000', 'older flat shard'),
    log('flat.log.2026-12-11.0', 10, '00:01:00.000', 'newer flat shard'),
  ].join('\n')]);
  const result = await context.grepSearch({ env: 'test', service: 'file:flat.log', file: 'flat.log', from: '2026-12-10T23:00:00', to: '2026-12-11T01:00:00', max: 1 });
  check(result.lines[0].text.includes('newer flat shard'), '平铺日期分片按完整日期排序');
  check(commands[1].includes("run '2026-12-11' '00:00:00.000' '01:00:00.999' 0"), '平铺日期任务传入正确的时间参数');
}

{
  const { context, esBodies } = sandbox();
  await context.esSearch({ env: 'prod', service: 'dir:svc', from: '2026-12-11T10:00:00', to: '2026-12-11T10:00:01', max: 2 });
  let range = esBodies[0].query.bool.filter[0].range['@timestamp'];
  check(range.lte === new Date(new Date('2026-12-11T10:00:01').getTime() + 999).toISOString(), 'ES 结束时间包含整秒的全部毫秒');
  check(range.gte === new Date('2026-12-11T10:00:00').toISOString(), 'ES 开始时间保持秒的起点');
  await context.esSearch({ env: 'prod', service: 'dir:svc', to: '2026-12-11T10:00:01.123' });
  range = esBodies[1].query.bool.filter[0].range['@timestamp'];
  check(range.lte === new Date('2026-12-11T10:00:01.123').toISOString(), '明确输入毫秒时保留精度');
  await context.esSearch({ env: 'prod', service: 'dir:svc' });
  range = esBodies[2].query.bool.filter[0].range['@timestamp'];
  check(range.gte === 'now-15m' && range.lte === 'now', '缺省 ES 时间范围沿用默认最近 15 分钟');
  const previousCalls = esBodies.length;
  const reversed = await context.esSearch({ env: 'prod', service: 'dir:svc', from: '2026-12-11T11:00:00', to: '2026-12-11T10:00:00' });
  check(reversed.error.includes('不能早于') && esBodies.length === previousCalls, 'ES 倒序范围在远端执行前拒绝');
}

console.log('\nALL PASS (' + checks + ' checks)');
