/**
 * deco.mjs —— 衣橱 · 装饰图层（Step 1：图层列表 + 静态素材 + 热应用）
 *
 * 自包含：自己挂样式、自己建 overlay DOM；数据走后端路由：
 *   GET  /deco/assets            素材库列表
 *   POST /deco/assets            { name, dataUrl } 上传素材
 *   GET  /skins/:id/deco         { layers, hardcoded }
 *   POST /skins/:id/deco         { layers, hardcoded } → 保存 + 热应用
 * 图片地址用 hana.api.url(path)（与 panel.js 的 apiUrl 一致）。
 */
import { hana } from './sdk.js';

/* 锚点表：与 wardrobe-exec.mjs 的 DECO_ANCHORS 保持一致（key / 选择器）
   group 只影响下拉分组，不影响生成。会话行（_sessionItem_）本轮不挂：
   官方带 overflow:hidden、且是虚拟化长列表，每行一层 paint 会掉帧。 */
export const DECO_ANCHORS = [
  { key: 'avatar-row', label: '头像行', group: '聊天', sel: '.chat-area [class*="_avatarRow_"]' },
  { key: 'send-btn', label: '发送按钮', group: '输入', sel: '[class*="_send-btn_"]' },
  { key: 'user-bubble', label: '用户气泡', group: '聊天', sel: '.chat-area [data-user-bubble]' },
  { key: 'assistant-msg', label: '助手消息', group: '聊天', sel: '.chat-area [class*="_messageAssistant_"]:not([class*="_processFold"])' },
  { key: 'input-card', label: '输入卡', group: '输入', sel: '[data-input-card]' },
  { key: 'workspace-card', label: '工作区卡', group: '卡面', sel: '[class*="_workspaceCardSurface_"]' },
  { key: 'tool-group', label: '工具组', group: '卡面', sel: '[class*="_toolGroup"]' },
  { key: 'sidebar-host', label: '侧栏壳', group: '侧栏', sel: '[class*="_fpSidebarHost_"]' },
  { key: 'session-search', label: '侧栏搜索框', group: '侧栏', sel: '[class*="_sessionSearchBox_"]' },
  { key: 'user-bar', label: '侧栏用户栏', group: '侧栏', sel: '[class*="_fpUserBar_"]' },
  { key: 'activity-bar', label: '侧栏导航行（每行一个·共 6 处）', group: '侧栏', sel: '.sidebar-activity-bar' },
  { key: 'activity-bar-box', label: '侧栏导航容器（单点）', group: '侧栏', sel: '[class*="_nav_"]:has(.sidebar-activity-bar)' },
  { key: 'window-root', label: '整窗', group: '其它', sel: '[data-chalkboard-root]' },
];
/* 被硬编码花饰占的槽位（b4 / b5） */
const OCCUPIED = { 'user-bubble|after': 'b4 气泡小菱形', 'user-bubble|before': 'c4 气泡叶形角饰', 'input-card|before': 'b5 输入线', 'input-card|after': 'b5 输入菱形' };
const BLENDS = [['normal', '正常'], ['screen', '滤色'], ['overlay', '叠加'], ['soft-light', '柔光'], ['multiply', '正片叠底'], ['luminosity', '亮度']];
const EDGES = [['top-right', '右上'], ['top-left', '左上'], ['bottom-right', '右下'], ['bottom-left', '左下'], ['top-full', '顶部通栏'], ['bottom-full', '底部通栏'], ['left-full', '左侧通栏'], ['right-full', '右侧通栏']];
const REPEATS = [['single', '单点'], ['tile', '平铺']];

let S = null; // { skin, layers, hardcoded, assets, selAsset, editing, busy, dirty }

function uid() { return 'l-' + Math.random().toString(36).slice(2, 10); }
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
async function call(method, path, body) {
  const res = await hana.api.fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let d = '';
    try { d = (await res.text()).slice(0, 120); } catch { /* */ }
    throw new Error('HTTP ' + res.status + (d ? ' · ' + d : ''));
  }
  try { return await res.json(); } catch { return null; }
}
function assetUrl(file) { return hana.api.url('/deco/assets/' + encodeURIComponent(file)); }

/* 面板路由只认 X-Hana-App-Surface-Session 请求头，<img src> 带不上 → 一律 403。
   所有图片改走 fetch → objectURL（与 panel.js 的 apiBlob 同一做法）。 */
const blobCache = new Map();
function blobUrl(path) {
  if (blobCache.has(path)) return blobCache.get(path);
  const p = hana.api.fetch(path, { method: 'GET' })
    .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.blob(); })
    .then((b) => URL.createObjectURL(b))
    .catch((e) => { blobCache.delete(path); throw e; });
  blobCache.set(path, p);
  return p;
}
function imgInto(el, path, alt) {
  el.alt = alt || '';
  blobUrl(path).then((u) => { el.src = u; }).catch(() => { el.alt = (alt || '') + '（加载失败）'; });
  return el;
}

function defaultLayer(file, name) {
  return {
    id: uid(), name: name || '图层', enabled: true, asset: file,
    anchor: 'workspace-card', slot: 'before',
    pos: { edge: 'top-right', x: 8, y: 6 },
    size: { w: 24, h: 24 },
    opacity: 0.9, rotate: 0, blend: 'normal', repeat: 'single',
  };
}

/* ── 样式（注入一次） ─────────────────────────────────────────── */
const CSS = `
.deco-modal{position:fixed;inset:0;z-index:2147480000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:24px}
.deco-modal[hidden]{display:none}
.deco-wrap{width:min(1180px,98vw);height:min(720px,92vh);display:flex;flex-direction:column;border-radius:14px;
  background:var(--bg,#1c1b1d);color:var(--text,#eee);border:1px solid var(--border,#444);box-shadow:0 24px 80px rgba(0,0,0,.5);overflow:hidden;font-size:13px}
.deco-head{display:flex;align-items:center;gap:10px;padding:10px 14px;border-bottom:1px solid var(--border,#444)}
.deco-head h3{margin:0;font-size:15px;font-weight:600}
.deco-head .sub{opacity:.65;font-size:12px}
.deco-x{margin-left:auto;border:0;background:transparent;color:inherit;font-size:20px;cursor:pointer;line-height:1}
.deco-body{flex:1;display:flex;min-height:0}
.deco-assets{width:168px;border-right:1px solid var(--border,#444);display:flex;flex-direction:column;min-height:0}
.deco-assets .hd{padding:8px 10px;display:flex;align-items:center;gap:6px;font-size:12px;opacity:.85}
.deco-assets .grid{flex:1;overflow:auto;padding:6px 8px;display:grid;grid-template-columns:repeat(3,1fr);gap:6px;align-content:start}
.deco-thumb{position:relative;aspect-ratio:1/1;border-radius:8px;border:1px solid var(--border,#444);background:repeating-conic-gradient(#333 0 25%,#2a2a2a 0 50%) 0 0/12px 12px;cursor:pointer;overflow:hidden;padding:0}
.deco-thumb img{width:100%;height:100%;object-fit:contain;display:block}
.deco-thumb.is-sel{outline:2px solid var(--accent,#4fa3c7);outline-offset:1px}
.deco-upload{font-size:12px;border:1px solid var(--border,#444);border-radius:6px;padding:2px 6px;cursor:pointer;user-select:none}
.deco-upload input{display:none}
.deco-main{flex:1;display:flex;min-width:0;min-height:0}
.deco-listcol{width:42%;display:flex;flex-direction:column;border-right:1px solid var(--border,#444);min-height:0}
.deco-list{flex:1;overflow:auto;padding:8px}
.deco-row{display:flex;align-items:center;gap:6px;padding:6px;border-radius:8px;border:1px solid transparent;cursor:pointer}
.deco-row:hover{background:rgba(255,255,255,.05)}
.deco-row.is-sel{border-color:var(--accent,#4fa3c7);background:rgba(79,163,199,.12)}
.deco-row .mini{width:30px;height:30px;border-radius:6px;background:repeating-conic-gradient(#333 0 25%,#262626 0 50%) 0 0/8px 8px;flex:none;display:flex;align-items:center;justify-content:center;overflow:hidden}
.deco-row .mini img{max-width:100%;max-height:100%}
.deco-row .nm{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.deco-row .tag{font-size:11px;opacity:.65}
.deco-row .ib{border:0;background:transparent;color:inherit;cursor:pointer;opacity:.7;font-size:13px;padding:2px 4px}
.deco-row .ib:hover{opacity:1}
.deco-row .ib[disabled]{opacity:.25;cursor:default}
.deco-add{margin:0 8px 8px;padding:8px;border:1px dashed var(--border,#555);border-radius:8px;background:transparent;color:inherit;cursor:pointer;font-size:12px}
.deco-add[disabled]{opacity:.35;cursor:default}
.deco-editor{flex:1;overflow:auto;padding:10px 12px;display:flex;flex-direction:column;gap:8px}
.deco-editor h4{margin:0 0 2px;font-size:13px;opacity:.85}
.deco-field{display:flex;align-items:center;gap:8px}
.deco-field>span{width:74px;font-size:12px;opacity:.8;flex:none}
.deco-field input[type=text],.deco-field input[type=number],.deco-field select{flex:1;min-width:0;background:var(--bg-card,#26252a);color:inherit;border:1px solid var(--border,#444);border-radius:6px;padding:4px 6px;font-size:12px}
.deco-field input[type=range]{flex:1}
.deco-field b{width:38px;text-align:right;font-weight:500;font-size:12px;opacity:.85}
.deco-pair{display:flex;gap:6px;flex:1}
.deco-note{font-size:12px;padding:6px 8px;border-radius:6px;background:rgba(79,163,199,.12);border:1px solid rgba(79,163,199,.35)}
.deco-chip{display:flex;align-items:center;gap:6px;font-size:12px;padding:4px 0;opacity:.9}
.deco-chip input{accent-color:var(--accent,#4fa3c7)}
.deco-chip .taken{color:var(--accent,#4fa3c7)}
.deco-foot{display:flex;align-items:center;gap:10px;padding:8px 14px;border-top:1px solid var(--border,#444)}
.deco-foot .st{flex:1;font-size:12px;opacity:.8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.deco-foot .st.err{color:#e66;opacity:1}
.deco-foot .st.ok{color:#6c9;opacity:1}
.deco-btn{border:1px solid var(--border,#444);background:var(--bg-card,#2a2930);color:inherit;border-radius:7px;padding:6px 12px;font-size:12px;cursor:pointer}
.deco-btn.primary{background:var(--accent,#4fa3c7);border-color:transparent;color:#0b1418;font-weight:600}
.deco-btn[disabled]{opacity:.45;cursor:default}
.deco-empty{padding:14px;font-size:12px;opacity:.7}
.deco-prov{display:flex;align-items:center;gap:8px;padding:8px 14px;border-bottom:1px solid var(--border,#444);font-size:12px;flex-wrap:wrap}
.deco-prov .lbl{opacity:.65}
.deco-prov .val{font-weight:600}
.deco-prov .tag{font-size:11px;padding:1px 7px;border-radius:999px;border:1px solid currentColor;opacity:.9}
.deco-prov .tag.local{color:#6c9}
.deco-prov .tag.cloud{color:#e9a}
.deco-prov .tag.pending{color:#e6a;border-style:dashed}
.deco-prov .warn{color:#e6a}
.deco-prov .btn2{margin-left:auto;border:1px solid var(--border,#444);background:var(--bg-card,#2a2930);color:inherit;border-radius:6px;padding:3px 10px;font-size:11px;cursor:pointer}
.deco-prov .btn2[disabled]{opacity:.4;cursor:default}
.deco-confirm-body{padding:12px 14px;font-size:13px;display:flex;flex-direction:column;gap:8px}
.deco-confirm-body .to{font-weight:600}
.deco-confirm-body pre{margin:0;padding:10px;border-radius:8px;background:var(--bg-card,#26252a);border:1px solid var(--border,#444);white-space:pre-wrap;word-break:break-word;font-size:12px;max-height:220px;overflow:auto}
.deco-gen{width:184px;border-right:1px solid var(--border,#444);display:flex;flex-direction:column;min-height:0}
.deco-gen .hd{padding:8px 10px;display:flex;align-items:center;gap:6px;font-size:12px;opacity:.85}
.deco-gen .hd .lbl2{margin-left:auto;font-size:11px;opacity:.7}
.deco-gen-form{padding:0 10px 6px;display:flex;flex-direction:column;gap:6px;flex:none}
.deco-gen-form .deco-field>span{width:52px}
.deco-cand{flex:1;min-height:0;overflow:auto;padding:8px 10px;display:grid;grid-template-columns:repeat(2,1fr);gap:6px;align-content:start}
.deco-cand-cell{position:relative;aspect-ratio:1/1;border:1px solid var(--border,#444);border-radius:8px;background:repeating-conic-gradient(#333 0 25%,#2a2a2a 0 50%) 0 0/12px 12px;cursor:pointer;padding:0;overflow:hidden}
.deco-cand-cell img{width:100%;height:100%;object-fit:contain;display:block}
.deco-cand-cell.is-sel{outline:2px solid var(--accent,#4fa3c7);outline-offset:1px}
.deco-cand-cell .bd{position:absolute;left:3px;bottom:3px;font-size:10px;line-height:14px;padding:0 4px;border-radius:4px;background:rgba(0,0,0,.62)}
.deco-cand-cell .bd.good{color:#9fd}
.deco-cand-cell .bd.bad{color:#f99}
.deco-cand-cell .dim{position:absolute;right:3px;top:3px;font-size:10px;line-height:14px;padding:0 4px;border-radius:4px;background:rgba(0,0,0,.5);opacity:.8}
.deco-gen-foot{padding:8px 10px;border-top:1px solid var(--border,#444);display:flex;flex-direction:column;gap:6px;flex:none}
.deco-gen-foot .st2{font-size:11px;opacity:.78;word-break:break-word}
.deco-gen-foot .deco-btn{width:100%}
`;

function ensureRoot() {
  let m = document.getElementById('deco-modal');
  if (m) return m;
  const st = document.createElement('style');
  st.id = 'deco-style';
  st.textContent = CSS;
  document.head.appendChild(st);
  m = document.createElement('div');
  m.id = 'deco-modal';
  m.className = 'deco-modal';
  m.hidden = true;
  m.innerHTML = `
    <div class="deco-wrap" role="dialog" aria-label="装饰图层">
      <div class="deco-head">
        <h3>装饰图层</h3>
        <span class="sub" id="deco-sub"></span>
        <button class="deco-x" id="deco-close" title="关闭">×</button>
      </div>
      <div class="deco-prov" id="deco-prov"><span class="lbl">当前生图：</span><span class="val">读取中…</span></div>
      <div class="deco-body">
        <aside class="deco-assets">
          <div class="hd">素材库
            <label class="deco-upload" style="margin-left:auto">＋上传
              <input type="file" id="deco-file" accept="image/png,image/webp,image/jpeg">
            </label>
          </div>
          <div class="grid" id="deco-asset-grid"></div>
        </aside>
        <aside class="deco-gen" id="deco-gen"></aside>
        <div class="deco-main">
          <div class="deco-listcol">
            <div class="deco-list" id="deco-list"></div>
            <button class="deco-add" id="deco-add">＋ 用选中的素材加一层</button>
          </div>
          <div class="deco-editor" id="deco-editor"></div>
        </div>
      </div>
      <div class="deco-foot">
        <span class="st" id="deco-status"></span>
        <button class="deco-btn" id="deco-reload">丢弃改动</button>
        <button class="deco-btn primary" id="deco-save">保存并热应用</button>
      </div>
    </div>`;
  document.body.appendChild(m);
  m.addEventListener('click', (e) => { if (e.target === m) closeDeco(); });
  document.getElementById('deco-close').onclick = closeDeco;
  document.getElementById('deco-add').onclick = addLayerFromSelection;
  document.getElementById('deco-save').onclick = saveDeco;
  document.getElementById('deco-reload').onclick = () => { loadDeco(S.skin.packId); };
  document.getElementById('deco-file').onchange = uploadAsset;
  return m;
}

function closeDeco() {
  const m = document.getElementById('deco-modal');
  if (m) m.hidden = true;
  S = null;
}

function setStatus(text, kind) {
  const e = document.getElementById('deco-status');
  if (!e) return;
  e.textContent = text || '';
  e.className = 'st' + (kind ? ' ' + kind : '');
}

/* ── 渲染 ───────────────────────────────────────────────────── */
function render() {
  if (!S) return;
  document.getElementById('deco-sub').textContent = S.skin ? (S.skin.name || S.skin.packId) : '';
  renderAssets();
  renderGen();
  renderLayers();
  renderEditor();
  const addBtn = document.getElementById('deco-add');
  addBtn.disabled = !S.selAsset || S.busy;
}

function renderAssets() {
  const g = document.getElementById('deco-asset-grid');
  g.innerHTML = '';
  if (!S.assets.length) { g.innerHTML = '<div class="deco-empty">还没有素材。<br>上传一张 PNG（≤256KB）。</div>'; return; }
  for (const a of S.assets) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'deco-thumb' + (S.selAsset === a.file ? ' is-sel' : '');
    b.title = a.name || a.file;
    const img = document.createElement('img');
    imgInto(img, '/deco/assets/' + encodeURIComponent(a.file), a.name || a.file);
    img.alt = a.name || a.file;
    b.appendChild(img);
    b.onclick = () => { S.selAsset = a.file; render(); };
    g.appendChild(b);
  }
}

function usedSlots(exceptId) {
  const set = new Set();
  for (const l of S.layers) if (l.enabled !== false && l.id !== exceptId) set.add(l.anchor + '|' + l.slot);
  return set;
}

function renderLayers() {
  const box = document.getElementById('deco-list');
  box.innerHTML = '';
  if (!S.layers.length) { box.innerHTML = '<div class="deco-empty">还没有图层。选一张素材，点左下「加一层」。</div>'; }
  S.layers.forEach((L, i) => {
    const row = document.createElement('div');
    row.className = 'deco-row' + (S.editing === L.id ? ' is-sel' : '');
    const en = document.createElement('input');
    en.type = 'checkbox'; en.checked = L.enabled !== false;
    en.onclick = (e) => { e.stopPropagation(); L.enabled = en.checked; render(); };
    row.appendChild(en);
    const mini = document.createElement('div'); mini.className = 'mini';
    if (L.asset) { const im = document.createElement('img'); imgInto(im, '/deco/assets/' + encodeURIComponent(L.asset), ''); mini.appendChild(im); }
    row.appendChild(mini);
    const nm = document.createElement('div'); nm.className = 'nm';
    nm.innerHTML = escapeHtml(L.name || '图层') + ' <span class="tag">' + escapeHtml(L.anchor) + ' · ' + escapeHtml(L.slot) + '</span>';
    row.appendChild(nm);
    const up = document.createElement('button'); up.className = 'ib'; up.textContent = '↑'; up.title = '上移'; up.disabled = i === 0;
    up.onclick = (e) => { e.stopPropagation(); [S.layers[i - 1], S.layers[i]] = [S.layers[i], S.layers[i - 1]]; render(); };
    const dn = document.createElement('button'); dn.className = 'ib'; dn.textContent = '↓'; dn.title = '下移'; dn.disabled = i === S.layers.length - 1;
    dn.onclick = (e) => { e.stopPropagation(); [S.layers[i + 1], S.layers[i]] = [S.layers[i], S.layers[i + 1]]; render(); };
    const del = document.createElement('button'); del.className = 'ib'; del.textContent = '✕'; del.title = '删除图层';
    del.onclick = (e) => { e.stopPropagation(); S.layers = S.layers.filter((x) => x.id !== L.id); if (S.editing === L.id) S.editing = S.layers[0] ? S.layers[0].id : null; render(); };
    row.append(up, dn, del);
    row.onclick = () => { S.editing = L.id; render(); };
    box.appendChild(row);
  });
}

function field(label, inner) {
  const f = document.createElement('div'); f.className = 'deco-field';
  const s = document.createElement('span'); s.textContent = label;
  f.appendChild(s);
  f.appendChild(inner);
  return f;
}
function numInput(val, onInput, opts = {}) {
  const i = document.createElement('input');
  i.type = 'number'; i.value = val;
  if (opts.min !== undefined) i.min = opts.min;
  if (opts.max !== undefined) i.max = opts.max;
  if (opts.step !== undefined) i.step = opts.step;
  i.oninput = () => onInput(Number(i.value) || 0);
  return i;
}

/* ── Step2 · 第 6 块：生成 → 候选网格 → 选一张 ────────────────────
   只动 UI：后端五条路由（generate / task / collect / candidate / use）一行不改。
   G 是模块级的 —— loadDeco 会重建 S，生成过程的状态不能跟着丢。 */
let G = null;
const CAND_OK = ['ready', 'succeeded', 'success', 'completed', 'done'];
const CAND_BAD = ['failed', 'error', 'cancelled', 'canceled'];

function genState() {
  if (!G) {
    G = {
      subject: '一片银灰的树叶', style: 'flat', bg: 'white', count: 2, maxEdge: 384, dryRun: false,
      taskId: null, status: 'idle', prompt: '', candidates: [], sel: null, busy: false, note: '', styles: null, retriedBg: false,
    };
  }
  return G;
}

/** 不抛异常的请求：确认门返回 409 时要把 code 读出来 */
async function callRaw(method, path, body) {
  const res = await hana.api.fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* 非 JSON 响应 */ }
  return { ok: res.ok, status: res.status, data };
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function textInput(val, onInput, ph) {
  const i = document.createElement('input');
  i.type = 'text';
  i.value = val || '';
  i.placeholder = ph || '';
  i.oninput = () => onInput(i.value);
  return i;
}
function selBox(options, value, onChange) {
  const s = document.createElement('select');
  for (const [v, t] of options) {
    const o = document.createElement('option');
    o.value = v; o.textContent = t;
    if (String(v) === String(value)) o.selected = true;
    s.appendChild(o);
  }
  s.onchange = () => onChange(s.value);
  return s;
}

async function loadGenMeta() {
  const g = genState();
  if (g.styles) return;
  try {
    const r = await callRaw('GET', '/media/prompt-sample');
    if (r.ok && r.data && r.data.styles) { g.styles = r.data.styles; if (S) renderGen(); }
  } catch { /* 拿不到风格表就用内置的一项 */ }
}

function genStatusText(g) {
  if (g.busy) return g.status === 'polling' ? '等出图…' : g.status === 'collecting' ? '后处理中…' : '提交中…';
  if (g.note) return g.note;
  if (g.status === 'candidates' && g.candidates.length) {
    const ok = g.candidates.filter((c) => c.pass).length;
    return '候选 ' + g.candidates.length + ' 张，过质检 ' + ok + ' 张' + (g.sel ? ' · 已选 ' + g.sel : '');
  }
  return '点「生成」出候选。';
}

function renderGen() {
  const box = document.getElementById('deco-gen');
  if (!box || !S) return;
  const g = genState();
  box.innerHTML = '';

  const hd = document.createElement('div'); hd.className = 'hd';
  const t1 = document.createElement('span'); t1.textContent = '生成素材';
  const t2 = document.createElement('span'); t2.className = 'lbl2'; t2.textContent = '生图 → 抠底 → 候选';
  hd.append(t1, t2);
  box.appendChild(hd);

  const form = document.createElement('div'); form.className = 'deco-gen-form';
  form.appendChild(field('主体', textInput(g.subject, (v) => { g.subject = v; }, '例：一片银灰的树叶')));
  const styleOpts = (g.styles && g.styles.length) ? g.styles.map((s) => [s.id, s.label]) : [['flat', '扁平插画']];
  form.appendChild(field('风格', selBox(styleOpts, g.style, (v) => { g.style = v; })));
  form.appendChild(field('底色', selBox([['white', '白 #FFFFFF'], ['green', '绿 #00FF00']], g.bg, (v) => { g.bg = v; })));
  const bgHint = document.createElement('div');
  bgHint.style.cssText = 'font-size:11px;opacity:.68;margin:-2px 0 2px 52px;line-height:1.35';
  bgHint.textContent = '白底抠不掉浅色主体时，会自动换绿底重试一次';
  form.appendChild(bgHint);
  form.appendChild(field('张数', selBox([['1', '1 张'], ['2', '2 张'], ['3', '3 张'], ['4', '4 张']], g.count, (v) => { g.count = Number(v); })));
  form.appendChild(field('长边', selBox([['256', '256 px'], ['384', '384 px']], g.maxEdge, (v) => { g.maxEdge = Number(v); })));
  const dry = document.createElement('label'); dry.className = 'deco-chip';
  const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = !!g.dryRun;
  cb.onchange = () => { g.dryRun = cb.checked; renderGen(); };
  const dt = document.createElement('span'); dt.textContent = '本地干跑（不联网，合成图验链路）';
  dry.append(cb, dt);
  form.appendChild(dry);
  box.appendChild(form);

  const grid = document.createElement('div'); grid.className = 'deco-cand';
  if (!g.candidates.length) {
    const e = document.createElement('div'); e.className = 'deco-empty';
    e.style.gridColumn = '1 / -1';
    e.textContent = g.busy ? '等候选…' : '还没有候选。';
    grid.appendChild(e);
  }
  for (const c of g.candidates) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'deco-cand-cell' + (g.sel === c.name ? ' is-sel' : '');
    b.title = c.name + (c.reasons && c.reasons.length ? ' · ' + c.reasons.join('; ') : '');
    if (c.file) {
      const im = document.createElement('img');
      imgInto(im, '/media/candidate?task=' + encodeURIComponent(g.taskId) + '&name=' + encodeURIComponent(c.name), c.name);
      b.appendChild(im);
    }
    const bd = document.createElement('span');
    bd.className = 'bd ' + (c.pass ? 'good' : 'bad');
    bd.textContent = c.pass ? '过质检' : (c.error ? '失败' : '不过');
    b.appendChild(bd);
    if (c.w && c.h) {
      const dm = document.createElement('span'); dm.className = 'dim'; dm.textContent = c.w + '×' + c.h;
      b.appendChild(dm);
    }
    b.onclick = () => { g.sel = c.name; renderGen(); };
    grid.appendChild(b);
  }
  box.appendChild(grid);

  const foot = document.createElement('div'); foot.className = 'deco-gen-foot';
  const st = document.createElement('div'); st.className = 'st2'; st.textContent = genStatusText(g);
  const bGen = document.createElement('button');
  bGen.className = 'deco-btn';
  bGen.textContent = g.busy ? '生成中…' : '生成';
  bGen.disabled = !!g.busy;
  bGen.onclick = runGenerate;
  const bUse = document.createElement('button');
  bUse.className = 'deco-btn primary';
  bUse.textContent = '用这张：入库 + 加层';
  bUse.disabled = !!g.busy || !g.sel || !g.taskId;
  bUse.onclick = useCandidate;
  foot.append(st, bGen, bUse);
  box.appendChild(foot);
}

async function runGenerate() {
  if (!S) return;
  const g = genState();
  if (g.busy) return;
  g.busy = true; g.retriedBg = false;
  S.busy = true; render(); renderGen();
  try {
    await genSubmitAndCollect();
    if (needGreenRetry()) {
      g.retriedBg = true;
      g.bg = 'green';
      g.note = '白底把浅色主体抠没了 → 自动换绿底重试一次';
      setStatus(g.note + '…', 'ok');
      renderGen();
      await sleep(500);
      await genSubmitAndCollect();
    }
  } catch (e) {
    g.note = '生成失败：' + ((e && e.message) || e);
    g.status = 'error';
    setStatus(g.note, 'err');
  }
  g.busy = false;
  S.busy = false;
  render(); renderGen();
}

/** 白底把浅色主体一起抠掉时的判定：候选全不过，且失败原因指向“主体没了”。 */
function needGreenRetry() {
  const g = genState();
  if (g.retriedBg || g.bg !== 'white' || !g.candidates.length) return false;
  if (g.candidates.some((c) => c.pass)) return false;
  return g.candidates.some((c) => (c.reasons || []).some((r) => /主体占比|没有主体像素/.test(String(r))));
}

async function genSubmitAndCollect() {
  const g = genState();
  g.status = 'submitting'; g.candidates = []; g.sel = null; g.taskId = null;
  renderGen();
  const payload = { subject: g.subject, style: g.style, bg: g.bg, count: g.count, maxEdge: g.maxEdge, dryRun: g.dryRun };
  let r = await callRaw('POST', '/media/generate', payload);
  if (!r.ok && r.data && r.data.code === 'NEED_CONFIRM') {
    // 云端首次：先弹确认框；点头了才重试一次（这次会真发）
    const ans = await ensureCloudConfirm(r.data.current || {});
    if (!ans || !ans.ok) throw new Error('已取消 —— 这条 prompt 没有发出去');
    r = await callRaw('POST', '/media/generate', payload);
  }
  if (!r.ok) throw new Error((r.data && (r.data.error || r.data.code)) || ('HTTP ' + r.status));
  g.taskId = (r.data && r.data.taskId) || null;
  g.prompt = (r.data && r.data.prompt) || '';
  if (!g.taskId) throw new Error('后端没返回 taskId');
  g.status = 'polling';
  renderGen();
  setStatus('已提交（底色 ' + (g.bg === 'green' ? '绿' : '白') + '），等出图…');
  await pollAndCollect(g.taskId);
}

async function pollAndCollect(taskId) {
  const g = genState();
  const t0 = Date.now();
  for (;;) {
    const r = await callRaw('GET', '/media/task?id=' + encodeURIComponent(taskId));
    if (!r.ok) throw new Error((r.data && r.data.error) || ('HTTP ' + r.status));
    const st = String((r.data && r.data.status) || '');
    g.status = st;
    if (CAND_OK.includes(st)) break;
    if (CAND_BAD.includes(st)) throw new Error((r.data && r.data.failReason) || ('任务状态 ' + st));
    if (Date.now() - t0 > 180000) throw new Error('等出图超时（3 分钟）');
    renderGen();
    await sleep(1200);
  }
  g.status = 'collecting';
  renderGen();
  const c = await callRaw('POST', '/media/collect', { taskId, maxEdge: g.maxEdge });
  if (!c.ok) throw new Error((c.data && c.data.error) || ('HTTP ' + c.status));
  g.candidates = (c.data && c.data.candidates) || [];
  const firstOk = g.candidates.find((x) => x.pass) || g.candidates[0] || null;
  g.sel = firstOk ? firstOk.name : null;
  g.status = 'candidates';
  g.note = '';
  setStatus('候选 ' + g.candidates.length + ' 张，过质检 ' + g.candidates.filter((x) => x.pass).length + ' 张。', 'ok');
}

async function useCandidate() {
  if (!S) return;
  const g = genState();
  if (g.busy || !g.sel || !g.taskId) return;
  const packId = S.skin.packId;
  g.busy = true; S.busy = true; render(); renderGen();
  setStatus('入库并加层…');
  try {
    const r = await callRaw('POST', '/media/use', { taskId: g.taskId, name: g.sel, packId, label: 'AI 生成' });
    if (!r.ok) throw new Error((r.data && r.data.error) || ('HTTP ' + r.status));
    const hot = (r.data && r.data.hot) || {};
    const flip = hot.flip || {};
    const flipped = flip.flipped !== undefined ? flip.flipped : hot.flipped;
    const ms = flip.ms != null ? ' · ' + flip.ms + 'ms' : '';
    const assetFile = (r.data && r.data.asset && r.data.asset.file) || '';
    g.busy = false; S.busy = false;
    // 后端已经把层写进 skin.json 并热应用 → 重读面板，不拿本地副本覆盖
    await loadDeco(packId);
    if (assetFile) S.selAsset = assetFile;
    render();
    g.note = '已入库 ' + assetFile + '，并加为图层';
    setStatus('已入库并加层' + (flipped ? ' · 已热应用' + ms : (hot.note ? ' · ' + hot.note : ' · 已写入（未热翻面）')), 'ok');
    renderGen();
  } catch (e) {
    g.note = '入库失败：' + ((e && e.message) || e);
    setStatus(g.note, 'err');
    g.busy = false; S.busy = false; render(); renderGen();
  }
}

function renderEditor() {
  const box = document.getElementById('deco-editor');
  box.innerHTML = '';
  const L = S.layers.find((x) => x.id === S.editing) || null;
  // 接管提示与硬编码开关
  const userBubbleTaken = S.layers.some((l) => l.enabled !== false && l.anchor === 'user-bubble' && l.slot === 'after');
  const inputLineTaken = S.layers.some((l) => l.enabled !== false && l.anchor === 'input-card' && l.slot === 'before');
  const inputDotTaken = S.layers.some((l) => l.enabled !== false && l.anchor === 'input-card' && l.slot === 'after');
  if (userBubbleTaken || inputLineTaken || inputDotTaken) {
    const n = document.createElement('div'); n.className = 'deco-note';
    const parts = [];
    if (userBubbleTaken) parts.push('用户气泡 ::after（原 b4 小菱形）');
    if (inputLineTaken) parts.push('输入卡 ::before（原 b5 花饰线）');
    if (inputDotTaken) parts.push('输入卡 ::after（原 b5 小菱形）');
    n.textContent = '已由你的图层接管：' + parts.join('、') + ' —— 对应硬编码已自动置 0。';
    box.appendChild(n);
  }
  const hc = S.hardcoded || {};
  for (const [key, label] of [['userBubble', '硬编码：气泡小菱形（b4）'], ['inputCard', '硬编码：输入区花饰条（b5）']]) {
    const chip = document.createElement('label'); chip.className = 'deco-chip';
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = hc[key] !== false;
    cb.onchange = () => { S.hardcoded = S.hardcoded || {}; S.hardcoded[key] = cb.checked; render(); };
    chip.appendChild(cb);
    const t = document.createElement('span'); t.textContent = label;
    chip.appendChild(t);
    const taken = key === 'userBubble' ? userBubbleTaken : (inputLineTaken || inputDotTaken);
    if (taken) { const tk = document.createElement('span'); tk.className = 'taken'; tk.textContent = '（已被你的图层接管）'; chip.appendChild(tk); }
    box.appendChild(chip);
  }

  if (!L) { const e = document.createElement('div'); e.className = 'deco-empty'; e.textContent = '选中左侧一层来编辑。'; box.appendChild(e); return; }

  const h4 = document.createElement('h4'); h4.textContent = '图层：' + (L.name || L.id); box.appendChild(h4);

  // 名称
  const nm = document.createElement('input'); nm.type = 'text'; nm.value = L.name || '';
  nm.oninput = () => { L.name = nm.value; renderLayers(); };
  box.appendChild(field('名称', nm));

  // 锚点（按 group 分 optgroup，侧栏四项排在一起）
  const anchorSel = document.createElement('select');
  const groups = new Map();
  for (const a of DECO_ANCHORS) {
    const g = a.group || '其它';
    if (!groups.has(g)) {
      const og = document.createElement('optgroup');
      og.label = g;
      groups.set(g, og);
      anchorSel.appendChild(og);
    }
    const o = document.createElement('option');
    o.value = a.key;
    o.textContent = a.label + ' (' + a.key + ')';
    groups.get(g).appendChild(o);
  }
  anchorSel.value = L.anchor;
  anchorSel.onchange = () => { L.anchor = anchorSel.value; render(); };
  box.appendChild(field('锚点', anchorSel));

  // 槽位
  const slotSel = document.createElement('select');
  const taken = usedSlots(L.id);
  for (const s of ['before', 'after']) {
    const k = L.anchor + '|' + s;
    const isTakenByOther = taken.has(k);
    const o = document.createElement('option');
    o.value = s;
    o.textContent = s + '（' + (isTakenByOther ? '已占用' : (OCCUPIED[k] ? '硬编码 ' + OCCUPIED[k] + ' → 接管' : '空闲')) + '）';
    o.disabled = isTakenByOther;
    slotSel.appendChild(o);
  }
  slotSel.value = L.slot;
  slotSel.onchange = () => { L.slot = slotSel.value; render(); };
  box.appendChild(field('槽位', slotSel));

  // 位置：边 + x/y
  const edgeSel = document.createElement('select');
  for (const [v, t] of EDGES) { const o = document.createElement('option'); o.value = v; o.textContent = t; edgeSel.appendChild(o); }
  edgeSel.value = (L.pos && L.pos.edge) || 'top-right';
  edgeSel.onchange = () => { L.pos = L.pos || {}; L.pos.edge = edgeSel.value; };
  const px = numInput((L.pos && L.pos.x) ?? 8, (v) => { L.pos = L.pos || {}; L.pos.x = v; }, { step: 1 });
  const py = numInput((L.pos && L.pos.y) ?? 6, (v) => { L.pos = L.pos || {}; L.pos.y = v; }, { step: 1 });
  const pair = document.createElement('div'); pair.className = 'deco-pair';
  pair.append(edgeSel, px, py);
  box.appendChild(field('位置', pair));

  // 尺寸
  const sw = numInput((L.size && L.size.w) ?? 24, (v) => { L.size = L.size || {}; L.size.w = v; }, { min: 4, max: 400, step: 1 });
  const sh = numInput((L.size && L.size.h) ?? 24, (v) => { L.size = L.size || {}; L.size.h = v; }, { min: 4, max: 400, step: 1 });
  const sp = document.createElement('div'); sp.className = 'deco-pair'; sp.append(sw, sh);
  box.appendChild(field('尺寸 W/H', sp));

  // 不透明度
  const op = document.createElement('input'); op.type = 'range'; op.min = '0'; op.max = '1'; op.step = '0.05'; op.value = String(L.opacity ?? 0.9);
  const opv = document.createElement('b'); opv.textContent = Math.round((L.opacity ?? 0.9) * 100) + '%';
  op.oninput = () => { L.opacity = Number(op.value); opv.textContent = Math.round(L.opacity * 100) + '%'; };
  const opw = document.createElement('div'); opw.className = 'deco-pair'; opw.append(op, opv);
  box.appendChild(field('不透明度', opw));

  // 旋转
  const rot = numInput(L.rotate ?? 0, (v) => { L.rotate = v; }, { min: -180, max: 180, step: 1 });
  box.appendChild(field('旋转 °', rot));

  // 混合
  const bl = document.createElement('select');
  for (const [v, t] of BLENDS) { const o = document.createElement('option'); o.value = v; o.textContent = t; bl.appendChild(o); }
  bl.value = L.blend || 'normal';
  bl.onchange = () => { L.blend = bl.value; };
  box.appendChild(field('混合', bl));

  // 重复
  const rp = document.createElement('select');
  for (const [v, t] of REPEATS) { const o = document.createElement('option'); o.value = v; o.textContent = t; rp.appendChild(o); }
  rp.value = L.repeat || 'single';
  rp.onchange = () => { L.repeat = rp.value; };
  box.appendChild(field('重复', rp));

  // 素材（换图）
  const asSel = document.createElement('select');
  for (const a of S.assets) { const o = document.createElement('option'); o.value = a.file; o.textContent = a.name || a.file; asSel.appendChild(o); }
  asSel.value = L.asset;
  asSel.onchange = () => { L.asset = asSel.value; renderLayers(); renderEditor(); };
  box.appendChild(field('素材', asSel));
}

/* ── 动作 ───────────────────────────────────────────────────── */
function addLayerFromSelection() {
  if (!S || !S.selAsset) return;
  const a = S.assets.find((x) => x.file === S.selAsset);
  const taken = usedSlots(null);
  let anchor = 'workspace-card', slot = 'before';
  outer: for (const an of DECO_ANCHORS) {
    for (const sl of ['before', 'after']) {
      if (!taken.has(an.key + '|' + sl)) { anchor = an.key; slot = sl; break outer; }
    }
  }
  const L = defaultLayer(a.file, (a.name || '图层').replace(/\.[a-z0-9]+$/i, ''));
  L.anchor = anchor; L.slot = slot;
  S.layers = S.layers || [];
  S.layers.push(L);
  S.editing = L.id;
  render();
  setStatus('已加一层（未保存）。');
}

async function uploadAsset(ev) {
  const f = ev.target.files && ev.target.files[0];
  ev.target.value = '';
  if (!f || !S) return;
  if (!/^image\/(png|webp|jpeg)$/.test(f.type)) { setStatus('只收 PNG / WebP / JPEG', 'err'); return; }
  if (f.size > 256 * 1024) { setStatus('素材太大：' + Math.round(f.size / 1024) + 'KB（上限 256KB）', 'err'); return; }
  try {
    setStatus('上传中…');
    const buf = await f.arrayBuffer();
    let bin = '';
    const u8 = new Uint8Array(buf);
    for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
    const dataUrl = 'data:' + f.type + ';base64,' + btoa(bin);
    const r = await call('POST', '/deco/assets', { name: f.name, dataUrl });
    if (!r || !r.ok) throw new Error((r && r.error) || '上传失败');
    await refreshAssets();
    S.selAsset = r.asset.file;
    render();
    setStatus('已上传：' + r.asset.file);
  } catch (e) {
    setStatus('上传失败：' + e.message, 'err');
  }
}

async function refreshAssets() {
  const r = await call('GET', '/deco/assets');
  S.assets = (r && r.assets) || [];
}

async function loadDeco(packId) {
  const m = ensureRoot();
  m.hidden = false;
  const was = S;
  S = { skin: was && was.skin && was.skin.packId === packId ? was.skin : S?.skin, layers: [], hardcoded: {}, assets: [], selAsset: null, editing: null, busy: false, provider: null };
  setStatus('读取中…');
  loadProviderState();
  loadGenMeta();
  try {
    const [d, a] = await Promise.all([call('GET', '/skins/' + encodeURIComponent(packId) + '/deco'), call('GET', '/deco/assets')]);
    S.hardcoded = (d && d.hardcoded) || {};
    S.layers = (d && Array.isArray(d.layers)) ? d.layers : [];
    S.assets = (a && a.assets) || [];
    S.editing = S.layers[0] ? S.layers[0].id : null;
    S.selAsset = S.assets[0] ? S.assets[0].file : null;
    render();
    setStatus('共 ' + S.layers.length + ' 层。');
  } catch (e) {
    setStatus('读取失败：' + e.message, 'err');
  }
}

async function saveDeco() {
  if (!S || S.busy) return;
  S.busy = true; render();
  setStatus('保存并热应用中…');
  try {
    const r = await call('POST', '/skins/' + encodeURIComponent(S.skin.packId) + '/deco', {
      layers: S.layers,
      hardcoded: S.hardcoded || {},
    });
    if (!r || !r.ok) throw new Error((r && r.error) || '保存失败');
    const h = r.hot || {};
    if (h.ok === false) {
      setStatus('保存失败：' + (h.error || h.note || '执行器返回失败（无错误文本）'), 'err');
    } else {
      // 执行器把翻面结果放在 hot.flip 下；旧形状是平铺在 hot 上。两边都认，新的优先。
      const flip = h.flip || {};
      const flipped = flip.flipped !== undefined ? flip.flipped : h.flipped;
      const flipMs = flip.ms !== undefined ? flip.ms : h.ms;
      const ms = flipMs != null ? ' · ' + flipMs + 'ms' : '';
      setStatus('已保存' + (flipped ? ' · 已热应用' + ms : (h.note ? ' · ' + h.note : ' · 已写入（未热翻面）')), 'ok');
    }
  } catch (e) {
    setStatus('保存失败：' + e.message, 'err');
  }
  S.busy = false; render();
}

/** ── Step2 · 当前生图供应商（只读展示）+ 云端确认门 ─────────────
   目录与确认都走衣橱自己的路由，不动用户的模型偏好。 */

function provTag(text, cls) {
  const t = document.createElement('span');
  t.className = 'tag' + (cls ? ' ' + cls : '');
  t.textContent = text;
  return t;
}

async function loadProviderState() {
  if (!S) return;
  S.provider = null;
  renderProvider();
  let r = null;
  try { r = await call('GET', '/media/state'); }
  catch (e) { r = { ok: false, error: e.message }; }
  if (!S) return;
  S.provider = r;
  renderProvider();
}

function renderProvider() {
  const el = document.getElementById('deco-prov');
  if (!el || !S) return;
  el.innerHTML = '';
  const lbl = document.createElement('span'); lbl.className = 'lbl'; lbl.textContent = '当前生图：';
  el.appendChild(lbl);
  const r = S.provider;
  if (!r) { const v = document.createElement('span'); v.className = 'val'; v.textContent = '读取中…'; el.appendChild(v); return; }
  if (!r.ok) {
    const v = document.createElement('span'); v.className = 'warn';
    v.textContent = '读不到供应商目录：' + (r.error || '未知错误');
    el.appendChild(v);
    if (r.code === 'FORBIDDEN') {
      const h = document.createElement('span'); h.className = 'lbl';
      h.textContent = '（需要 app/models.read，重启 Hana 后生效）';
      el.appendChild(h);
    }
    return;
  }
  if (!r.hasDefault) {
    const v = document.createElement('span'); v.className = 'warn';
    v.textContent = '未设置 —— 目录里没有默认生图模型。去「设置 → 模型」里指定一个，这里不猜、也不改你的偏好。';
    el.appendChild(v);
    return;
  }
  const cur = r.current;
  const v = document.createElement('span'); v.className = 'val';
  v.textContent = cur.providerName + ' · ' + cur.modelName;
  el.appendChild(v);
  el.appendChild(provTag(cur.local ? '本地' : '云端', cur.local ? 'local' : 'cloud'));
  if (cur.unavailableReason) {
    const w = document.createElement('span'); w.className = 'warn'; w.textContent = '不可用：' + cur.unavailableReason; el.appendChild(w);
  } else if (cur.hasCredentials === false) {
    const w = document.createElement('span'); w.className = 'warn'; w.textContent = '未配置凭据'; el.appendChild(w);
  }
  if (cur.local) return; // 本地直接发，不需要确认门
  const btn = document.createElement('button');
  btn.className = 'btn2';
  if (cur.confirmed) {
    btn.textContent = '已确认 · 撤销';
    btn.onclick = async () => {
      btn.disabled = true;
      try { await call('POST', '/media/confirm', { providerId: cur.providerId, modelId: cur.modelId, revoke: true }); } catch (e) { /* 撤销失败就重读 */ }
      await loadProviderState();
    };
  } else {
    el.appendChild(provTag('首次发送需确认', 'pending'));
    btn.textContent = '确认…';
    btn.onclick = async () => {
      btn.disabled = true;
      let sample = '';
      try { const s = await call('GET', '/media/prompt-sample'); sample = (s && s.prompt) || ''; } catch (e) { /* 预览拿不到就留空 */ }
      try {
        const ans = await askCloudConfirm({ providerId: cur.providerId, providerName: cur.providerName, modelId: cur.modelId, modelName: cur.modelName, prompt: sample }, { preview: true });
        if (ans && ans.ok) {
          await call('POST', '/media/confirm', { providerId: cur.providerId, providerName: cur.providerName, modelId: cur.modelId, modelName: cur.modelName });
          await loadProviderState();
          return;
        }
        btn.disabled = false;
      } catch (e) {
        const w = document.createElement('span'); w.className = 'warn';
        w.textContent = '确认框打不开：' + ((e && e.message) || e);
        el.appendChild(w);
        btn.disabled = false;
      }
    };
  }
  el.appendChild(btn);
}

let confirmResolve = null;

function ensureConfirmRoot() {
  let m = document.getElementById('deco-confirm');
  if (m) return m;
  m = document.createElement('div');
  m.id = 'deco-confirm';
  m.className = 'deco-modal';
  m.hidden = true;
  m.innerHTML = `
    <div class="deco-wrap" style="width:min(680px,94vw);height:auto;max-height:86vh">
      <div class="deco-head">
        <h3>确认发送到云端</h3>
        <span class="sub" id="deco-confirm-sub"></span>
        <button class="deco-x" id="deco-confirm-x" title="关闭">×</button>
      </div>
      <div class="deco-confirm-body" id="deco-confirm-body"></div>
      <div class="deco-foot">
        <span class="st" id="deco-confirm-st"></span>
        <button class="deco-btn" id="deco-confirm-no">取消</button>
        <button class="deco-btn primary" id="deco-confirm-yes">确认并发送</button>
      </div>
    </div>`;
  document.body.appendChild(m);
  const done = (ans) => {
    m.hidden = true;
    const r = confirmResolve; confirmResolve = null;
    if (r) r(ans);
  };
  document.getElementById('deco-confirm-no').onclick = () => done({ ok: false, cancelled: true });
  document.getElementById('deco-confirm-x').onclick = () => done({ ok: false, cancelled: true });
  document.getElementById('deco-confirm-yes').onclick = () => done({ ok: true, confirmed: true });
  return m;
}

/** 弹云端确认框。target: { providerId, providerName, modelId, modelName, prompt } */
export async function askCloudConfirm(target, { preview = false } = {}) {
  const m = ensureConfirmRoot();
  document.getElementById('deco-confirm-sub').textContent = (target.providerName || '') + ' · ' + (target.modelName || '');
  const body = document.getElementById('deco-confirm-body');
  body.innerHTML = '';
  const p1 = document.createElement('div');
  p1.appendChild(document.createTextNode('将把这条 prompt 发到 '));
  const to = document.createElement('span'); to.className = 'to'; to.textContent = target.providerName || target.providerId || '未知供应商';
  p1.appendChild(to);
  p1.appendChild(document.createTextNode('（云端）'));
  if (preview) p1.appendChild(document.createTextNode('。这是首次确认：确认后这条通道不再重复问；换供应商或换模型要重新确认。'));
  body.appendChild(p1);
  const pre = document.createElement('pre'); pre.textContent = target.prompt || '（空）'; body.appendChild(pre);
  const note = document.createElement('div'); note.className = 'lbl'; note.style.opacity = '.7';
  note.textContent = '确认按 providerId + modelId 记在衣橱本地设置（media-settings.json），随时可撤销。';
  body.appendChild(note);
  m.hidden = false;
  return await new Promise((resolve) => { confirmResolve = resolve; });
}

/** 生成前调用：本地直接过；云端第一次要用户点头（block 6 提交时用它）*/
export async function ensureCloudConfirm(target) {
  if (!target) return { ok: false, error: '未解析出生图目标' };
  if (target.local) return { ok: true, local: true };
  let r = null;
  try { r = await call('GET', '/media/state'); } catch (e) { return { ok: false, error: e.message }; }
  const key = target.providerId + '/' + target.modelId;
  if (r && r.confirmations && r.confirmations[key]) return { ok: true, local: false, alreadyConfirmed: true };
  const ans = await askCloudConfirm(target);
  if (!ans || !ans.ok) return { ok: false, cancelled: true };
  try {
    await call('POST', '/media/confirm', { providerId: target.providerId, providerName: target.providerName, modelId: target.modelId, modelName: target.modelName });
  } catch (e) {
    return { ok: false, error: '确认记录写入失败：' + e.message };
  }
  return { ok: true, local: false, justConfirmed: true };
}

/** 面板入口：由 panel.js 的「装饰」按钮调用 */
export async function openDeco(skin) {
  ensureRoot();
  S = { skin: { packId: skin.packId, name: skin.name || skin.displayName || skin.packId }, layers: [], hardcoded: {}, assets: [], selAsset: null, editing: null, busy: false };
  await loadDeco(skin.packId);
}
