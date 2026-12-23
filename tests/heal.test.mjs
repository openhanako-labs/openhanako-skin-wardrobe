/**
 * tests/heal.test.mjs —— 自愈模式 + 停用撤干净（v0.8.2 增强）
 *
 * 覆盖：
 *  1. heal 按 pending 账本把「最后状态是 enable」但宿主缺失的包幂等补装
 *  2. heal 二次运行 no-op（幂等）
 *  3. 闸门 skin-state.json enabled=false → 一个字都不写
 *  4. disable 撤干净：注册表 / renderer CSS / App 侧 CSS / 历史 .disabled 都不留孤儿
 */
import {
  buildFakeHome, runExec, cleanup, readCss, themeJsPath, DUAL_MANUAL, OLD_PACKAGE,
} from './_harness.mjs';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '  -> ' + detail : '')); }
};

const appData = (home) => join(home, '.hanako', 'app-data', 'skin-wardrobe');
const themesDir = (home) => join(home, '.hanako', 'artifacts', 'renderer', '9.9.9', 'themes');
const appThemesDir = (home) => join(home, '.hanako', 'artifacts', 'server', '9.9.9', 'desktop', 'dist-renderer', 'themes');

const lastJson = (stdout) => {
  const line = stdout.trim().split('\n').filter(Boolean).pop() || '';
  try { return JSON.parse(line); } catch { return null; }
};

console.log('[1] heal 幂等补装');
{
  const { home } = buildFakeHome({
    packages: [OLD_PACKAGE],
    pending: [{ id: 'h1', op: 'enable', packId: OLD_PACKAGE.packId, done: true, result: 'enabled hana-luna-old' }],
  });
  const r = runExec(home, ['heal', '--apply']);
  const j = lastJson(r.stdout);
  check('heal 退出码 0', r.code === 0, r.stderr);
  check('识别 missing 一条', !!(j && j.missing && j.missing.length === 1), r.stdout.slice(-300));
  check('CSS 已补装（renderer）', existsSync(join(themesDir(home), 'hana-luna-old.css')));
  check('CSS 已补装（App 侧）', existsSync(join(appThemesDir(home), 'hana-luna-old.css')));
  const r2 = runExec(home, ['heal', '--apply']);
  const j2 = lastJson(r2.stdout);
  check('二次 heal 无 missing（幂等）', !!(j2 && Array.isArray(j2.missing) && j2.missing.length === 0), r2.stdout.slice(-300));
  cleanup(home);
}

console.log('[2] 闸门关闭（skin-state.enabled=false）不写任何东西');
{
  const { home } = buildFakeHome({
    packages: [OLD_PACKAGE],
    pending: [{ id: 'h2', op: 'enable', packId: OLD_PACKAGE.packId, done: true, result: 'enabled hana-luna-old' }],
  });
  writeFileSync(join(appData(home), 'skin-state.json'), JSON.stringify({ enabled: false }), 'utf8');
  const r = runExec(home, ['heal', '--apply']);
  const j = lastJson(r.stdout);
  check('暂停：退出码 0', r.code === 0, r.stderr);
  check('暂停：paused=true', !!(j && j.paused === true), r.stdout.slice(-300));
  check('暂停：未写 CSS', !existsSync(join(themesDir(home), 'hana-luna-old.css')));
  cleanup(home);
}

console.log('[3] disable 撤干净（不留孤儿）');
{
  const { home } = buildFakeHome({
    packages: [DUAL_MANUAL],
    pending: [{ id: 'e1', op: 'enable', packId: DUAL_MANUAL.packId }],
  });
  const r1 = runExec(home, ['--apply']);
  check('先 enable 成功', r1.code === 0, r1.stderr);
  // 造一个历史 .disabled 孤儿
  writeFileSync(join(themesDir(home), 'hana-dual-manual-dark.css.disabled'), 'old', 'utf8');
  // 追加 disable 待办
  const p = join(appData(home), 'pending.json');
  const list = JSON.parse(readFileSync(p, 'utf8'));
  list.push({ id: 'd1', op: 'disable', packId: DUAL_MANUAL.packId, themeId: 'hana-dual-manual' });
  writeFileSync(p, JSON.stringify(list, null, 2), 'utf8');

  const r2 = runExec(home, ['--apply']);
  const themeJs = readFileSync(themeJsPath(home), 'utf8');
  check('disable 退出码 0', r2.code === 0, r2.stderr);
  check('renderer CSS 已删', !existsSync(join(themesDir(home), 'hana-dual-manual-dark.css')) && !existsSync(join(themesDir(home), 'hana-dual-manual-light.css')));
  check('历史 .disabled 已清', !existsSync(join(themesDir(home), 'hana-dual-manual-dark.css.disabled')));
  check('App 侧 CSS 已删', !existsSync(join(appThemesDir(home), 'hana-dual-manual-dark.css')));
  check('注册表两条已摘', !/hana-dual-manual-dark/.test(themeJs) && !/hana-dual-manual-light/.test(themeJs));
  const done = JSON.parse(readFileSync(p, 'utf8')).find((x) => x.id === 'd1');
  check('result 逐项回报', !!(done && /disabled/.test(done.result || '') && /reg=/.test(done.result || '')), done && done.result);
  cleanup(home);
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
