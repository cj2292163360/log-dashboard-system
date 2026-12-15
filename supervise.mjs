import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const tmp = path.join(dir, '.tmp');
const logPath = path.join(tmp, 'service.log');

// 以 SYSTEM 身份开机运行时，ssh 默认去找 systemprofile\.ssh，
// 这里用 config.local.json 的 HOME_DIR 把 HOME/USERPROFILE 指回真实用户目录。
let localCfg = {};
try { localCfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.local.json'), 'utf8')); } catch (e) {}
const homeDir = localCfg.HOME_DIR || '';
try { fs.mkdirSync(tmp, { recursive: true }); } catch (e) {}

function note(s) {
  try { fs.appendFileSync(logPath, s + '\r\n'); } catch (e) {}
}

function run() {
  note('[' + new Date().toISOString() + '] start server.mjs');
  const out = path.join(tmp, 'server-' + Date.now() + '.out');
  let fd = null;
  try { fd = fs.openSync(out, 'a'); } catch (e) {}
  const opts = {
    cwd: dir,
    env: {
      ...process.env,
      ...(homeDir ? { HOME: homeDir, USERPROFILE: homeDir } : {}),
      BIND: process.env.BIND || '0.0.0.0',
      PORT: process.env.PORT || '7801',
    },
    stdio: fd === null ? ['ignore', 'ignore', 'ignore'] : ['ignore', fd, fd],
    windowsHide: true,
  };
  let child;
  try { child = spawn(process.execPath, [path.join(dir, 'server.mjs')], opts); }
  catch (e) { note('spawn 失败: ' + e.message); setTimeout(run, 2000); return; }
  child.on('error', (e) => note('child error: ' + e.message));
  child.on('exit', (code, sig) => {
    note('[' + new Date().toISOString() + '] exit code=' + code + ' sig=' + (sig || '-') + ' → 2s 后重启');
    if (fd !== null) { try { fs.closeSync(fd); } catch (e) {} }
    setTimeout(run, 2000);
  });
}
run();
