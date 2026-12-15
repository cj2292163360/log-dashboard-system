import fs from 'node:fs';
const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const js = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const css = fs.readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');

// 导出确认等浮层的 ID 在 JS 模板中创建；只检查选择器，避免把颜色当成 ID。
const ids = new Set([...(html + js).matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
const used = new Set([...js.matchAll(/(?:\$|querySelector|querySelectorAll)\(\s*['"]#([A-Za-z0-9_-]+)/g)].map((m) => m[1]));
const missing = [...used].filter((i) => !ids.has(i));
console.log('html ids:', ids.size, '| js refs:', used.size);
console.log(missing.length ? 'MISSING IDS: ' + missing.join(', ') : 'all referenced ids exist');

const unusedIds = [...ids].filter((i) => !used.has(i));
if (unusedIds.length) console.log('ids not used by js:', unusedIds.join(', '));

const classes = new Set([...js.matchAll(/el\('div', '([a-z-]+)'/g)].map((m) => m[1]));
const notInCss = [...classes].filter((c) => !css.includes('.' + c));
console.log(notInCss.length ? 'classes without css: ' + notInCss.join(', ') : 'class names covered by css');

const routes = [...new Set([...js.matchAll(/'(\/api\/[a-z]+)/g)].map((m) => m[1]))];
const srv = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
const missingRoutes = routes.filter((r) => !srv.includes("'" + r + "'"));
console.log(missingRoutes.length ? 'MISSING ROUTES: ' + missingRoutes.join(', ') : 'all api routes implemented: ' + routes.join(' '));
process.exit(missing.length || notInCss.length || missingRoutes.length ? 1 : 0);
