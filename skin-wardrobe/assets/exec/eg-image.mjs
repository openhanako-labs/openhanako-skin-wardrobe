#!/usr/bin/env node
/**
 * eg-image.mjs —— 读取 Evergarden 壁纸图片字节（供衣橱后端 spawn，绕过 App 的 fs 沙箱）
 *
 * 用法:
 *   node eg-image.mjs --home <evergardenHome> --source <builtin|local|journal> --id <itemId> [--thumb] [--stat]
 *
 * 输出: 单行 JSON
 *   成功: { ok:true, mime, bytes, b64, path }
 *   stat: { ok:true, exists:boolean }
 *   失败: { ok:false, code?, error, path? }
 *
 * 取图规则:
 *   builtin -> <home>/builtin/items/<id>.jpg       （只有"用过一次"才落盘；未缓存返回 code=not_cached）
 *   local   -> <home>/items/<id>/                  （kind=image 用 entry；否则用 preview.jpg）
 *   journal -> <home>/journal/items/<id>/preview.jpg（场景包的静态 4K 预览）
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, extname } from 'node:path';

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? process.argv[i + 1] : def;
}
const home = arg('home');
const source = arg('source');
const id = arg('id');
const wantThumb = process.argv.includes('--thumb');
const wantStat = process.argv.includes('--stat');

const MIME = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp',
};
function emit(o) { process.stdout.write(JSON.stringify(o) + '\n'); process.exit(0); }
function readAs(path) {
  const buf = readFileSync(path);
  return { ok: true, mime: MIME[extname(path).toLowerCase()] || 'application/octet-stream', bytes: buf.length, b64: buf.toString('base64'), path };
}
function firstImage(dir) {
  try { for (const f of readdirSync(dir)) { if (MIME[extname(f).toLowerCase()]) return join(dir, f); } } catch (_) {}
  return null;
}

try {
  if (!home || !id) emit({ ok: false, error: 'missing --home/--id' });

  if (source === 'builtin') {
    const p = join(home, 'builtin', 'items', id + '.jpg');
    if (wantStat) emit({ ok: true, exists: existsSync(p) });
    if (!existsSync(p)) emit({ ok: false, code: 'not_cached', error: 'builtin 壁纸尚未缓存', path: p });
    emit(readAs(p));
  }

  if (source === 'local') {
    const dir = join(home, 'items', id);
    let desc = {};
    try { desc = JSON.parse(readFileSync(join(dir, 'evergarden.json'), 'utf8')); } catch (_) {}
    const prev = desc.preview ? join(dir, desc.preview) : join(dir, 'preview.jpg');
    if (wantStat) emit({ ok: true, exists: existsSync(dir) });
    if (!wantThumb && desc.kind === 'image' && desc.entry) {
      const ep = join(dir, desc.entry);
      if (existsSync(ep)) emit(readAs(ep));
    }
    if (existsSync(prev)) emit(readAs(prev));
    const fi = firstImage(dir);
    if (fi) emit(readAs(fi));
    emit({ ok: false, error: 'local 项无可用图片', path: dir });
  }

  if (source === 'journal') {
    const dir = join(home, 'journal', 'items', id);
    const prev = join(dir, 'preview.jpg');
    if (wantStat) emit({ ok: true, exists: existsSync(prev) });
    if (existsSync(prev)) emit(readAs(prev));
    emit({ ok: false, error: 'journal 项无 preview', path: prev });
  }

  emit({ ok: false, error: 'unsupported source: ' + source });
} catch (e) {
  emit({ ok: false, error: String((e && e.message) || e) });
}
