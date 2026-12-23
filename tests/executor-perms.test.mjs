/**
 * tests/executor-perms.test.mjs —— 执行器权限收窄回归
 *
 * 用 node --permission 模拟宿主起 App 的方式，验证：
 *  1. 只给「宿主 home + 执行器所在目录」读写权限时，enable 仍能跑通（无 ERR_ACCESS_DENIED）
 *  2. 不给写权限时，执行器写不进宿主（权限模型确实生效，不是摆设）
 *
 * 只在支持 --permission 的环境跑（Node >= 20）；不支持则跳过（退出 0）。
 */
import { buildFakeHome, cleanup, readCss, DUAL_MANUAL } from './_harness.mjs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const EXEC = join(REPO, 'patch', 'scripts', 'wardrobe-exec.mjs');

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '  -> ' + detail : '')); }
};

// 探测 --permission 是否可用
const probe = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', '-e', '0'], { encoding: 'utf8' });
if (probe.status !== 0 && /bad option|not allowed|unknown/i.test((probe.stderr || '') + (probe.stdout || ''))) {
  console.log('  skip 当前 Node 不支持 --permission');
  process.exit(0);
}

function runWithPerm(home, extraPerm, args) {
  const hanaHome = join(home, '.hanako');
  return spawnSync(process.execPath, [
    '--permission', '--allow-child-process',
    ...extraPerm,
    EXEC, '--hana-home', hanaHome, ...args,
  ], { encoding: 'utf8', cwd: REPO });
}

console.log('[1] 收窄到 home + 执行器目录：enable 跑通');
{
  const { home } = buildFakeHome({ packages: [DUAL_MANUAL], pending: [{ id: 'p1', op: 'enable', packId: DUAL_MANUAL.packId }] });
  const hanaHome = join(home, '.hanako');
  const r = runWithPerm(home, [
    `--allow-fs-read=${hanaHome}`, `--allow-fs-read=${REPO}`,
    `--allow-fs-write=${hanaHome}`,
  ], ['--apply']);
  check('退出码 0', r.status === 0, (r.stderr || '').slice(0, 400));
  check('无 ERR_ACCESS_DENIED', !/ERR_ACCESS_DENIED/.test(r.stderr + r.stdout), (r.stderr || '').slice(0, 400));
  check('CSS 落地', !!readCss(home, 'hana-dual-manual-dark.css'));
  cleanup(home);
}

console.log('[2] 不给写权限：执行器写不进宿主');
{
  const { home } = buildFakeHome({ packages: [DUAL_MANUAL], pending: [{ id: 'p2', op: 'enable', packId: DUAL_MANUAL.packId }] });
  const hanaHome = join(home, '.hanako');
  const r = runWithPerm(home, [
    `--allow-fs-read=${hanaHome}`, `--allow-fs-read=${REPO}`,
  ], ['--apply']);
  check('被权限模型拒绝（非 0 退出或报 ACCESS_DENIED）', r.status !== 0 || /ERR_ACCESS_DENIED/.test(r.stderr + r.stdout), `status=${r.status}`);
  check('CSS 未落地', !readCss(home, 'hana-dual-manual-dark.css'));
  cleanup(home);
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
