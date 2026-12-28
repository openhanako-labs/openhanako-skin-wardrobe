/**
 * tests/exec-sync.test.mjs — 内置执行器文件（含 matte.mjs）与 patch 源保持字节一致。
 * 防止本地目录安装缺执行器（assets/exec/ 少文件）或日后 patch 与 app 副本漂移。
 *
 * 用法：node --test tests/exec-sync.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const PAIRS = [
  ['patch/scripts/wardrobe-exec.mjs', 'skin-wardrobe/assets/exec/wardrobe-exec.mjs'],
  ['patch/scripts/registry-ops.mjs', 'skin-wardrobe/assets/exec/registry-ops.mjs'],
  ['patch/scripts/matte.mjs', 'skin-wardrobe/assets/exec/matte.mjs'],
  ['patch/src/material-universal/bold.css', 'skin-wardrobe/assets/exec/templates/material-bold.css'],
  ['patch/src/background-luna/dark.css', 'skin-wardrobe/assets/exec/templates/background-dark.css'],
];

for (const [srcRel, dstRel] of PAIRS) {
  test(`执行器同步：${dstRel} 与 ${srcRel} 字节一致`, () => {
    const src = join(ROOT, srcRel);
    const dst = join(ROOT, dstRel);
    assert.equal(existsSync(src), true, `缺少 source: ${srcRel}`);
    assert.equal(existsSync(dst), true, `缺少内置副本: ${dstRel}（请从 patch 同步或重新打包）`);
    const a = readFileSync(src);
    const b = readFileSync(dst);
    assert.equal(b.length, a.length, `字节数不一致: ${dstRel} (${b.length}) vs ${srcRel} (${a.length})`);
    assert.equal(Buffer.compare(a, b), 0, `内容不一致: ${dstRel} 与 ${srcRel}`);
  });
}
