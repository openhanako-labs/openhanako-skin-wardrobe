/**
 * patch/scripts/wardrobe-exec.mjs —— 执行衣橱待办
 *
 * 用户在意橱里点「启用」，只会在 app-data 里留一条待办。
 * 这个脚本负责把它变成宿主里的真主题：
 *   1. 读包 → 生成 themes/hana-<packId>.css（配色 + 背景）
 *   2. 三处注册表加一条
 *   3. 待办标记完成
 *
 * 材质不用管：通用材质用 [data-theme^="hana-"] 通配，新主题自动继承。
 *
 * 用法：
 *   node patch/scripts/wardrobe-exec.mjs            干跑，只报告
 *   node patch/scripts/wardrobe-exec.mjs --apply    真执行
 */
import { readFileSync, writeFileSync, existsSync, copyFileSync, mkdirSync, readdirSync, rmSync, renameSync, realpathSync, statSync } from 'node:fs';
import { join, basename, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));
// 宿主 home 定位顺序（2026-12-08：Hana 支持 HANA_HOME 迁移，home 不再固定是 ~/.hanako）：
//   1. --hana-home <path>（App 主进程从 sdk.dataDir 算出并显式传入，最可靠）
//   2. 环境变量 HANA_HOME
//   3. 回退 homedir()/.hanako（宿主未迁移时默认）
const argvHanaHome =
  (process.argv.includes('--hana-home') && process.argv[process.argv.indexOf('--hana-home') + 1]) || '';
const HANA = argvHanaHome || process.env.HANA_HOME || join(homedir(), '.hanako');
const APP_DATA = join(HANA, 'app-data', 'skin-wardrobe');
const PENDING = join(APP_DATA, 'pending.json');
const SKINS = join(APP_DATA, 'skins');

/* 同一个脚本要能在两套布局下跑：
 *   repo 布局  <repo>/patch/scripts/wardrobe-exec.mjs  → 模板在 ../src/...
 *   app 包布局 <app>/assets/exec/wardrobe-exec.mjs      → 模板在 ./templates/...
 * 不再硬编码开发机路径，拷到哪里都能用。 */
function pickFile(candidates) {
  for (const f of candidates) if (f && existsSync(f)) return f;
  return null;
}
const TEMPLATE_BG = pickFile([
  join(HERE, 'templates', 'background-dark.css'),
  join(HERE, '..', 'src', 'background-luna', 'dark.css'),
]);
const MATERIAL_BOLD = pickFile([
  join(HERE, 'templates', 'material-bold.css'),
  join(HERE, '..', 'src', 'material-universal', 'bold.css'),
]);
const REGISTRY_OPS = pickFile([
  join(HERE, 'registry-ops.mjs'),
  join(HERE, '..', 'scripts', 'registry-ops.mjs'),
]);
const BACKUP_ROOT = join(APP_DATA, 'backups');

const APPLY = process.argv.includes('--apply');
const target = JSON.parse(readFileSync(join(HANA, 'artifacts', 'desktop-target.json'), 'utf8')).current;
const THEMES_DIR = join(target.renderer.versionDir, 'themes');

/* ── 子进程权限根（照 hanako-xiaozhuangxia lib/exec.js）──
   宿主用 --permission 起 App，App 再用 --permission 起我们；子进程要把需要的
   范围显式声明（不能再用 * 通配）。Windows 上 HANA_HOME 常是 junction ——
   权限模型按真实路径算，只给 junction 原串会 ERR_ACCESS_DENIED（连脚本都读不到），
   所以每个根都「原路径 + realpath.native 真实路径」双给。
   写：只到宿主 home（自动含 app-data）；读：再补执行器自身目录（模板/registry-ops 在那儿）。 */
function addRoot(set, p) {
  if (!p) return;
  set.add(p);
  try {
    const real = realpathSync.native(p);
    if (real) set.add(real);
  } catch { /* 解析不了就只留原路径 */ }
}
function execChildPerms(extraWrite = []) {
  const read = new Set();
  const write = new Set();
  addRoot(write, HANA);
  addRoot(write, join(homedir(), '.hanako'));
  for (const r of write) read.add(r);
  addRoot(read, HERE);
  addRoot(read, resolve(HERE, '..'));
  for (const w of extraWrite) addRoot(write, w);
  return [
    '--permission',
    '--allow-child-process',
    ...[...read].map((r) => `--allow-fs-read=${r}`),
    ...[...write].map((r) => `--allow-fs-write=${r}`),
  ];
}

/* 主题要写两份。
 *   主窗口：renderer 目录下的 themes/，直接引用文件。
 *   App   ：/api/apps/theme.css 只去 server 安装目录里的 desktop/dist-renderer/themes
 *           找文件，找不到就回一句「theme not found」。
 * 过去只写了前一份，所以换皮之后主窗口变了、所有 App 都还是原色。
 * 两处各写一份，窗口和 App 才看见同一张皮（关掉待办里那份的重复逻辑也在这）。 */
const APP_THEMES_DIR = join(target.server.versionDir, 'desktop', 'dist-renderer', 'themes');

function mirrorToApps(themeId, css) {
  try {
    mkdirSync(APP_THEMES_DIR, { recursive: true });
    writeFileSync(join(APP_THEMES_DIR, themeId + '.css'), css, 'utf8');
    console.log(`   App 侧副本 ${themeId}.css`);
  } catch (e) {
    // 写不进去不拖累主窗口那一份，但要说出来，不静默。
    console.log(`   App 侧副本写入失败：${e.message}`);
  }
}

function unmirrorFromApps(themeId) {
  let removed = 0;
  for (const f of [join(APP_THEMES_DIR, themeId + '.css'), join(APP_THEMES_DIR, themeId + '.css.disabled')]) {
    try { if (existsSync(f)) { rmSync(f, { force: true }); removed++; } } catch { /* 删不掉不阻塞主流程 */ }
  }
  if (removed) console.log(`   App 侧副本已撤 ${themeId}（${removed} 个文件）`);
  return removed;
}

/* ── 直接应用模式：兼容两种调用形式 ──
     apply --theme <id> --hana-home <home>
     --hana-home <home> apply --theme <id>
   历史 bug：旧实现只看 argv[2]，而入口（index.js runApplyTheme）实际把
   --hana-home 放在最前，于是 apply 分支永远进不来。现改为按 token 识别。 */
const APPLY_CMD = process.argv.slice(2).includes('apply');
if (APPLY_CMD) {
  const themeFlagAt = process.argv.indexOf('--theme');
  const themeId = String(themeFlagAt >= 0 ? (process.argv[themeFlagAt + 1] || '') : '');
  if (themeFlagAt < 0 || !/^[A-Za-z0-9_.-]+$/.test(themeId)) {
    console.error('用法: wardrobe-exec.mjs apply --theme <已注册的主题id> [--hana-home <path>]');
    process.exit(2);
  }
  const listed = registryOps(['list']).split(/\r?\n/).flatMap((l) => l.split(/,\s*/)).map((s) => s.trim());
  if (!listed.includes(themeId)) {
    console.error('未注册：' + themeId + '（先用启用待办把主题写进宿主，再应用）');
    process.exit(3);
  }
  const prefsPath = join(HANA, 'user', 'preferences.json');
  if (!existsSync(prefsPath)) {
    console.error('宿主偏好文件不存在：' + prefsPath);
    process.exit(3);
  }
  const raw = readFileSync(prefsPath, 'utf8');
  let prefs;
  try { prefs = JSON.parse(raw); } catch (e) {
    console.error('偏好文件解析失败：' + e.message);
    process.exit(3);
  }
  const prev = (prefs.appearance && prefs.appearance.theme) || null;
  if (prev === themeId) {
    console.log('apply:已是当前主题 ' + themeId + '（无变化）');
    process.exit(0);
  }
  const bak = prefsPath + '.bak-' + new Date().toISOString().replace(/[:.]/g, '-');
  copyFileSync(prefsPath, bak);
  if (!prefs.appearance || typeof prefs.appearance !== 'object') prefs.appearance = {};
  prefs.appearance.theme = themeId;
  writeFileSync(prefsPath, JSON.stringify(prefs, null, 2) + '\n', 'utf8');
  console.log('apply:' + prev + ' -> ' + themeId);
  console.log('apply:备份 ' + basename(bak));
  console.log('apply:重启 Hana 后生效');
  process.exit(0);
}

/* ── 读待办 ── */
function readPending() {
  if (!existsSync(PENDING)) return [];
  try { return JSON.parse(readFileSync(PENDING, 'utf8')); } catch { return []; }
}
function writePending(list) {
  // 原子写：先写同目录临时文件再 rename，避免面板/agent 并发读到半截 JSON 或互相覆盖留下半文件。
  const tmp = PENDING + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8');
    renameSync(tmp, PENDING);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* 清不掉算了 */ }
    throw e;
  }
}

/* ── 工具 ── */
/** 归一化任意 CSS 颜色为 RGB 三元；解析不了返回 null（调用方必须报错，不许静默回退） */
function parseRgbTriple(input) {
  const s = typeof input === 'string' ? input.trim() : '';
  if (!s) return null;
  let m = /^#([0-9a-f]{3})$/i.exec(s);
  if (m) return m[1].split('').map((c) => parseInt(c + c, 16));
  m = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(s);
  if (m) return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16));
  m = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/i.exec(s);
  if (m) {
    const out = [m[1], m[2], m[3]].map((v) => Math.round(Number(v)));
    return out.every((n) => Number.isFinite(n) && n >= 0 && n <= 255) ? out : null;
  }
  return null;
}
const rgbToHex6 = (rgb) => '#' + rgb.map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0')).join('');
/** 注册表要求 6 位不透明 hex：从配色取 --bg 归一化后再转 */
function bgHexOf(colors) {
  const rgb = parseRgbTriple((colors || {})['--bg']);
  return rgb ? rgbToHex6(rgb) : '#141313';
}
/** 老名字保留（若别处还在用） */
const hexToRgb = (hex) => parseRgbTriple(hex);

/* ═══ t45 · 装饰图层（deco.layers）═══════════════════════════════════
   图层真源：skin.json 的 deco.layers
   素材真源：APP_DATA/deco/<file>；build 前复制到 themes/deco/
   输出：每层一条伪元素规则 + 接管变量（--deco-b4-on / --deco-b5a-on / --deco-b5b-on）
   镜像：<id>-live.css（内容同、id 不同）用于热翻面（Hana 渲染器 href 变才重载） */
const DECO_DIR = join(APP_DATA, 'deco');
/* rel: true = 官方 CSS 里这个锚点**没有定位基准**，图层必须顺带给它补 position:relative，
   否则绝对定位的伪元素会跑到最近的有定位的祖先上去（表现为「贴纸飘到侧栏顶上」）。
   补定位用 :where() 把特异性压到最低：官方若有更具体的 position:absolute，仍然官方赢 ——
   宁可装饰错位，不能把宿主的布局打坏。
   体检数据（1.6.80，position-audit2.mjs 直读 CSS 不截断）：
     _fpSidebarHost_       0 条 relative，overflow:visible → 需补
     sidebar-activity-bar  0 条 relative            → 需补
     [data-chalkboard-root] 0 条 relative           → 需补
     _sessionSearchBox_    官方自带 relative        → 不补
     _fpUserBar_           官方自带 relative        → 不补 */
const DECO_ANCHORS = {
  'user-bubble': { sel: '.chat-area [data-user-bubble]', rel: false },            // 模板 §b4-0 已补 relative
  'input-card': { sel: '[data-input-card]', rel: false },                         // 官方 _input-wrapper_ 自带 relative+isolate
  'assistant-msg': { sel: '.chat-area [class*="_messageAssistant_"]:not([class*="_processFold"])', rel: false },
  'workspace-card': { sel: '[class*="_workspaceCardSurface_"]', rel: false },
  'tool-group': { sel: '[class*="_toolGroup"]', rel: false },                     // 官方 relative ✓ 但带 overflow:hidden，会被裁
  'window-root': { sel: '[data-chalkboard-root]', rel: true },
  /* ── B1 侧栏四锚点（2026-12-27）── */
  'sidebar-host': { sel: '[class*="_fpSidebarHost_"]', rel: true },
  'session-search': { sel: '[class*="_sessionSearchBox_"]', rel: false },
  'user-bar': { sel: '[class*="_fpUserBar_"]', rel: false },
  'activity-bar': { sel: '.sidebar-activity-bar', rel: true },        // ⚠ 多实例：每个导航行一个，实测 6 处
  'avatar-row': { sel: '.chat-area [class*="_avatarRow_"]', rel: false },
  'send-btn': { sel: '[class*="_send-btn_"]', rel: false },
  'activity-bar-box': { sel: '[class*="_nav_"]:has(.sidebar-activity-bar)', rel: true },  // 单点：导航列容器（:has(> .bar) 只会命中每行，实测 5-6 处，所以改用 _nav_ 容器）
};
const DECO_BLENDS = new Set(['normal', 'screen', 'overlay', 'soft-light', 'multiply', 'luminosity']);
const DECO_EDGES = new Set(['top-right', 'top-left', 'bottom-right', 'bottom-left', 'top-full', 'bottom-full', 'left-full', 'right-full']);
const DECO_SAFE_ASSET = /^[A-Za-z0-9._-]{1,80}$/;
const DECO_PX = (v, d) => { const n = Number(v); return Number.isFinite(n) ? Math.round(Math.max(0, Math.min(2000, n))) : d; };

function decoLayersOf(pack) {
  const d = pack && pack.deco;
  const arr = d && Array.isArray(d.layers) ? d.layers : [];
  return arr.filter((l) => l && typeof l === 'object'
    && DECO_SAFE_ASSET.test(String(l.asset || ''))
    && DECO_ANCHORS[String(l.anchor || '')]
    && (l.slot === 'before' || l.slot === 'after'));
}
function enabledDecoLayers(pack) { return decoLayersOf(pack).filter((l) => l.enabled !== false); }

/** 把开启图层引用的素材从素材库复制到 themes/deco（主窗口 + App 侧） */
function syncDecoAssets(pack) {
  const used = new Set(enabledDecoLayers(pack).map((l) => l.asset));
  const out = { copied: [], missing: [] };
  if (!used.size) return out;
  const dirs = [join(THEMES_DIR, 'deco'), join(APP_THEMES_DIR, 'deco')];
  for (const dir of dirs) { try { mkdirSync(dir, { recursive: true }); } catch { /* 创不了目录就报 missing */ } }
  for (const f of used) {
    const src = join(DECO_DIR, f);
    if (!existsSync(src)) { out.missing.push(f); continue; }
    let ok = false;
    for (const dir of dirs) { try { copyFileSync(src, join(dir, f)); ok = true; } catch { /* 侧写失败不阻塞 */ } }
    if (ok) out.copied.push(f);
  }
  return out;
}

/** 生成主题 CSS 里的 deco 小节（图层规则 + 接管变量）；没东西可写就返回 '' */
function buildDecoSection(pack, id) {
  const layers = enabledDecoLayers(pack);
  const hc = (pack.deco && pack.deco.hardcoded) || {};
  const occ = (a, s) => layers.some((l) => l.anchor === a && l.slot === s);
  const vars = [];
  if (hc.userBubble === false || occ('user-bubble', 'after')) vars.push('--deco-b4-on: 0;');
  if (hc.userBubble === false || occ('user-bubble', 'before')) vars.push('--deco-b4b-on: 0;');   // c4 叶形角饰（::before）
  if (hc.inputCard === false || occ('input-card', 'before')) vars.push('--deco-b5a-on: 0;');
  if (hc.inputCard === false || occ('input-card', 'after')) vars.push('--deco-b5b-on: 0;');
  const out = [];
  if (vars.length) {
    out.push('/* deco 接管变量：硬编码花饰隐藏 */');
    out.push(`:is([data-theme="${id}"]) { ${vars.join(' ')} }`);
  }
  const rules = [];
  const relSels = [];
  let skipped = 0;
  for (const l of layers.slice(0, 24)) {
    if (!existsSync(join(THEMES_DIR, 'deco', l.asset))) { skipped++; continue; }
    const anchor = DECO_ANCHORS[l.anchor];
    const sel = anchor.sel;
    if (anchor.rel && !relSels.includes(sel)) relSels.push(sel);
    const edge = DECO_EDGES.has(l.pos && l.pos.edge) ? l.pos.edge : 'top-right';
    const x = DECO_PX(l.pos && l.pos.x, 8);
    const y = DECO_PX(l.pos && l.pos.y, 6);
    const w = DECO_PX(l.size && l.size.w, 24);
    const h = DECO_PX(l.size && l.size.h, 24);
    const op = Math.max(0, Math.min(1, Number(l.opacity ?? 0.9)));
    const rot = Math.max(-180, Math.min(180, Math.round(Number(l.rotate) || 0)));
    const tile = l.repeat === 'tile';
    const parts = [`:is([data-theme="${id}"]) ${sel}::${l.slot} {`, '  content: "";', '  position: absolute;'];
    if (tile) {
      parts.push('  inset: 0;', `  background: url("deco/${l.asset}") 0 0 / ${w}px ${h}px repeat;`);
    } else if (edge === 'left-full' || edge === 'right-full') {
      // 两侧通栏竖条：上下留 y 边距，宽度 w，卡在左/右
      parts.push(`  ${edge === 'left-full' ? 'left' : 'right'}: ${x}px;`);
      parts.push(`  top: ${y}px;`, `  bottom: ${y}px;`, `  width: ${w}px;`);
      parts.push(`  background: url("deco/${l.asset}") center / 100% 100% no-repeat;`);
    } else if (edge === 'top-full' || edge === 'bottom-full') {
      // 通栏横条：左右留 x 边距，高度 h，压在顶/底
      parts.push(`  ${edge === 'top-full' ? 'top' : 'bottom'}: ${y}px;`);
      parts.push(`  left: ${x}px;`, `  right: ${x}px;`, `  height: ${h}px;`);
      parts.push(`  background: url("deco/${l.asset}") center / 100% 100% no-repeat;`);
    } else {
      parts.push(`  ${edge.startsWith('top') ? 'top' : 'bottom'}: ${y}px;`);

      parts.push(`  ${edge.startsWith('top') ? 'bottom' : 'top'}: auto;`); // deco-fix: 对边清零
      parts.push(`  ${edge.endsWith('right') ? 'right' : 'left'}: ${x}px;`);

      parts.push(`  ${edge.endsWith('right') ? 'left' : 'right'}: auto;`); // deco-fix: 对边清零

      parts.push('  margin: 0;'); // deco-fix: 对边清零
      parts.push(`  width: ${w}px;`, `  height: ${h}px;`);
      parts.push(`  background: url("deco/${l.asset}") center / contain no-repeat;`);
    }
    parts.push(`  opacity: ${op};`, `  transform: rotate(${rot}deg);`);
    if (DECO_BLENDS.has(l.blend) && l.blend !== 'normal') parts.push(`  mix-blend-mode: ${l.blend};`);
    parts.push('  pointer-events: none;', `  z-index: ${(['top-full','bottom-full','left-full','right-full'].includes(edge)) ? 40 : 1};`, '}'); // z-index-full: 通栏抬到 40
    rules.push(parts.join('\n'));
  }
  if (relSels.length) {
    out.push('/* deco 定位补丁：官方没给定位基准的锚点，:where() 压到最低特异性，官方更具体的 position 仍赢 */');
    for (const sel of relSels) out.push(`:is([data-theme="${id}"]) :where(${sel}) { position: relative; }`);
  }
  if (vars.length && (rules.length || skipped || relSels.length)) out.push('');
  if (rules.length) { out.push('/* deco layers */'); out.push(rules.join('\n\n')); }
  if (skipped) out.push(`/* deco: ${skipped} 层素材缺失，已跳过 */`);
  return out.length ? out.join('\n') : '';
}

/** 生成该皮肤的 CSS：配色块 + 背景块（用 Luna 的背景结构做模板） */
function buildCss(pack, variant, appearance, suffix, idSuffix) {
  const colors = variant.colors || {};
  const id = 'hana-' + pack.packId + (idSuffix !== undefined ? idSuffix : (suffix || ''));
  const rawBg = colors['--bg'];
  let rgb;
  if (rawBg === undefined || rawBg === null || rawBg === '') {
    // 缺 --bg：沿用旧行为（Luna 底），但明确告警，不假装正常
    rgb = [20, 19, 19];
    console.warn(`[warn] ${id}: 缺少 --bg，回落到 #141313`);
  } else {
    rgb = parseRgbTriple(rawBg);
    if (!rgb) {
      throw new Error(`--bg 无法解析：${JSON.stringify(rawBg)}（支持 #RGB / #RRGGBB / #RRGGBBAA / rgb() / rgba()）`);
    }
  }
  const bgHex = rgbToHex6(rgb);

  const rawName = (pack.names && (pack.names.zh || pack.names.en)) || pack.packId;
  const commentName = String(rawName).replace(/\*\//g, '* /').replace(/[\r\n]+/g, ' ').slice(0, 120);
  const lines = [];
  const commentSuffix = suffix ? ` · ${appearance}` : '';
  lines.push(`/* 衣橱导出 · ${commentName}${commentSuffix} · ${new Date().toISOString().slice(0, 10)} */`);

  /* 1. 配色块 */
  lines.push(`[data-theme="${id}"] {`);
  for (const [k, v] of Object.entries(colors)) {
    if (k === '--bg-rgb') continue;
    if (!/^--[A-Za-z0-9-]+$/.test(k)) continue;
    if (typeof v !== 'string' || !/^[^;{}\r\n]{1,200}$/.test(v)) continue;
    lines.push(`  ${k}: ${v};`);
  }
  lines.push(`  --bg-rgb: ${rgb.join(', ')};`);
  lines.push('}');

  /* 2. 背景块：拿 Luna 的背景结构当模板，换图换色换主题 id */
  const bg = variant.background || {};
  const bgAsset = bg.asset;
  const safeBgAsset = (typeof bgAsset === 'string' && /^data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/.test(bgAsset)) ? bgAsset : null;
  if (safeBgAsset) {
    let tpl = TEMPLATE_BG ? readFileSync(TEMPLATE_BG, 'utf8') : '';
    if (tpl) {
      // 去掉模板里的所有块注释（会带出 Luna 的说明文字）
      tpl = tpl.replace(/\/\*[\s\S]*?\*\//g, '');
      tpl = tpl.replace(/\n{3,}/g, '\n\n').trim();

      // 主题 id
      tpl = tpl.replaceAll('[data-theme="hana-luna"]', `[data-theme="${id}"]`);
      tpl = tpl.replaceAll('[data-theme^="hana-"]', `[data-theme="${id}"]`);

      // 图片占位符
      tpl = tpl.replaceAll('__BG_DARK_DATA_URI__', safeBgAsset);

      // ⚠️⚠️ 背景层必须编译成字面量（2026-11-12 本地二分定案，不要回退成 var()）：
      //   含 var() 的声明在 Blink 里走「待替换」路径，与超大 url() 同条声明时会撞上
      //   ~2MB 的替换值上限（与 panel-frame/bg.js 注释 ② 的自定义属性值上限同族），
      //   超限 → 整条 background-image 被静默丢弃 → 黑屏。
      //   实验矩阵：var+80KB url 活、var+2.8MB url 黑、var+6.3MB url 黑、
      //   literal+2.8MB url 活、Luna literal+3.9MB 一直活。
      //   Luna 手工管线（apply.ps1）从来都是字面量，这就是它没黑过的原因。
      tpl = tpl.replaceAll('var(--bg-rgb)', rgb.join(', '));
      tpl = tpl.replaceAll('#141313', bgHex);

      // 透明度参数（模板已编译为字面量，按字面量覆盖；顺序必须在上面编译之后）
      const pa = bg.panelAlpha;
      const ca = bg.cardAlpha;
      if (typeof pa === 'number' && Number.isFinite(pa) && pa >= 0 && pa <= 1) {
        tpl = tpl.replaceAll(`rgba(${rgb.join(', ')}, 0.55)`, `rgba(${rgb.join(', ')}, ${pa})`);
      }
      if (typeof ca === 'number' && Number.isFinite(ca) && ca >= 0 && ca <= 1) {
        tpl = tpl.replaceAll(`rgba(${rgb.join(', ')}, 0.45)`, `rgba(${rgb.join(', ')}, ${ca})`);
      }

      lines.push('');
      lines.push(`/* ── 背景层 ── */`);
      lines.push(tpl.trim());

      /* 2b. 动图降级：prefers-reduced-motion 下用 poster 替代动图（spec §2.1）。
       * 只换照片位（url），scrim 层序不变、不新增不删除层。 */
      const motion = bg.motion || {};
      const poster = bg.poster;
      const safePoster = (typeof poster === 'string' && /^data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/.test(poster)) ? poster : null;
      if (motion.mode === 'animated-image' && safePoster) {
        const m = tpl.match(/background-image:\s*([^;]*url\([^)]*\)[^;]*);/);
        if (m) {
          const posterValue = m[1].replace(`url("${safeBgAsset}")`, `url("${safePoster}")`);
          lines.push('');
          lines.push('@media (prefers-reduced-motion: reduce) {');
          lines.push(`  :is([data-theme="${id}"]) [data-chalkboard-root] { background-image: ${posterValue}; }`);
          lines.push('}');
        }
      }
    }
  }

  /* 3. 材质层：通用材质源用 [data-theme^="hana-"] 通配，贴进任何 hana-* 都生效 */
  const matFile = MATERIAL_BOLD;
  if (matFile) {
    let mat = readFileSync(matFile, 'utf8');
    mat = mat.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\n{3,}/g, '\n\n').trim();
    if (mat) {
      lines.push('');
      lines.push('/* ── 材质层（通用）── */');
      lines.push(mat);
    }
  }

  /* 4. 材质参数覆盖：包里的值优先于通用材质默认值 */
  const mi = variant.material || {};
  const overrides = [];
  if (typeof mi.rim === 'number' && Number.isFinite(mi.rim)) overrides.push(`--mat-rim: ${mi.rim};`);
  if (typeof mi.blur === 'number' && Number.isFinite(mi.blur)) overrides.push(`--mat-blur: ${Math.round(mi.blur)}px;`);
  if (typeof mi.edge === 'string' && /^[^;{}\r\n]{1,200}$/.test(mi.edge)) overrides.push(`--mat-edge: ${mi.edge};`);
  if (overrides.length) {
    lines.push('');
    lines.push(`/* ── 材质参数（本皮肤）── */`);
    // 特异性高于通用层的 [data-theme^="hana-"]，所以会盖住默认值
    lines.push(`[data-theme="${id}"] {`);
    for (const o of overrides) lines.push('  ' + o);
    lines.push('}');
  }

  /* 4c. deco 图层（deco.layers）+ 接管变量 */
  {
    const deco = buildDecoSection(pack, id);
    if (deco) {
      lines.push('');
      lines.push('/* ── deco 图层 ── */');
      lines.push(deco);
    }
  }

  /* 5. 兜底 */
  lines.push('');
  lines.push(`/* ── 兜底 ── */`);
  lines.push(`[data-theme="${id}"] {`);
  lines.push(`  color-scheme: ${appearance === 'light' ? 'light' : 'dark'};`);
  lines.push('}');

  return lines.join('\n') + '\n';
}

/* 写一份主题 CSS + 它的 -live 镜像（内容同 id 不同）+ 两条注册表。apply=false 时只算不写。 */
function emitThemeWithMirror(pack, variantArg, appearance, suffix, themeId, i18n, { apply, log }) {
  const liveId = themeId + '-live';
  const css = buildCss(pack, variantArg, appearance, suffix, suffix);
  const cssLive = buildCss(pack, variantArg, appearance, suffix, suffix + '-live');
  if (log) console.log(`   生成 CSS ${themeId}.css（${(css.length / 1024).toFixed(0)} KB）+ 镜像 ${liveId}.css`);
  if (apply) {
    writeFileSync(join(THEMES_DIR, themeId + '.css'), css, 'utf8');
    mirrorToApps(themeId, css);
    writeFileSync(join(THEMES_DIR, liveId + '.css'), cssLive, 'utf8');
    mirrorToApps(liveId, cssLive);
    const bgHex = bgHexOf(variantArg.colors);
    const mk = (id, name, mode) => JSON.stringify({ cssPath: `themes/${id}.css`, backgroundColor: bgHex, appearance, i18nName: name, i18nMode: mode });
    const r1 = registryOps(['add', '--id', themeId, '--spec', mk(themeId, i18n.name, i18n.mode), '--apply']);
    const r2 = registryOps(['add', '--id', liveId, '--spec', mk(liveId, i18n.name + ' · 热副卡', i18n.mode + ' · 热副卡'), '--apply']);
    if (log) console.log('   ' + r1.trim().split('\n').join('\n   '));
    if (log) console.log('   ' + r2.trim().split('\n').join('\n   '));
  }
  return { css, cssLive, liveId };
}

/* ── 幂等 enable：把一个包写成宿主主题（单套一条 / 双套两条）──
   待办里的启用分支与自愈模式共用这一份，避免两处逻辑漂。
   registry-ops add 遇到已存在的 id 会跳过，CSS 重算后覆盖写，所以重跑安全（幂等）。 */
function enablePack(pack, { apply, log = true } = {}) {
  const theme = pack.theme || {};
  const variants = Array.isArray(theme.variants) ? theme.variants : null;
  const darkV = variants && variants.find((v) => v && v.appearance === 'dark');
  const lightV = variants && variants.find((v) => v && v.appearance === 'light');
  const isDual = !!(darkV && lightV);
  const displayName = (pack.names && (pack.names.zh || pack.names.en)) || pack.packId;
  const ids = [];
  // 素材先同步（幂等）——buildDecoSection 按 themes/deco 里有没有该文件决定出不出版
  const synced = syncDecoAssets(pack);
  if (log && (synced.copied.length || synced.missing.length)) {
    console.log(`   deco 素材：复制 ${synced.copied.length} 个${synced.missing.length ? '，缺失 ' + synced.missing.join(', ') : ''}`);
  }

  if (!isDual) {
    // 老包 / 单套：完全走 v2 老路（spec §1），逐字节兼容、不产生带后缀 id
    const appearance = theme.appearance === 'light' ? 'light' : 'dark';
    const themeId = 'hana-' + pack.packId;
    const variantArg = { colors: theme.colors, background: theme.background, material: theme.material };
    emitThemeWithMirror(pack, variantArg, appearance, '', themeId,
      { name: displayName, mode: displayName + ' · 模式' }, { apply, log });
    ids.push(themeId);
  } else {
    // 双套：暗 + 亮，各一份 CSS 与一条注册表条目（spec §1 / §3.1）
    const order = [
      { v: darkV, ap: 'dark' },
      { v: lightV, ap: 'light' },
    ];
    for (const { v, ap } of order) {
      const themeId = 'hana-' + pack.packId + '-' + ap;
      const suffixAp = ap === 'dark' ? '暗色' : '亮色';
      emitThemeWithMirror(pack, v, ap, '-' + ap, themeId,
        { name: displayName + ' · ' + suffixAp, mode: displayName + ' · ' + suffixAp + ' · 模式' }, { apply, log });
      ids.push(themeId);
    }

    // 自适应策略（spec §3.4）：本版只做 manual。
    // auto 指针已关闭 —— 宿主 server bundle 里是 `autoLightDefault: zYr`（变量间接引用），
    // 朴素字符串替换只能改到 renderer 那一处，会造成「一半生效」的静默错。
    if (log) {
      const adaptive = theme.adaptive || {};
      if (adaptive.mode === 'auto') {
        console.log('   自适应：adaptive.mode=auto 本版不支持，按 manual 处理（只注册两条，不动宿主 auto 指针）');
      } else {
        console.log('   自适应 manual：仅注册两条，不动宿主 auto 指针');
      }
    }
  }
  return { ids, isDual };
}

/* ── 停用要撤干净 ──
   注册表条目 + renderer themes CSS + App 侧 themes CSS 全部撤掉，
   历史遗留的 .disabled 副本也一并清理，不留孤儿；逐项回报。 */
function removeFileIfExists(f) {
  try { if (existsSync(f)) { rmSync(f, { force: true }); return true; } } catch { /* 删不掉按失败报 */ }
  return false;
}
function disablePack(item) {
  const themeId = item.themeId || ('hana-' + item.packId);
  if (!/^[A-Za-z0-9_.-]+$/.test(String(themeId || ''))) {
    console.log('   跳过：themeId 含非法字符（只允许字母数字 _ . -）');
    if (APPLY) { item.done = true; item.doneAt = new Date().toISOString(); item.result = 'skipped: unsafe themeId'; }
    return;
  }
  const registered = readRegisteredIds();
  // 双套包：enable 写的是 -dark/-light 两条，停用带无后缀 id 会漏摘。
  // 以注册表 + 磁盘（含历史 .disabled）为存在性依据，三个候选 id 都查。
  const candidates = [themeId, themeId + '-dark', themeId + '-light', themeId + '-live', themeId + '-dark-live', themeId + '-light-live'];
  const onDisk = (id) => existsSync(join(THEMES_DIR, id + '.css')) || existsSync(join(THEMES_DIR, id + '.css.disabled'))
    || existsSync(join(APP_THEMES_DIR, id + '.css')) || existsSync(join(APP_THEMES_DIR, id + '.css.disabled'));
  let ids = candidates.filter((id) => (registered && registered.has(id)) || onDisk(id));
  if (!ids.length) ids = [themeId];
  const report = [];
  for (const id of ids) {
    const cssOut = join(THEMES_DIR, id + '.css');
    const cssDisabled = cssOut + '.disabled';
    const appCss = join(APP_THEMES_DIR, id + '.css');
    const appDisabled = appCss + '.disabled';
    const hadRegistry = !!(registered && registered.has(id));
    console.log(`   注册表移除 ${id}`);
    if (!APPLY) {
      report.push({ id, registry: hadRegistry ? 'in-registry' : 'absent', css: existsSync(cssOut) ? 'present' : 'absent' });
      continue;
    }
    let regOk = true;
    try {
      const r = registryOps(['remove', '--id', id, '--apply']);
      console.log('   ' + r.trim().split('\n').join('\n   '));
    } catch (e) {
      regOk = false;
      console.log('   注册表移除失败：' + ((e && e.message) || e));
    }
    const removedCss = removeFileIfExists(cssOut);
    const removedOrphan = removeFileIfExists(cssDisabled);
    const removedAppCss = removeFileIfExists(appCss);
    const removedAppOrphan = removeFileIfExists(appDisabled);
    report.push({
      id,
      registry: hadRegistry ? (regOk ? 'removed' : 'failed') : 'absent',
      css: removedCss ? 'removed' : (existsSync(cssOut) ? 'failed' : 'absent'),
      orphan: removedOrphan ? 'removed' : 'absent',
      app: (removedAppCss || removedAppOrphan) ? 'removed' : 'absent',
    });
    console.log(`     撤干净：CSS ${removedCss ? '已删' : '无'} · 遗留 .disabled ${removedOrphan ? '已删' : '无'} · App 侧 ${(removedAppCss + removedAppOrphan) ? '已删' : '无'}`);
  }
  if (APPLY) {
    const failed = report.some((r) => r.registry === 'failed' || r.css === 'failed');
    item.done = !failed;
    item.doneAt = new Date().toISOString();
    item.result = 'disabled ' + ids.join(' + ') + ' · ' + report.map((r) => `${r.id}[reg=${r.registry},css=${r.css}${r.orphan && r.orphan !== 'absent' ? ',orphan=' + r.orphan : ''}${r.app && r.app !== 'absent' ? ',app=' + r.app : ''}]`).join(' ');
  }
}

/* ── 注册表操作：委托给 registry-ops.mjs ── */
function registryOps(args) {
  if (!REGISTRY_OPS) throw new Error('找不到 registry-ops.mjs（repo 或 app 包布局都未命中）');
  const perm = execChildPerms();
  const out = execFileSync(process.execPath, [...perm, REGISTRY_OPS, ...args, '--hana-home', HANA], { encoding: 'utf8' });
  return out;
}

/* 读三处注册表里现有的主题 id。返回 null = 读不到（调用方别当成「没装」）。 */
function readRegisteredIds() {
  try {
    const out = registryOps(['list']);
    const ids = new Set();
    for (const line of out.split(/\r?\n/)) {
      if (!/^\s/.test(line)) continue; // 只有缩进行才是 id 列表
      for (const id of line.split(',').map((s) => s.trim())) if (id) ids.add(id);
    }
    return ids;
  } catch { return null; }
}

/* 一个包在宿主里对应的主题 id（双套拆 -dark/-light，单套无后缀）。 */
function themeIdsOf(pack) {
  const theme = pack.theme || {};
  const variants = Array.isArray(theme.variants) ? theme.variants : null;
  const darkV = variants && variants.find((v) => v && v.appearance === 'dark');
  const lightV = variants && variants.find((v) => v && v.appearance === 'light');
  const isDual = !!(darkV && lightV);
  return isDual ? ['hana-' + pack.packId + '-dark', 'hana-' + pack.packId + '-light'] : ['hana-' + pack.packId];
}

/* ── 真跑前先备份三处注册表（纪律：动宿主先备） ── */
function backupRegistries() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '').slice(0, 15);
  const dir = join(BACKUP_ROOT, 'exec-' + stamp);
  mkdirSync(dir, { recursive: true });

  const rd = target.renderer.versionDir;
  const sd = target.server.versionDir;
  const files = [join(rd, 'lib', 'theme.js'), join(sd, 'bundle', 'index.js')];

  // renderer bundle 名字带哈希，用内容特征找
  const assetsDir = join(rd, 'assets');
  if (existsSync(assetsDir)) {
    for (const n of readdirSync(assetsDir)) {
      if (!n.endsWith('.js')) continue;
      const p = join(assetsDir, n);
      try {
        const t = readFileSync(p, 'utf8');
        if (t.includes('cssPath:') && t.includes('themes/')) { files.push(p); break; }
      } catch { /* 读不了就跳 */ }
    }
  }

  for (const f of files) {
    if (!existsSync(f)) continue;
    copyFileSync(f, join(dir, basename(f) + '.bak'));
  }
  console.log('已备份注册表 → ' + dir + '\n');
  return dir;
}

/* ── 报告模式：node wardrobe-exec.mjs report ──
   给 App 进程用。App 自己被权限模型关在自己的目录里，读不了 ~/.hanako/artifacts，
   而执行器是独立进程，读得到。只输出一行 JSON，不写任何东西。
   字段：
     themes   renderer themes 目录下现有的主题 id（= 已装到宿主的，停用会改名 .disabled）
     current  宿主偏好里当前主题 id
     appSide  App 侧那份副本的 id（给排错看） */
if (process.argv.includes('report')) {
  const out = { ok: true, themes: [], appSide: [], current: null, rendererVersion: null, serverVersion: null, targetFingerprint: null };
  try { out.rendererVersion = target.renderer.version || null; } catch { /* 缺字段不阻塞 */ }
  try { out.serverVersion = target.server.version || null; } catch { /* 缺字段不阻塞 */ }
  try {
    const raw = readFileSync(join(HANA, 'artifacts', 'desktop-target.json'));
    out.targetFingerprint = createHash('sha256').update(raw).digest('hex').slice(0, 16);
  } catch { /* 读不到指纹就算了 */ }
  try {
    if (existsSync(THEMES_DIR)) {
      for (const n of readdirSync(THEMES_DIR)) if (n.endsWith('.css')) out.themes.push(n.slice(0, -4));
    }
  } catch (e) {
    out.ok = false;
    out.error = 'themes 目录读取失败：' + e.message;
  }
  try {
    if (existsSync(APP_THEMES_DIR)) {
      for (const n of readdirSync(APP_THEMES_DIR)) if (n.endsWith('.css')) out.appSide.push(n.slice(0, -4));
    }
  } catch { /* App 侧副本读不到不影响主结果 */ }
  try {
    const prefs = JSON.parse(readFileSync(join(HANA, 'user', 'preferences.json'), 'utf8'));
    out.current = (prefs.appearance && prefs.appearance.theme) || null;
  } catch { out.current = null; }
  console.log(JSON.stringify(out));
  process.exit(0);
}

/* ── 默认生图模型：node wardrobe-exec.mjs image-default ──
   宿主 bus 动词 provider:media-providers 只给 defaultConfigured 标志，不给具体 provider/model；
   真源是 user/preferences.json 的 imageGeneration.defaultImageModel。
   App 进程的 fs 权限只到自己的目录，读不到 user/，所以走执行器（它的权限根包含 HANA home）。 */
if (process.argv.includes('image-default')) {
  const out = { ok: false, source: 'user/preferences.json#imageGeneration.defaultImageModel', provider: null, model: null, error: null };
  try {
    const prefs = JSON.parse(readFileSync(join(HANA, 'user', 'preferences.json'), 'utf8'));
    const d = prefs && prefs.imageGeneration && prefs.imageGeneration.defaultImageModel;
    const pv = d && typeof d.provider === 'string' ? d.provider.trim() : '';
    const md = d && typeof d.id === 'string' ? d.id.trim() : '';
    if (pv && md) { out.ok = true; out.provider = pv; out.model = md; }
    else out.error = 'preferences.imageGeneration.defaultImageModel 未配置（provider/id 缺失）';
  } catch (e) {
    out.error = '读 preferences 失败：' + String((e && e.message) || e);
  }
  console.log(JSON.stringify(out));
  process.exit(out.ok ? 0 : 1);
}

/* ── 自愈模式：node wardrobe-exec.mjs heal [--apply] ──
   Hana 升级会换掉 renderer 目录，我们写的 themes/*.css 与三处注册表条目会一起消失。
   App 在启动 / 版本目录变化时调本模式：按 pending 账本推导「用户最后让它开着的包」，
   对照宿主现状（renderer themes + server themes + 三处注册表），缺了就幂等补装。
   闸门：app-data/skin-wardrobe/skin-state.json enabled=false 时一个字都不写，直接退出。 */
if (process.argv.includes('heal')) {
  const stateFile = join(APP_DATA, 'skin-state.json');
  let enabled = true;
  try { const st = JSON.parse(readFileSync(stateFile, 'utf8')); enabled = st.enabled !== false; } catch { enabled = true; }
  const result = { ok: true, action: 'heal', paused: false, wanted: [], missing: [], healed: [], errors: [] };
  if (!enabled) {
    result.paused = true;
    console.log(JSON.stringify(result));
    process.exit(0);
  }

  // 1) 由账本推导每个包的最后状态：后出现的 enable/disable 覆盖前面的。
  const ledger = readPending();
  const lastOp = new Map();
  for (const it of ledger) {
    if (!it || typeof it.packId !== 'string' || !it.packId) continue;
    if (it.op !== 'enable' && it.op !== 'disable') continue;
    if (it.op === 'enable' && typeof it.result === 'string' && it.result.startsWith('skipped')) { lastOp.set(it.packId, 'disable'); continue; }
    lastOp.set(it.packId, it.op);
  }

  // 2) 对照宿主现状。先看 CSS 是否在两处 themes；缺一处就已经注定要补，不再白读注册表。
  const wantedPacks = [];
  const needHeal = [];
  for (const [packId, op] of lastOp) {
    if (op !== 'enable') continue;
    const skinFile = join(SKINS, packId, 'skin.json');
    if (!existsSync(skinFile)) continue;
    let pack;
    try { pack = JSON.parse(readFileSync(skinFile, 'utf8')); } catch { continue; }
    if (!/^[A-Za-z0-9_.-]+$/.test(String(pack.packId || ''))) continue;
    const ids = themeIdsOf(pack);
    const cssMissing = ids.filter((id) => !existsSync(join(THEMES_DIR, id + '.css')) || !existsSync(join(APP_THEMES_DIR, id + '.css')));
    wantedPacks.push({ pack, ids, cssMissing });
    if (cssMissing.length) { needHeal.push({ pack, ids }); result.missing.push({ packId, missing: cssMissing }); }
  }
  if (wantedPacks.some((w) => !w.cssMissing.length)) {
    // CSS 都在，还要核注册表真值（可能只丢了注册条目）
    const registered = readRegisteredIds();
    if (registered) {
      for (const w of wantedPacks) {
        if (w.cssMissing.length) continue;
        const regMissing = w.ids.filter((id) => !registered.has(id));
        if (regMissing.length) { needHeal.push({ pack: w.pack, ids: w.ids }); result.missing.push({ packId: w.pack.packId, missing: regMissing }); }
      }
    }
  }
  result.wanted = wantedPacks.map((w) => ({ packId: w.pack.packId, ids: w.ids.slice() }));

  // 3) 幂等补装（只动缺的包；enablePack 内部 registry-ops add 会跳过已存在条目）
  //    动宿主注册表前先备份三处文件（与主 apply 流程同一条纪律）
  if (APPLY && needHeal.length) backupRegistries();
  if (APPLY && needHeal.length) {
    for (const { pack } of needHeal) {
      try {
        console.log('[heal] ' + pack.packId + '：缺失，重跑幂等 enable');
        const out = enablePack(pack, { apply: true, log: false });
        result.healed.push({ packId: pack.packId, ids: out.ids });
        console.log('[heal] 已补装 ' + pack.packId + '（' + out.ids.join(' + ') + '）');
      } catch (e) {
        result.errors.push({ packId: pack.packId, error: String((e && e.message) || e) });
        console.log('[heal] 补装失败 ' + pack.packId + '：' + ((e && e.message) || e));
      }
    }
  }
  result.ok = result.errors.length === 0;
  console.log(JSON.stringify(result));
  process.exit(result.ok ? 0 : 1);
}

/* ── t45 decorefresh：重建该包 CSS（含 deco 图层）+ -live 镜像；当前主题是本包时热翻面 ──
   热翻面：PUT /api/preferences/appearance 换 theme → 渲染器 theme-changed → setTheme → <link> href 变 → 重载。
   镜像 id 是启动时读的 THEMES，重启前渲染器不认 → 用 APP_DATA/deco/.live-ready 标记把关。 */
function httpPutAppearance(themeId) {
  const info = JSON.parse(readFileSync(join(HANA, 'server-info.json'), 'utf8'));
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify({ appearance: { theme: themeId } }), 'utf8');
    const req = http.request({
      host: '127.0.0.1', port: info.port, path: '/api/preferences/appearance', method: 'PUT',
      headers: { authorization: 'Bearer ' + info.token, 'content-type': 'application/json', 'content-length': data.length },
      timeout: 8000,
    }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { b += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: b.slice(0, 200) }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('PUT timeout')));
    req.write(data);
    req.end();
  });
}

async function decorefreshMain() {
  const out = { ok: false, action: 'decorefresh', packId: null, ids: [], wrote: [], assets: { copied: [], missing: [] }, flip: null, note: '' };
  try {
    const packArg = (process.argv.includes('--pack') && process.argv[process.argv.indexOf('--pack') + 1]) || '';
    out.packId = packArg;
    if (!/^[A-Za-z0-9_.-]+$/.test(packArg)) throw new Error('--pack 缺失或非法');
    const skinFile = join(SKINS, packArg, 'skin.json');
    if (!existsSync(skinFile)) throw new Error('skin.json 不存在：' + skinFile);
    const pack = JSON.parse(readFileSync(skinFile, 'utf8'));
    const theme = pack.theme || {};
    const variants = Array.isArray(theme.variants) ? theme.variants : null;
    const darkV = variants && variants.find((v) => v && v.appearance === 'dark');
    const lightV = variants && variants.find((v) => v && v.appearance === 'light');
    const isDual = !!(darkV && lightV);

    const synced = APPLY ? syncDecoAssets(pack) : { copied: [], missing: enabledDecoLayers(pack).filter((l) => !existsSync(join(DECO_DIR, l.asset))).map((l) => l.asset) };
    out.assets = synced;

    const pairs = [];
    if (!isDual) {
      const appearance = theme.appearance === 'light' ? 'light' : 'dark';
      pairs.push({ v: { colors: theme.colors, background: theme.background, material: theme.material }, ap: appearance, suffix: '', themeId: 'hana-' + pack.packId });
    } else {
      pairs.push({ v: darkV, ap: 'dark', suffix: '-dark', themeId: 'hana-' + pack.packId + '-dark' });
      pairs.push({ v: lightV, ap: 'light', suffix: '-light', themeId: 'hana-' + pack.packId + '-light' });
    }

    for (const p of pairs) {
      const liveId = p.themeId + '-live';
      const css = buildCss(pack, p.v, p.ap, p.suffix, p.suffix);
      const cssLive = buildCss(pack, p.v, p.ap, p.suffix, p.suffix + '-live');
      out.ids.push(p.themeId);
      if (APPLY) {
        writeFileSync(join(THEMES_DIR, p.themeId + '.css'), css, 'utf8');
        writeFileSync(join(THEMES_DIR, liveId + '.css'), cssLive, 'utf8');
        mirrorToApps(p.themeId, css);
        mirrorToApps(liveId, cssLive);
        out.wrote.push(p.themeId + '.css', liveId + '.css');
      }
    }

    if (APPLY) {
      let cur = null;
      try { const prefs = JSON.parse(readFileSync(join(HANA, 'user', 'preferences.json'), 'utf8')); cur = prefs.appearance && prefs.appearance.theme; } catch { /* */ }
      const hit = pairs.find((p) => p.themeId === cur || (p.themeId + '-live') === cur);
      const liveReady = existsSync(join(DECO_DIR, '.live-ready'));
      if (!hit) out.note = '当前主题不是本包，仅写文件未翻面';
      else if (!liveReady) out.note = '镜像主题尚未生效（需重启一次 Hana；重启验后建 deco/.live-ready）';
      else {
        const main = hit.themeId, live = main + '-live';
        const seq = cur === main ? [live, main] : [main, live];
        const t0 = Date.now();
        const r1 = await httpPutAppearance(seq[0]);
        await new Promise((r) => setTimeout(r, 120));
        const r2 = await httpPutAppearance(seq[1]);
        out.flip = { flipped: r1.status === 200 && r2.status === 200, ms: Date.now() - t0, seq, status: [r1.status, r2.status] };
        if (!out.flip.flipped) out.note = 'PUT 状态异常 ' + r1.status + '/' + r2.status;
      }
    }
    out.ok = true;
  } catch (e) {
    out.error = String((e && e.message) || e);
  }
  console.log(JSON.stringify(out));
  process.exit(out.ok ? 0 : 1);
}

if (process.argv.includes('decorefresh')) { await decorefreshMain(); }

/* ── Step2 · 后处理模式：node wardrobe-exec.mjs matte --in X --out Y [--bg white] [--max-edge 384] ── */
function flagVal(name, dflt = '') {
  const i = process.argv.indexOf(name);
  return i >= 0 ? String(process.argv[i + 1] || dflt) : dflt;
}

if (process.argv.includes('matte')) {
  const out = { ok: false };
  try {
    const { postProcess } = await import('./matte.mjs');
    const r = await postProcess(flagVal('--in'), {
      bg: flagVal('--bg', 'white'),
      maxEdge: Number(flagVal('--max-edge', '384')) || 384,
      outFile: flagVal('--out') || null,
      pad: Number(flagVal('--pad', '2')),
    });
    Object.assign(out, r);
    if (r.ok && r.file) { try { out.size = statSync(r.file).size; } catch { /* 文件刚写，拿不到就算了 */ } }
  } catch (e) {
    out.error = String((e && e.message) || e);
  }
  console.log(JSON.stringify(out));
  process.exit(out.ok ? 0 : 1);
}

/* ── 干跑模式：本地合成「纯色底 + 居中主体」测试图，不联网 ──
   只用来验「提交 → 轮询 → 后处理 → 候选」这条链，不代替真实生图。 */
if (process.argv.includes('synth')) {
  const out = { ok: false };
  try {
    const { loadSharp } = await import('./matte.mjs');
    const sharp = await loadSharp();
    const outFile = flagVal('--out');
    const seed = Number(flagVal('--seed', '1')) || 1;
    const bgHex = flagVal('--bg', 'white') === 'green' ? '#00FF00' : '#FFFFFF';
    const W = 512, H = 512;
    const cx = W / 2 + ((seed * 37) % 60) - 30;
    const cy = H / 2 + ((seed * 53) % 60) - 30;
    const R = 110 + ((seed * 17) % 40);
    const hue = (seed * 47) % 360;
    const pts = [];
    for (let i = 0; i < 10; i++) {
      const ang = -Math.PI / 2 + (i * Math.PI) / 5;
      const rad = i % 2 === 0 ? R : R * 0.45;
      pts.push(`${(cx + Math.cos(ang) * rad).toFixed(1)},${(cy + Math.sin(ang) * rad).toFixed(1)}`);
    }
    const svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">`
      + `<rect width="${W}" height="${H}" fill="${bgHex}"/>`
      + `<polygon points="${pts.join(' ')}" fill="hsl(${hue},72%,42%)"/>`
      + `</svg>`;
    const buf = await sharp(Buffer.from(svg)).png().toBuffer();
    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, buf);
    out.ok = true;
    out.file = outFile;
    out.size = buf.length;
    out.seed = seed;
    out.bg = bgHex;
  } catch (e) {
    out.error = String((e && e.message) || e);
  }
  console.log(JSON.stringify(out));
  process.exit(out.ok ? 0 : 1);
}

/* ── 主流程 ──
   每条待办单独 try：一条崩（如包损坏）不拖累其他条目，
   且账本按条落盘 —— 上次半途崩掉、全部待办重做的坑不再踩。 */
const pending = readPending();
const open = pending.filter((x) => !x.done);

if (!open.length) {
  console.log('没有待执行的待办。');
  process.exit(0);
}

console.log(`待办 ${open.length} 条${APPLY ? '' : '（干跑，加 --apply 才真做）'}\n`);

if (APPLY) backupRegistries();

for (const item of open) {
  console.log(`[${item.id}] ${item.op}  ${item.packId || ''}`);
  try {
    const packDir = join(SKINS, item.packId || '');
    const skinFile = join(packDir, 'skin.json');

    if (item.op === 'enable') {
      if (!existsSync(skinFile)) {
        // 包已从衣橱删掉：这条启用永远做不成，落账跳过，别让它永挂待办
        console.log('   跳过：包里找不到 ' + skinFile + '（包已移除？落账）');
        if (APPLY) {
          item.done = true;
          item.doneAt = new Date().toISOString();
          item.result = 'skipped: skin.json 不存在';
        }
        continue;
      }
      const pack = JSON.parse(readFileSync(skinFile, 'utf8'));
      if (!/^[A-Za-z0-9_.-]+$/.test(String(pack.packId || ''))) {
        console.log('   跳过：packId 含非法字符（只允许字母数字 _ . -）');
        if (APPLY) { item.done = true; item.doneAt = new Date().toISOString(); item.result = 'skipped: unsafe packId'; }
        continue;
      }
      const { ids, isDual } = enablePack(pack, { apply: APPLY, log: true });
      if (APPLY) {
        item.done = true;
        item.doneAt = new Date().toISOString();
        item.result = isDual ? ('enabled dual ' + pack.packId) : ('enabled ' + ids[0]);
      }
    } else if (item.op === 'disable') {
      disablePack(item);
    } else {
      console.log('   未知 op：' + item.op);
    }
  } catch (e) {
    console.log(`   失败：${e.message}（跳过，下轮重试）`);
  }
  console.log('');
}

if (APPLY) {
  // 合并回写：执行期间 App/agent 可能又追加或删了条目。重读最新账本，
  // 只把本次标好 done 的既有条目按 id 落回去；新条目原样保留，被删的保持被删。
  const latest = readPending();
  const mineById = new Map(pending.map((x) => [x.id, x]));
  let mergedDone = 0;
  for (const it of latest) {
    const mine = mineById.get(it.id);
    if (mine && mine.done && !it.done) {
      it.done = true; it.doneAt = mine.doneAt; it.result = mine.result;
      mergedDone++;
    }
  }
  writePending(latest);
  const doneCount = latest.filter((x) => x.done).length;
  console.log(`账本已写：${doneCount}/${latest.length} 条完成（本次落账 ${mergedDone} 条）。`);
  if (latest.some((x) => !x.done)) console.log('仍有未完成条目（见上方失败原因）。');
  console.log('需要重启 Hana 主题才会出现在设置里。');
} else {
  console.log('（干跑结束，未改动任何文件）');
}
