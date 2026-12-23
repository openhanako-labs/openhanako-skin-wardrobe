/**
 * tests/apply-command.test.mjs —— apply 子命令两种调用形式都识别
 *
 * 回归历史 bug：旧实现只看 process.argv[2]，而入口实际把 --hana-home 放最前，
 * 导致 `--hana-home <home> apply --theme <id>` 这条真正常用的写法永远进不到 apply 分支。
 * 两个形式都应把宿主 user/preferences.json 的 appearance.theme 改成目标主题。
 */
import { buildFakeHome, runExec, cleanup, OLD_PACKAGE } from './_harness.mjs';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '  -> ' + detail : '')); }
};

const prefsPath = (home) => join(home, '.hanako', 'user', 'preferences.json');
const readTheme = (home) => {
  try { return JSON.parse(readFileSync(prefsPath(home), 'utf8')).appearance?.theme ?? null; } catch { return null; }
};
const writePrefs = (home, theme) => {
  mkdirSync(join(home, '.hanako', 'user'), { recursive: true });
  writeFileSync(prefsPath(home), JSON.stringify({ appearance: { theme } }, null, 2), 'utf8');
};

console.log('[1] 形式 A：apply --theme <id> --hana-home <home>');
{
  const { home } = buildFakeHome({ packages: [OLD_PACKAGE], pending: [{ id: 'e', op: 'enable', packId: OLD_PACKAGE.packId }] });
  writePrefs(home, 'warm-paper');
  runExec(home, ['--apply']);
  const r = runExec(home, ['apply', '--theme', 'hana-luna-old', '--hana-home', join(home, '.hanako')]);
  check('退出码 0', r.code === 0, r.stderr);
  check('偏好主题已切到 hana-luna-old', readTheme(home) === 'hana-luna-old', String(readTheme(home)));
  check('输出含 apply: 提示', /apply:.*hana-luna-old/.test(r.stdout), r.stdout.slice(0, 200));
  cleanup(home);
}

console.log('[2] 形式 B：--hana-home <home> apply --theme <id>（入口实际用的写法）');
{
  const { home } = buildFakeHome({ packages: [OLD_PACKAGE], pending: [{ id: 'e2', op: 'enable', packId: OLD_PACKAGE.packId }] });
  writePrefs(home, 'warm-paper');
  runExec(home, ['--apply']);
  const r = runExec(home, ['--hana-home', join(home, '.hanako'), 'apply', '--theme', 'hana-luna-old']);
  check('退出码 0', r.code === 0, r.stderr);
  check('偏好主题已切到 hana-luna-old', readTheme(home) === 'hana-luna-old', String(readTheme(home)));
  cleanup(home);
}

console.log('[3] 非法入参：缺 --theme → 退出码 2、不改偏好');
{
  const { home } = buildFakeHome({ packages: [OLD_PACKAGE], pending: [] });
  writePrefs(home, 'warm-paper');
  const r = runExec(home, ['--hana-home', join(home, '.hanako'), 'apply']);
  check('退出码 2', r.code === 2, String(r.code));
  check('偏好未变', readTheme(home) === 'warm-paper', String(readTheme(home)));
  cleanup(home);
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
