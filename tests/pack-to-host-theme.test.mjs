/**
 * tests/pack-to-host-theme.test.mjs — 皮肤包 → 宿主用户自定义主题 映射纯函数单测。
 * 覆盖：颜色归一化（rgb/rgba、3/4/6/8 位 hex、opaque 规则）、半径、
 * 字体拆分与上限、双套出两条、背景图/词表外键/缺项判失败。
 *
 * 用法：node --test tests/pack-to-host-theme.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeColor, normalizeRadius, normalizeFontStack, packToCustomThemes,
} from '../skin-wardrobe/ui/assets/pack-to-host-theme.mjs';
import { BASE_COLORS, buildVariant } from '../skin-wardrobe/ui/assets/skinpack.mjs';

const v2Pack = (over = {}) => ({
  packId: 'demo',
  names: { zh: '示例皮肤' },
  theme: { appearance: 'dark', colors: { ...BASE_COLORS, ...over } },
});

const v3Pack = () => ({
  packId: 'dual',
  names: { en: 'Dual Skin' },
  theme: {
    variants: [
      buildVariant({ bg: '#141313', card: '#1E1D1E', accent: '#CD5B85', text: '#F0EFF0', appearance: 'dark', radius: 18 }),
      buildVariant({ bg: '#F6F7FB', card: '#FFFFFF', accent: '#3B6FD4', text: '#1C2026', appearance: 'light', radius: 18 }),
    ],
  },
});

test('normalizeColor：rgb()/rgba() 与 3/4/6/8 位 hex 归一化', () => {
  assert.equal(normalizeColor('rgb(205, 91, 133)'), '#CD5B85');
  assert.equal(normalizeColor('rgba(20, 19, 19, 0.5)'), '#14131380');
  assert.equal(normalizeColor('rgb(255 0 0 / 25%)'), '#FF000040');
  assert.equal(normalizeColor('#abc'), '#AABBCC');
  assert.equal(normalizeColor('#abcd'), '#AABBCCDD');
  assert.equal(normalizeColor('#a1b2c3'), '#A1B2C3');
  assert.equal(normalizeColor('#a1b2c3d4'), '#A1B2C3D4');
  assert.equal(normalizeColor('  #AbC  '), '#AABBCC');
});

test('normalizeColor：非法输入拒绝', () => {
  for (const bad of ['', '#12', '#12345', '#zzzzzz', 'rgb(1,2)', 'rgba(a,b,c,1)', 'hsl(0,0%,0%)', null, 123]) {
    assert.equal(normalizeColor(bad), null, `应拒绝 ${String(bad)}`);
  }
});

test('normalizeColor：opaque 不透明规则不截断 alpha', () => {
  assert.equal(normalizeColor('#aabbccdd', true), null);
  assert.equal(normalizeColor('#abcd', true), null);
  assert.equal(normalizeColor('rgba(0, 0, 0, 0.5)', true), null);
  assert.equal(normalizeColor('#aabbccff', true), '#AABBCC');
  assert.equal(normalizeColor('rgba(0, 0, 0, 1)', true), '#000000');
  assert.equal(normalizeColor('#abc', true), '#AABBCC');
});

test('normalizeRadius：字符串/数字/取整/越界夹取/非法拒绝', () => {
  assert.equal(normalizeRadius('18px'), 18);
  assert.equal(normalizeRadius(' 20 '), 20);
  assert.equal(normalizeRadius(12), 12);
  assert.equal(normalizeRadius('18.6px'), 19);
  assert.equal(normalizeRadius(99), 32);
  assert.equal(normalizeRadius(-5), 0);
  assert.equal(normalizeRadius('18em'), null);
  assert.equal(normalizeRadius('abc'), null);
  assert.equal(normalizeRadius(null), null);
  assert.equal(normalizeRadius(5, 4, 10), 5);
});

test('normalizeFontStack：逗号拆分、trim、去空、上限', () => {
  assert.deepEqual(
    normalizeFontStack('Segoe UI, Microsoft YaHei UI, , sans-serif'),
    ['Segoe UI', 'Microsoft YaHei UI', 'sans-serif'],
  );
  assert.deepEqual(normalizeFontStack(['Menlo', ' monospace ']), ['Menlo', 'monospace']);
  const many = Array.from({ length: 12 }, (_, i) => `Font${i}`).join(',');
  assert.equal(normalizeFontStack(many).length, 8);
  const long = normalizeFontStack('x'.repeat(120));
  assert.equal(long[0].length, 80);
  assert.equal(normalizeFontStack(', , '), null);
  assert.equal(normalizeFontStack(null), null);
});

test('packToCustomThemes：v2 单套出一条 single', () => {
  const r = packToCustomThemes(v2Pack());
  assert.equal(r.ok, true);
  assert.equal(r.themes.length, 1);
  const t = r.themes[0];
  assert.equal(t.key, 'single');
  assert.equal(t.name, '示例皮肤');
  assert.equal(t.appearance, 'dark');
  assert.equal(Object.keys(t.variables).length, 61);
  assert.equal(t.variables['--bg'], '#141313');
  assert.equal(t.variables['--radius-card'], 18);
  assert.deepEqual(t.variables['--font-mono'], ['Cascadia Code', 'Consolas', 'monospace']);
});

test('packToCustomThemes：v3 双套出 dark/light 两条且忽略 material/frame', () => {
  const r = packToCustomThemes(v3Pack());
  assert.equal(r.ok, true);
  assert.equal(r.themes.length, 2);
  assert.deepEqual(r.themes.map((t) => t.key), ['dark', 'light']);
  assert.equal(r.themes[0].name, 'Dual Skin · 暗色');
  assert.equal(r.themes[1].name, 'Dual Skin · 亮色');
  assert.equal(r.themes[0].appearance, 'dark');
  assert.equal(r.themes[1].appearance, 'light');
  assert.equal(r.themes[0].variables['--bg'], '#141313');
  assert.equal(r.themes[1].variables['--bg'], '#F6F7FB');
});

test('packToCustomThemes：背景图判失败', () => {
  const pack = v2Pack();
  pack.theme.background = { asset: 'data:image/png;base64,AAAA' };
  const r = packToCustomThemes(pack);
  assert.equal(r.ok, false);
  assert.match(r.reason, /背景图/);

  const dual = v3Pack();
  dual.theme.variants[1].background = { dataUri: 'data:image/webp;base64,BBBB' };
  const r2 = packToCustomThemes(dual);
  assert.equal(r2.ok, false);
  assert.match(r2.reason, /背景图/);
});

test('packToCustomThemes：词表外键 / 缺必需变量 / 非法颜色判失败', () => {
  const extra = packToCustomThemes(v2Pack({ '--not-in-schema': '#123456' }));
  assert.equal(extra.ok, false);
  assert.match(extra.reason, /词表外/);

  const missingColors = { ...BASE_COLORS };
  delete missingColors['--bg'];
  const missing = packToCustomThemes({ packId: 'x', names: { zh: '缺项' }, theme: { appearance: 'dark', colors: missingColors } });
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /缺少必需变量/);

  const badColor = packToCustomThemes(v2Pack({ '--border': 'not-a-color' }));
  assert.equal(badColor.ok, false);
  assert.match(badColor.reason, /颜色/);

  const badOpaque = packToCustomThemes(v2Pack({ '--bg': '#14131380' }));
  assert.equal(badOpaque.ok, false);
  assert.match(badOpaque.reason, /不透明/);
});

test('packToCustomThemes：接受自定义 schema 变量表（数组或 schema 对象）', () => {
  const names = Object.keys(BASE_COLORS);
  const r = packToCustomThemes(v2Pack(), names);
  assert.equal(r.ok, true);

  const schema = {
    variables: names.map((name) => ({
      name, type: name.startsWith('--radius-') ? 'length' : (name.startsWith('--font-') ? 'font-family' : 'color'),
      ...(name === '--bg' ? { opaque: true } : {}),
      ...(name.startsWith('--radius-') ? { min: 0, max: 32 } : {}),
      ...(name.startsWith('--font-') ? { minItems: 1, maxItems: 8, itemMaxLength: 80 } : {}),
    })),
  };
  const r2 = packToCustomThemes(v2Pack(), schema);
  assert.equal(r2.ok, true);
  const extra = packToCustomThemes(v2Pack({ '--foo': '#112233' }), schema);
  assert.equal(extra.ok, false);
});
