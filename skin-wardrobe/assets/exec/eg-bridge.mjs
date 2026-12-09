#!/usr/bin/env node
/**
 * eg-bridge.mjs —— 本机 Evergarden 转发桥
 * 普通权限进程启动（agent/计划任务），把 HTTP 请求转成 `evergarden ctl` 与取图/取视频。
 * 供沙箱内的衣橱 App 通过 127.0.0.1 访问（App 自身 spawn 碰不到控制套接字）。监听 127.0.0.1:47899。
 */
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, readdirSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join, extname, dirname } from 'node:path';

function arg(name, def) { const i = process.argv.indexOf('--' + name); return i >= 0 ? process.argv[i + 1] : def; }
const PORT = Number(arg('port', process.env.EG_BRIDGE_PORT || 47899));
const READY = arg('ready', '');
const EG_EXE = process.env.EVERGARDEN_EXE || join('W:/', 'Games', 'Hanako', 'Evergarden', 'Evergarden.exe');
let EG_HOME = process.env.EVERGARDEN_HOME || join(process.env.USERPROFILE || process.env.HOME || '', '.evergarden');
let EG_APPDATA = process.env.APPDATA || '';
let EG_USERHOME = process.env.USERPROFILE || '';
(function resolveRealProfile() {
  try { if (EG_APPDATA && existsSync(join(EG_APPDATA, 'Evergarden'))) { if (!EG_USERHOME || EG_USERHOME === '~') EG_USERHOME = dirname(dirname(EG_APPDATA)); return; } } catch (_) {}
  try {
    const users = 'C:\\Users';
    for (const u of readdirSync(users)) {
      const roaming = join(users, u, 'AppData', 'Roaming');
      if (existsSync(join(roaming, 'Evergarden'))) { EG_APPDATA = roaming; EG_USERHOME = join(users, u); EG_HOME = join(users, u, '.evergarden'); return; }
    }
  } catch (_) {}
})();
const IMG = process.env.EG_IMAGE || join('W:/', 'Games', 'Hanako', '.hanako', 'HanaData', 'apps', 'skin-wardrobe', 'assets', 'exec', 'eg-image.mjs');
const FFMPEG = process.env.FFMPEG || join('W:/', 'Games', 'ffmpeg', 'bin', 'ffmpeg.exe');
const THUMB_DIR = join(process.cwd(), '.thumbs');
function ensureThumbDir() { try { mkdirSync(THUMB_DIR, { recursive: true }); } catch (_) {} }
function thumbDataUri(source, item) {
  if (!item || !item.id) return null;
  ensureThumbDir();
  const cache = join(THUMB_DIR, source + '_' + item.id + '.jpg');
  try {
    if (existsSync(cache)) return 'data:image/jpeg;base64,' + readFileSync(cache).toString('base64');
  } catch (_) {}
  try {
    const r = img(source, item.id, false);
    if (r && r.ok) {
      const srcp = join(THUMB_DIR, source + '_' + item.id + '.src');
      try { writeFileSync(srcp, Buffer.from(r.b64, 'base64')); } catch (_) {}
      try { execFileSync(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-i', srcp, '-vf', 'scale=420:-1', '-q:v', '4', cache], { timeout: 30000, windowsHide: true }); } catch (_) {}
      try { rmSync(srcp, { force: true }); } catch (_) {}
    }
    if (existsSync(cache)) return 'data:image/jpeg;base64,' + readFileSync(cache).toString('base64');
  } catch (_) {}
  return null;
}

function parseTail(out) {
  const t = String(out).trim();
  try { return JSON.parse(t); } catch (_) {
    const L = t.split(String.fromCharCode(10)).filter(Boolean);
    return JSON.parse(L[L.length - 1] || '{}');
  }
}
function ctl(args) {
  const env = Object.assign({}, process.env, EG_APPDATA ? { APPDATA: EG_APPDATA, USERPROFILE: EG_USERHOME, HOMEDRIVE: 'C:', HOMEPATH: (EG_USERHOME || '').replace(/^[A-Za-z]:/, '') } : {});
  const out = execFileSync(EG_EXE, ['ctl', ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true, timeout: 20000, env });
  return parseTail(out);
}
function img(source, id, thumb) {
  const a = [IMG, '--home', EG_HOME, '--source', source, '--id', id];
  if (thumb) a.push('--thumb');
  const out = execFileSync(process.execPath, a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: 20000 });
  return parseTail(out);
}
function errMsg(e) {
  const m = String((e && (e.stderr || e.stdout || e.message)) || e).trim();
  if (/control\.not_running|is not running/i.test(m)) return 'Evergarden 没有运行：请先打开 Evergarden 桌面程序';
  if (/control\.disabled|Agent control is turned off/i.test(m)) return 'Evergarden 的「允许 Agent 控制」是关的：打开 Evergarden → 设置 → 通用 → 打开「允许 Agent 控制」';
  if (/no_reply|\/o timeout|EPIPE|ECONNREFUSED/i.test(m)) return 'Evergarden 未运行或控制端口未响应';
  return m.slice(-300) || 'Evergarden 控制失败';
}
function j(res, code, obj) { const b = Buffer.from(JSON.stringify(obj)); res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(b); }
function readBody(req) { return new Promise((resolve, reject) => { let d = ''; req.on('data', (c) => d += c); req.on('end', () => resolve(d)); req.on('error', reject); }); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function stageId() { try { const s = ctl(['stages.list']); const l = (s.stages || []); const p = l.find((x) => x.primary) || l[0]; return p ? p.id : null; } catch { return null; } }

function videoResolve(source, id) {
  if (source === 'local') {
    const dir = join(EG_HOME, 'items', id);
    let d = {};
    try { d = JSON.parse(readFileSync(join(dir, 'evergarden.json'), 'utf8')); } catch (_) {}
    if (d.entry) { const ep = join(dir, d.entry); if (existsSync(ep)) return { ok: true, path: ep }; }
    return { ok: false, error: 'local 项无视频入口文件' };
  }
  return { ok: false, error: '视频取文件目前仅支持本地源' };
}

async function cacheBuiltin(id) {
  let st; try { st = ctl(['stages.list']); } catch { return false; }
  const stages = ((st && st.stages) || []).map((s) => ({ id: s.id, source: s.wallpaper && s.wallpaper.source, item: s.wallpaper && s.wallpaper.item }));
  const target = (st.stages || []).find((x) => x.primary) || (st.stages || [])[0];
  if (!target) return false;
  try { ctl(['stages.apply', '--stage', target.id, '--source', 'builtin', '--item', id]); } catch { return false; }
  let ok = false;
  for (let i = 0; i < 20; i++) { await sleep(200); const s = img('builtin', id, false); if (s && s.ok) { ok = true; break; } }
  for (const s of stages) { if (!s.source || !s.item) continue; try { ctl(['stages.apply', '--stage', s.id, '--source', s.source, '--item', s.item]); } catch {} }
  return ok;
}

const srv = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = u.pathname;
    if (req.method === 'GET' && p === '/health') return j(res, 200, { ok: true, port: PORT });
    if (req.method === 'GET' && p === '/device') { try { return j(res, 200, { ok: true, data: ctl(['device.describe']) }); } catch (e) { return j(res, 200, { ok: false, error: errMsg(e) }); } }
    if (req.method === 'GET' && p === '/stages') {
      try {
        const stages = ctl(['stages.list']);
        let mode = null; try { const s = ctl(['settings.get']); mode = (s && s.values && s.values.mode) || null; } catch (_) {}
        return j(res, 200, { ok: true, data: Object.assign({}, stages, { mode }) });
      } catch (e) { return j(res, 200, { ok: false, error: errMsg(e) }); }
    }
    if (req.method === 'GET' && p === '/sources') { try { return j(res, 200, { ok: true, data: ctl(['library.sources']) }); } catch (e) { return j(res, 200, { ok: false, error: errMsg(e) }); } }
    if (req.method === 'GET' && p === '/folders') { const src = u.searchParams.get('source') || 'builtin'; try { return j(res, 200, { ok: true, data: ctl(['library.folders', '--source', src]) }); } catch (e) { return j(res, 200, { ok: false, error: errMsg(e) }); } }
    if (req.method === 'GET' && p === '/items') {
      const src = u.searchParams.get('source') || 'builtin';
      const args = ['library.items', '--source', src];
      if (u.searchParams.has('folder')) args.push('--folder', u.searchParams.get('folder'));
      try {
        const data = ctl(args);
        try { (data.items || []).forEach((it) => { const t = thumbDataUri(src, it); if (t) it.thumb = t; }); } catch (_) {}
        return j(res, 200, { ok: true, data });
      } catch (e) { return j(res, 200, { ok: false, error: errMsg(e) }); }
    }
    if (req.method === 'POST' && p === '/apply') {
      try {
        const b = JSON.parse((await readBody(req)) || '{}');
        const src = b.source, item = b.item;
        if (!src || !item) return j(res, 200, { ok: false, error: 'source/item 缺失' });
        if (b.stage) {
          // 指定单块屏：切分屏模式，只设这块
          try { ctl(['settings.set', '--mode', 'per-display']); } catch (_) {}
          return j(res, 200, { ok: true, data: ctl(['stages.apply', '--stage', b.stage, '--source', src, '--item', item]) });
        }
        // 所有屏幕：逐块都设成这张
        const st = ctl(['stages.list']); const list = (st.stages || []);
        let last = { ok: true };
        for (const s of list) { last = ctl(['stages.apply', '--stage', s.id, '--source', src, '--item', item]); }
        return j(res, 200, { ok: true, data: last });
      } catch (e) { return j(res, 200, { ok: false, error: errMsg(e) }); }
    }
    if (req.method === 'POST' && p === '/rotate') {
      const b = JSON.parse((await readBody(req)) || '{}'); const st = b.stage || stageId();
      if (!st) return j(res, 200, { ok: false, error: '找不到屏幕；Evergarden 可能未运行' });
      try { return j(res, 200, { ok: true, data: ctl(['stages.rotate', '--stage', st, '--source', b.source, '--group', b.group || '']) }); } catch (e) { return j(res, 200, { ok: false, error: errMsg(e) }); }
    }
    if (req.method === 'GET' && p === '/image') {
      const src = u.searchParams.get('source'); const id = u.searchParams.get('id'); const thumb = u.searchParams.get('thumb') === '1';
      if (!src || !id) return j(res, 400, { ok: false, error: 'source/id required' });
      let r = img(src, id, thumb);
      if (r && !r.ok && r.code === 'not_cached' && src === 'builtin') { const c = await cacheBuiltin(id); if (c) r = img(src, id, thumb); }
      if (!r || !r.ok) return j(res, 404, { ok: false, code: r && r.code, error: (r && r.error) || '读取失败' });
      const buf = Buffer.from(r.b64, 'base64'); res.writeHead(200, { 'content-type': r.mime || 'application/octet-stream', 'cache-control': 'no-store' }); return res.end(buf);
    }
    if (req.method === 'GET' && p === '/video') {
      const src = u.searchParams.get('source'); const id = u.searchParams.get('id');
      if (!src || !id) return j(res, 400, { ok: false, error: 'source/id required' });
      const r = videoResolve(src, id);
      if (!r.ok) return j(res, 404, { ok: false, error: r.error });
      try {
        const buf = readFileSync(r.path);
        const ext = extname(r.path).toLowerCase();
        const mime = ext === '.mp4' ? 'video/mp4' : ext === '.webm' ? 'video/webm' : ext === '.mov' ? 'video/quicktime' : 'application/octet-stream';
        res.writeHead(200, { 'content-type': mime, 'content-length': buf.length, 'cache-control': 'no-store' });
        return res.end(buf);
      } catch (e) { return j(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    }
    j(res, 404, { ok: false, error: 'not found' });
  } catch (e) { j(res, 200, { ok: false, error: errMsg(e) }); }
});
srv.listen(PORT, '127.0.0.1', () => { console.log('[eg-bridge] listening on http://127.0.0.1:' + PORT); if (READY) console.log(READY); });
