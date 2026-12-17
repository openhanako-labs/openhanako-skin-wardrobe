/**
 * tests/controls-color.test.mjs — 自绘控件颜色换算纯函数单测。
 * 覆盖：hex 规范化（3 位补全、大小写、拒绝非法与带 alpha）、hex↔rgb、
 * rgb↔hsv 往返、灰度与越界色相归一。
 * 不启动宿主，直接 import ui/assets/controls.mjs（模块顶层零 DOM）。
 *
 * 用法：node --test tests/controls-color.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeHex, hexToRgb, rgbToHex, rgbToHsv, hsvToRgb,
} from '../skin-wardrobe/ui/assets/controls.mjs';

test('normalizeHex：3 位补全为 6 位小写并接受有无 # 前缀', () => {
  assert.equal(normalizeHex('#abc'), '#aabbcc');
  assert.equal(normalizeHex('ABC'), '#aabbcc');
  assert.equal(normalizeHex(' #CD5B85 '), '#cd5b85');
  assert.equal(normalizeHex('F0EFF0'), '#f0eff0');
});

test('normalizeHex：拒绝非法与带 alpha 的输入', () => {
  const bad = ['', '#', '#12', '#1234', '#12345', '#1234567', '#12345678',
    'gggggg', '#xyz', null, undefined, 123456, {}];
  for (const v of bad) {
    assert.equal(normalizeHex(v), null, `应拒绝 ${String(v)}`);
  }
});

test('hexToRgb / rgbToHex：值正确、夹取并四舍五入', () => {
  assert.deepEqual(hexToRgb('#CD5B85'), { r: 205, g: 91, b: 133 });
  assert.equal(rgbToHex(205, 91, 133), '#cd5b85');
  assert.equal(rgbToHex(-5, 300, 12.6), '#00ff0d');
  assert.equal(hexToRgb('zzz'), null);
});

test('rgbToHsv / hsvToRgb：常见颜色往返不丢真值', () => {
  for (const hex of ['#000000', '#ffffff', '#ff0000', '#00ff00', '#0000ff',
    '#ffff00', '#00ffff', '#ff00ff', '#cd5b85', '#141313', '#f2c14e', '#808080']) {
    const c = hexToRgb(hex);
    const hsv = rgbToHsv(c.r, c.g, c.b);
    const back = hsvToRgb(hsv.h, hsv.s, hsv.v);
    assert.equal(rgbToHex(back.r, back.g, back.b), hex, `往返 ${hex}`);
  }
});

test('灰度无色相，色相越界取模归一', () => {
  assert.deepEqual(rgbToHsv(0, 0, 0), { h: 0, s: 0, v: 0 });
  assert.deepEqual(rgbToHsv(255, 255, 255), { h: 0, s: 0, v: 1 });
  assert.deepEqual(hsvToRgb(0, 1, 1), { r: 255, g: 0, b: 0 });
  assert.deepEqual(hsvToRgb(360, 1, 1), { r: 255, g: 0, b: 0 });
  assert.deepEqual(hsvToRgb(480, 1, 1), { r: 0, g: 255, b: 0 });
  assert.deepEqual(hsvToRgb(-120, 1, 1), { r: 0, g: 0, b: 255 });
});
