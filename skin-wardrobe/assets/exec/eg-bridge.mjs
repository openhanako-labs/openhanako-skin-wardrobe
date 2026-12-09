#!/usr/bin/env node
/**
 * eg-bridge.mjs —— 本机 Evergarden 转发桥
 * 普通权限进程启动（agent/计划任务），把 HTTP 请求转成 `evergarden ctl` 与取图/取视频。
 * 供沙箱内的衣橱 App 通过 127.0.0.1 访问（App 自身 spawn 碰不到控制套接字）。监听 127.0.0.1:47899。
 */
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, readdirSync, writeFileSync, mkdirSync, rmSync, statSync } from 'node:fs';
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
const PYTHON = process.env.HANA_PYTHON || (existsSync('C:\\Users\\Administrator\\AppData\\Local\\Programs\\Python\\Python312\\python.exe') ? 'C:\\Users\\Administrator\\AppData\\Local\\Programs\\Python\\Python312\\python.exe' : 'python');
const WEBP_LOOP = join('W:/', 'Games', 'Hanako', '.hanako', 'HanaData', 'apps', 'skin-wardrobe', 'assets', 'wallpaper', 'webp_loop.py');
const FFPROBE = FFMPEG.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
const THUMB_DIR = join(process.cwd(), '.thumbs');
function ensureThumbDir() { try { mkdirSync(THUMB_DIR, { recursive: true }); } catch (_) {} }
function thumbDataUri(source, item) {
  if (!item || !item.id) return null;
  ensureThumbDir();
  try { if (isWe(source)) { const e = weFind(item.title); if (e) { const key = String(source).replace(/[^a-z0-9]/gi, '_') + '_' + item.id + '.jpg'; const wc = join(THUMB_DIR, key); if (existsSync(wc)) return 'data:image/jpeg;base64,' + readFileSync(wc).toString('base64'); const pv = join(e.dir, e.preview); if (existsSync(pv)) { try { execFileSync(FFMPEG, ['-y','-hide_banner','-loglevel','error','-i',pv,'-vf','scale=420:-1','-q:v','4',wc], { timeout: 30000, windowsHide: true }); } catch (_) {} if (existsSync(wc)) return 'data:image/jpeg;base64,' + readFileSync(wc).toString('base64'); } } return null; } } catch (_) {}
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
function isWe(source) { return !!source && (source === 'we' || String(source).indexOf('we-bridge') >= 0); }
let _weIdx = { at: 0, map: null };
function weIndex() {
  if (_weIdx.map && Date.now() - _weIdx.at < 60000) return _weIdx.map;
  const map = {}; const dirs = [];
  try {
    const reg = JSON.parse(readFileSync(join(EG_APPDATA, 'Evergarden', 'plugins', 'registry.json'), 'utf8'));
    const p = reg && reg.plugins && reg.plugins['com.evergarden.we-bridge'];
    if (p && Array.isArray(p.grants)) p.grants.forEach((g) => { if (g && g.path) dirs.push(g.path); });
  } catch (_) {}
  if (!dirs.length) dirs.push('E:\\SteamLibrary\\steamapps\\workshop\\content\\431960');
  for (const d of dirs) { let subs = []; try { subs = readdirSync(d); } catch (_) { continue; } for (const s of subs) { const pj = join(d, s, 'project.json'); if (!existsSync(pj)) continue; try { const o = JSON.parse(readFileSync(pj, 'utf8')); const ti = o.title || s; if (!map[ti]) map[ti] = { dir: join(d, s), file: o.file || null, preview: o.preview || 'preview.jpg', type: o.type || '' }; } catch (_) {} } }
  _weIdx = { at: Date.now(), map }; return map;
}
function weFind(title) { if (!title) return null; return weIndex()[title] || null; }
function guessMime(p) { const e = extname(p).toLowerCase(); return e === '.mp4' ? 'video/mp4' : e === '.webm' ? 'video/webm' : e === '.mov' ? 'video/quicktime' : e === '.png' ? 'image/png' : e === '.webp' ? 'image/webp' : e === '.gif' ? 'image/gif' : 'image/jpeg'; }
function servePath(res, p) { if (!p || !existsSync(p)) { j(res, 404, { ok: false, error: 'file not found' }); return; } let sz = 0; try { sz = statSync(p).size; } catch (_) {} if (sz > 64 * 1024 * 1024) { j(res, 413, { ok: false, error: '壁纸文件过大（' + Math.round(sz / 1048576) + 'MB），暂不支持直接取用' }); return; } const buf = readFileSync(p); res.writeHead(200, { 'content-type': guessMime(p), 'content-length': buf.length, 'cache-control': 'no-store' }); res.end(buf); }
function resolveVideoPath(source, id, title) {
  if (isWe(source)) { const e = weFind(title); if (e && e.type === 'video' && e.file) return join(e.dir, e.file); return null; }
  if (source === 'local') { const r = videoResolve('local', id); return r.ok ? r.path : null; }
  if (source === 'journal') { const sd = join(EG_HOME, 'journal', 'items', id); try { const sc = JSON.parse(readFileSync(join(sd, 'scene.json'), 'utf8')); for (const L of (sc.layers || [])) { for (const c of (L.clips || [])) { if (c.src) { const p = join(sd, c.src); if (existsSync(p)) return p; } } } } catch (_) {} return null; }
  return null;
}
function convertVideoToWebp(videoPath) {
  ensureThumbDir();
  const base = join(THUMB_DIR, 'vjob_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6));
  const fr = join(base, 'frames'); mkdirSync(fr, { recursive: true });
  try {
    execFileSync(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-ss', '0', '-t', '6', '-i', videoPath, '-vf', 'scale=800:-2,fps=10', '-q:v', '2', join(fr, 'f%03d.png')], { timeout: 120000, windowsHide: true });
    const webpPath = join(base, 'out.webp'); const posterPath = join(base, 'poster.jpg');
    execFileSync(PYTHON, [WEBP_LOOP, fr, webpPath, posterPath, '8', '42', '10'], { timeout: 180000, windowsHide: true });
    const webpBuf = readFileSync(webpPath);
    const poster = existsSync(posterPath) ? 'data:image/jpeg;base64,' + readFileSync(posterPath).toString('base64') : null;
    let w = 0, h = 0;
    try { const o = execFileSync(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', posterPath], { encoding: 'utf8', timeout: 20000 }); const d = o.trim().split(','); w = parseInt(d[0]) || 0; h = parseInt(d[1]) || 0; } catch (_) {}
    return { data: 'data:image/webp;base64,' + webpBuf.toString('base64'), poster, width: w, height: h, bytes: webpBuf.length };
  } finally { try { rmSync(base, { recursive: true, force: true }); } catch (_) {} }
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
        if (!isWe(src)) { try { (data.items || []).forEach((it) => { const t = thumbDataUri(src, it); if (t) it.thumb = t; }); } catch (_) {} }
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
    if (req.method === 'GET' && p === '/vidskin') {
      const src = u.searchParams.get('source'), id = u.searchParams.get('id'), title = u.searchParams.get('title');
      if (!src || !id) return j(res, 400, { ok: false, error: 'source/id required' });
      try {
        const vp = resolveVideoPath(src, id, title);
        if (!vp || !existsSync(vp)) return j(res, 404, { ok: false, error: '找不到该视频文件' });
        const r = convertVideoToWebp(vp);
        return j(res, 200, { ok: true, ...r });
      } catch (e) { return j(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    }
    if (req.method === 'GET' && p === '/image') {
      const src = u.searchParams.get('source'); const id = u.searchParams.get('id'); const thumb = u.searchParams.get('thumb') === '1';
      if (!src || !id) return j(res, 400, { ok: false, error: 'source/id required' });
      if (isWe(src)) { const e = weFind(u.searchParams.get('title')); if (!e) return j(res, 404, { ok: false, error: '未知小红车壁纸' }); const fp = (e.type === 'image' && e.file) ? join(e.dir, e.file) : join(e.dir, e.preview); return servePath(res, fp); }
      let r = img(src, id, thumb);
      if (r && !r.ok && r.code === 'not_cached' && src === 'builtin') { const c = await cacheBuiltin(id); if (c) r = img(src, id, thumb); }
      if (!r || !r.ok) return j(res, 404, { ok: false, code: r && r.code, error: (r && r.error) || '读取失败' });
      const buf = Buffer.from(r.b64, 'base64'); res.writeHead(200, { 'content-type': r.mime || 'application/octet-stream', 'cache-control': 'no-store' }); return res.end(buf);
    }
    if (req.method === 'GET' && p === '/video') {
      const src = u.searchParams.get('source'); const id = u.searchParams.get('id');
      if (!src || !id) return j(res, 400, { ok: false, error: 'source/id required' });
      if (isWe(src)) { const e = weFind(u.searchParams.get('title')); if (!e) return j(res, 404, { ok: false, error: '未知小红车壁纸' }); const fp = (e.type === 'video' && e.file) ? join(e.dir, e.file) : join(e.dir, e.preview); return servePath(res, fp); }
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
