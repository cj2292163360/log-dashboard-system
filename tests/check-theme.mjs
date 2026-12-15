// 主题完整性检查: 令牌是否齐全、是否有漏改的硬编码颜色
import fs from 'node:fs';
const css = fs.readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');

const rootBlock = (css.match(/:root, \[data-theme="dark"\]\{([\s\S]*?)\n\}/) || [])[1] || '';
const lightBlock = (css.match(/\[data-theme="light"\]\{([\s\S]*?)\n\}/) || [])[1] || '';
const parse = (b) => new Set([...b.matchAll(/--([a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
const dark = parse(rootBlock);
const light = parse(lightBlock);
console.log('dark tokens:', dark.size, '| light overrides:', light.size);

const used = new Set([...css.matchAll(/var\(--([a-z0-9-]+)\)/gi)].map((m) => m[1]));
const defined = parse(css); // 列宽和布局变量定义在结果容器中。
const missing = [...used].filter((t) => !defined.has(t));
console.log(missing.length ? 'UNDEFINED TOKENS: ' + missing.join(', ') : 'all used tokens defined');

// 非令牌区里的硬编码颜色（排除品牌渐变与主按钮的固定色）
const outside = css
  .replace(/:root, \[data-theme="dark"\]\{[\s\S]*?\n\}/, '')
  .replace(/\[data-theme="light"\]\{[\s\S]*?\n\}/, '');
const hard = [];
outside.split('\n').forEach((line, i) => {
  if (/brand \.mark|btn\.primary|box-shadow/.test(line)) return;
  const m = line.match(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g);
  if (m) hard.push((i + 1) + ': ' + line.trim().slice(0, 90));
});
console.log(hard.length ? 'HARDCODED COLORS:\n' + hard.join('\n') : 'no hardcoded colors outside tokens');

// 关键：浅色主题必须覆盖这些"会决定观感"的令牌
const mustOverride = ['bg','panel','text','strong','msg','time','thread','logger','traceid','line','input-bg','hover','row-hover','err','warn','info','mark-bg','mark-fg'];
const gaps = mustOverride.filter((t) => !light.has(t));
console.log(gaps.length ? 'LIGHT THEME MISSING: ' + gaps.join(', ') : 'light theme covers all key tokens');
process.exit(missing.length || hard.length || gaps.length ? 1 : 0);
