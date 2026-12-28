/**
 * skin-wardrobe/index.js —— 衣橱 v2 后端
 *
 * 职责边界（实测决定）：
 *   App 运行在独立 Node 子进程，可写 app-data，但 **~/.hanako/artifacts 属受保护数据根，无权写入**。
 *   所以：App 管「皮肤库存 + 待办队列」，agent 管「改宿主注册表」。
 *
 * 路由（前端 hana.api.fetch 调用）：
 *   GET    /skins              列出已入库皮肤
 *   POST   /skins              入库一个皮肤包（{ pack }）
 *   DELETE /skins/:packId      从库存移除
 *   GET    /pending            待办队列
 *   POST   /pending            追加待办（{ op, packId, themeId }）
 *   DELETE /pending/:id        清掉一条待办
 *   GET    /state              宿主版本 + 注册表现状（只读）
 *
 * 工具（agent 用）：
 *   wardrobe_pending           读待办
 *   wardrobe_mark_done         标记某条待办已完成
 */
import { defineApp } from './sdk/app-contract/server-client.js';
import { buildThemeInventory } from './assets/lib/inventory.js';
import { buildPrompt, PROMPT_STYLES, BG_COLORS } from './assets/exec/matte.mjs';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, rmSync, statSync, appendFileSync, renameSync, realpathSync } from 'node:fs';
import { execFileSync, execFile } from 'node:child_process';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';

const APP_ROOT = dirname(fileURLToPath(import.meta.url));

export const name = 'skin-wardrobe';

export default defineApp(async (sdk) => {
  const dataDir = sdk.dataDir;
  const skinsDir = join(dataDir, 'skins');
  const pendingPath = join(dataDir, 'pending.json');
  const hostLinksPath = join(dataDir, 'host-links.json');

  mkdirSync(skinsDir, { recursive: true });

  /* ── 子进程权限根：从通配收窄到宿主 home（照 hanako-xiaozhuangxia lib/exec.js）──
     宿主用 --permission 起 App；App spawn 的子进程自己也要显式声明需要的范围。
     Windows 上 HANA_HOME 常是 junction —— 权限模型按真实路径算，只给 junction
     原串会 ERR_ACCESS_DENIED（连执行器脚本都读不到），所以每个根都原路径 + realpath.native 双给。
     写：只到宿主 home（自动含 app-data）；读：再补 App 自身目录（执行器/模板在那儿）。 */
  function addRoot(set, p) {
    if (!p) return;
    set.add(p);
    try {
      const real = realpathSync.native(p);
      if (real) set.add(real);
    } catch { /* 解析不了就只留原路径 */ }
  }
  function execChildPerms(script) {
    const read = new Set();
    const write = new Set();
    addRoot(write, join(dataDir, '..', '..'));
    addRoot(write, join(homedir(), '.hanako'));
    for (const r of write) read.add(r);
    addRoot(read, APP_ROOT);
    if (script) addRoot(read, dirname(script));
    return [
      '--permission',
      '--allow-child-process',
      ...[...read].map((r) => `--allow-fs-read=${r}`),
      ...[...write].map((r) => `--allow-fs-write=${r}`),
    ];
  }

  /* ── 执行器：把待办队列真正写进宿主 ──
     App 进程受 Node Permission Model 限制，默认不能 spawn；manifest 声明
     app/process.spawn 并获用户授权后，才能运行随包内置的 assets/exec/wardrobe-exec.mjs。
     执行器是独立 node 进程，不受 App 的 fs 沙箱约束，负责写 themes/*.css 与三处注册表。 */
  function findExecutor() {
    const candidates = [
      join(APP_ROOT, 'assets', 'exec', 'wardrobe-exec.mjs'),
      process.env.HANA_SKIN_WARDROBE_EXEC,
      join(APP_ROOT, '..', 'patch', 'scripts', 'wardrobe-exec.mjs'),
    ].filter(Boolean);
    for (const p of candidates) {
      try {
        if (existsSync(p)) return p;
      } catch {
        // 权限模型下探到不允许读的路径会抛 ERR_ACCESS_DENIED，等价于该候选不存在
      }
    }
    return null;
  }

  const MISSING_EXECUTOR_OUTPUT = '找不到衣橱执行器。请把 patch/scripts/wardrobe-exec.mjs、patch/scripts/registry-ops.mjs '
    + '以及模板 patch/src/material-universal/bold.css → assets/exec/templates/material-bold.css、'
    + 'patch/src/background-luna/dark.css → assets/exec/templates/background-dark.css 放进 assets/exec/，'
    + '或改用 scripts/pack-app.mjs 生成的打包产物安装。';

  async function resolveNode() {
    if (process.env.HANA_SKIN_WARDROBE_NODE) return process.env.HANA_SKIN_WARDROBE_NODE;
    try {
      if (sdk.process && typeof sdk.process.resolveExecutable === 'function') {
        const info = await sdk.process.resolveExecutable({ candidates: ['node'] });
        if (info && info.path) return info.path;
      }
    } catch { /* 未授权 / 无此 API，回落到 PATH */ }
    return 'node';
  }

  async function runExecutor() {
    try {
      const script = findExecutor();
      if (!script) return { ok: false, output: MISSING_EXECUTOR_OUTPUT };
      // App 进程（及其子进程）继承 --permission；子进程必须自己再声明需要的 fs 范围。
      // 不再用 --allow-fs-read/write=*，收窄到宿主 home（junction 真实路径也一并给）。
      const perm = execChildPerms(script);
      // 宿主 home：从宿主注入的 dataDir（<HanaData>/app-data/skin-wardrobe）反推，
      // 比依赖环境变量/宿主是否迁移更可靠（2026-12-08 迁移后 home 在 HANA_HOME 下）。
      const hanaHome = join(dataDir, '..', '..');
      const node = await resolveNode();
      try {
        const out = execFileSync(node, [...perm, script, '--hana-home', hanaHome, '--apply'], {
          encoding: 'utf8',
          maxBuffer: 32 * 1024 * 1024,
          windowsHide: true,
        });
        return { ok: true, output: out };
      } catch (e) {
        const out = [e.stdout, e.stderr, e.message].filter(Boolean).join('\n').trim();
        return { ok: false, output: out || '执行器退出异常' };
      }
    } catch (e) {
      return { ok: false, output: '执行待办异常：' + ((e && e.message) || e) };
    }
  }

  /* ── 读宿主现状（已装主题 + 当前主题）──
     App 进程被权限模型关在自己的目录里，读不了 ~/.hanako/artifacts；
     执行器是独立进程，读得到。所以这一问交给它的 report 模式代读。
     5 秒缓存：清单不差这五秒，但没必要每次都起一个子进程。 */
  let reportCache = { at: 0, value: null };
  async function runReport() {
    if (Date.now() - reportCache.at < 5000) return reportCache.value;
    try {
      const script = findExecutor();
      if (!script) return null;
      const perm = execChildPerms(script);
      const hanaHome = join(dataDir, '..', '..');
      const node = await resolveNode();
      try {
        const out = execFileSync(node, [...perm, script, '--hana-home', hanaHome, 'report'], {
          encoding: 'utf8',
          maxBuffer: 8 * 1024 * 1024,
          windowsHide: true,
        });
        const line = out.trim().split('\n').filter(Boolean).pop() || '';
        const parsed = JSON.parse(line);
        reportCache = { at: Date.now(), value: parsed };
        return parsed;
      } catch (e) {
        sdk.logger.warn('report 失败：' + ((e && e.message) || e));
        return null;
      }
    } catch (e) {
      sdk.logger.warn('report 异常：' + ((e && e.message) || e));
      return null;
    }
  }

  /* ── 直接应用主题（跨 App 通道与 agent 工具共用）──
     与 runExecutor 同一条 spawn 链（权限旗子一致），但不走待办队列、
     不碰注册表，只改宿主偏好里的 appearance.theme。 */
  async function runApplyTheme(themeId) {
    try {
      const script = findExecutor();
      if (!script) return { ok: false, output: MISSING_EXECUTOR_OUTPUT };
      const perm = execChildPerms(script);
      const hanaHome = join(dataDir, '..', '..');
      const node = await resolveNode();
      try {
        const out = execFileSync(node, [...perm, script, '--hana-home', hanaHome, 'apply', '--theme', themeId], {
          encoding: 'utf8',
          maxBuffer: 32 * 1024 * 1024,
          windowsHide: true,
        });
        return { ok: true, output: out };
      } catch (e) {
        const out = [e.stdout, e.stderr, e.message].filter(Boolean).join('\n').trim();
        return { ok: false, output: out || '应用退出异常' };
      }
    } catch (e) {
      return { ok: false, output: '应用主题异常：' + ((e && e.message) || e) };
    }
  }

  /* ── 自愈入口：调执行器 heal 模式（按账本推导「该装的包」并幂等补装）──
     与其它 spawn 同一条权限链（权限旗子一致）。返回 JSON 最后一行为结构化结果。 */
  async function runHeal() {
    const script = findExecutor();
    if (!script) return { ok: false, output: MISSING_EXECUTOR_OUTPUT, json: null };
    const perm = execChildPerms(script);
    const hanaHome = join(dataDir, '..', '..');
    const node = await resolveNode();
    try {
      const out = execFileSync(node, [...perm, script, '--hana-home', hanaHome, 'heal', '--apply'], {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      });
      const line = out.trim().split('\n').filter(Boolean).pop() || '';
      let json = null; try { json = JSON.parse(line); } catch { /* 非 JSON 留原文 */ }
      return { ok: !!(json && json.ok), output: out, json };
    } catch (e) {
      const out = [e.stdout, e.stderr, e.message].filter(Boolean).join('\n').trim();
      return { ok: false, output: out || '自愈执行器退出异常', json: null };
    }
  }

  /* ── 皮肤启停闸门（skin-state 等价物）──
     只存在 App 自己的 dataDir。自愈读它决定「要不要自动装回」：
     用户按过停用（或手动关了自愈），就老老实实待着，不写入任何东西。 */
  const skinStatePath = join(dataDir, 'skin-state.json');
  const readSkinState = () => {
    try {
      const raw = JSON.parse(readFileSync(skinStatePath, 'utf8'));
      return { enabled: raw.enabled !== false, updatedAt: Number(raw.updatedAt) || 0 };
    } catch { return { enabled: true, updatedAt: 0 }; }
  };
  const writeSkinState = (enabled) => {
    const state = { enabled: !!enabled, updatedAt: Date.now() };
    mkdirSync(dataDir, { recursive: true });
    const tmp = skinStatePath + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
      renameSync(tmp, skinStatePath);
    } catch (e) {
      try { rmSync(tmp, { force: true }); } catch { /* 清不掉算了 */ }
      throw e;
    }
    return state;
  };

  let lastHealReport = { at: null, action: 'init', ok: null, message: '还没自检过' };
  async function healCheck(source) {
    // 环境变量级 kill switch：可整段快速回退，不碰磁盘
    if (process.env.HANA_SKIN_WARDROBE_HEAL === '0') {
      lastHealReport = { at: new Date().toISOString(), action: 'disabled', ok: true, message: '自愈已被环境变量关闭（HANA_SKIN_WARDROBE_HEAL=0）' };
      return lastHealReport;
    }
    if (!readSkinState().enabled) {
      // 闸门关闭：不 spawn、不写任何文件
      lastHealReport = { at: new Date().toISOString(), action: 'paused', ok: true, message: '皮肤已停用，不会自动装回' };
      return lastHealReport;
    }
    const r = await runHeal();
    const j = r.json || null;
    lastHealReport = {
      at: new Date().toISOString(),
      action: 'heal',
      ok: !!r.ok,
      source: source || null,
      message: j
        ? (j.paused ? '自愈已暂停' : (Array.isArray(j.missing) && j.missing.length ? ('补装 ' + (j.healed || []).length + ' 个包') : '皮肤在位'))
        : (r.ok ? '皮肤在位' : String(r.output || '').slice(0, 200)),
      detail: j,
    };
    return lastHealReport;
  }

  /* ── 预装内置主题（幂等：已入库则跳过）── */
  try {
    const APP_ROOT = dirname(fileURLToPath(import.meta.url));
    const packsDir = join(APP_ROOT, 'assets', 'prebuilt', 'packs');
    if (existsSync(packsDir)) {
      for (const f of readdirSync(packsDir)) {
        if (!f.endsWith('.skinpack.json')) continue;
        const pack = JSON.parse(readFileSync(join(packsDir, f), 'utf8'));
        const dir = join(skinsDir, pack.packId);
        if (!existsSync(join(dir, 'skin.json'))) {
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, 'skin.json'), JSON.stringify(pack), 'utf8');
          sdk.logger.info('预装内置主题：' + pack.packId);
        }
      }
    }
  } catch (e) {
    sdk.logger.warn('预装内置主题失败：' + (e && e.message));
  }

  const readPending = () => {
    try {
      const v = JSON.parse(readFileSync(pendingPath, 'utf8'));
      return Array.isArray(v) ? v : [];
    } catch { return []; }
  };
  // 乐观锁的 revision：内容 sha256 前 24 位（照 hanako-xiaozhuangxia preferences.mjs）。
  // 不往 pending.json 里塞版本字段，保持与旧版账本格式兼容；写入方带上自己读到的 revision，
  // 与当前不一致就 409，不覆盖别处（agent / 另一面板）刚写的新条目。
  const revisionOf = (list) => createHash('sha256').update(JSON.stringify(list)).digest('hex').slice(0, 24);
  const writePending = (list) => {
    // 原子写：同目录临时文件 + rename，避免并发读到半截 JSON。
    const tmp = pendingPath + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8');
      renameSync(tmp, pendingPath);
    } catch (e) {
      try { rmSync(tmp, { force: true }); } catch { /* 清不掉算了 */ }
      throw e;
    }
  };

  /* ── 包 ↔ 宿主用户自定义主题 id 的映射表 ── */
  const HOST_LINK_PACK_ID = /^[A-Za-z0-9_.-]+$/;
  const isValidPackId = (packId) => typeof packId === 'string' && packId.length > 0
    && packId !== '.' && packId !== '..' && HOST_LINK_PACK_ID.test(packId);
  const readHostLinks = () => {
    try {
      const v = JSON.parse(readFileSync(hostLinksPath, 'utf8'));
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch { return {}; }
  };
  const writeHostLinks = (table) => {
    const tmp = hostLinksPath + '.tmp';
    try {
      writeFileSync(tmp, JSON.stringify(table, null, 2), 'utf8');
      renameSync(tmp, hostLinksPath);
      return { ok: true };
    } catch (e) {
      try { rmSync(tmp, { force: true }); } catch { /* 清不掉算了 */ }
      return { ok: false, error: (e && e.message) ? e.message : String(e) };
    }
  };

  /* ── 宿主注册表真值 ──
     「装没装」必须问宿主，不能问待办账本：账本只记「请求过」，
     宿主注册表才记「装着」。定位法与 patch/scripts/registry-ops.mjs 相同：
     扫三处文件里带 cssPath 的主题条目。读不到（结构变了/文件缺失）返回 null，
     前端退回账本显示。bundle 有十几 MB，挂 5 秒缓存，不每次 /skins 都整读。 */
  let hostIdsCache = { at: 0, ids: null };
  function readHostThemeIds() {
    if (Date.now() - hostIdsCache.at < 5000) return hostIdsCache.ids;
    hostIdsCache = { at: Date.now(), ids: null };
    try {
      const HANA = process.env.HANA_HOME || join(process.env.USERPROFILE || process.env.HOME || '', '.hanako');
      const target = JSON.parse(readFileSync(join(HANA, 'artifacts', 'desktop-target.json'), 'utf8')).current;
      const rd = target.renderer.versionDir;
      const sd = target.server.versionDir;
      const texts = [];
      const themeJs = join(rd, 'lib', 'theme.js');
      if (existsSync(themeJs)) texts.push(readFileSync(themeJs, 'utf8'));
      const assetsDir = join(rd, 'assets');
      if (existsSync(assetsDir)) {
        for (const n of readdirSync(assetsDir)) {
          if (!n.endsWith('.js')) continue;
          try {
            const t = readFileSync(join(assetsDir, n), 'utf8');
            if (t.includes('cssPath:') && t.includes('themes/')) { texts.push(t); break; }
          } catch { /* 读不了就跳 */ }
        }
      }
      const serverBundle = join(sd, 'bundle', 'index.js');
      if (existsSync(serverBundle)) texts.push(readFileSync(serverBundle, 'utf8'));
      const re = /(?:"([a-zA-Z0-9_.-]+)"|([a-zA-Z][a-zA-Z0-9_-]*))\s*:\s*\{\s*cssPath\s*:/g;
      const ids = new Set();
      for (const t of texts) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(t)) !== null) ids.add(m[1] || m[2]);
      }
      hostIdsCache.ids = ids;
    } catch { /* 保持 null，前端走退路 */ }
    return hostIdsCache.ids;
  }

  const listSkins = () => {
    const hostIds = readHostThemeIds();
    const out = [];
    for (const name of readdirSync(skinsDir)) {
      const dir = join(skinsDir, name);
      if (!statSync(dir).isDirectory()) continue;
      const f = join(dir, 'skin.json');
      if (!existsSync(f)) continue;
      try {
        const pack = JSON.parse(readFileSync(f, 'utf8'));
        const t = pack.theme || {};
        // v3 双套：appearance/background/material 在 theme.variants[] 里；v2 单套在 theme 顶层。
        const variants = Array.isArray(t.variants) ? t.variants : null;
        const appearance = variants
          ? ((variants.find((v) => v.appearance === 'dark') || variants[0] || {}).appearance || 'dark')
          : (t.appearance || 'dark');
        const hasBackground = variants
          ? variants.some((v) => v.background && (v.background.asset || v.background.dataUri))
          : !!(t.background && (t.background.asset || t.background.dataUri));
        const material = variants
          ? (variants[0] && variants[0].material && (variants[0].material.material || variants[0].material.tier)) || null
          : (t.material ? t.material.material || t.material.tier : null);
        out.push({
          packId: pack.packId || name,
          names: pack.names || {},
          tags: pack.tags || [],
          group: pack.group || '',
          favorite: !!pack.favorite,
          schema: pack.schema,
          appearance,
          hasBackground,
          material,
          frame: t.frame ? t.frame.kind : null,
          // 宿主真值：这个皮肤的主题现在装没装。null = 查不到宿主，前端退回账本。
          // v3 双套注册成 -dark / -light 两个 id，任一存在即视为已装。
          hostInstalled: hostIds
            ? (variants
              ? ['hana-' + (pack.packId || name) + '-dark', 'hana-' + (pack.packId || name) + '-light'].some((id) => hostIds.has(id))
              : hostIds.has('hana-' + (pack.packId || name)))
            : null,
          // 封面 data URI 直接随列表下发（不走 /shot 端点：零请求、零认证问题）
          hasShot: !!(t.shot || pack.shot),
          shotData: t.shot || pack.shot || null,
          dir,
        });
      } catch (e) {
        sdk.logger.warn('皮肤包解析失败：' + name + ' ' + e.message);
      }
    }
    return out.sort((a, b) => (b.favorite - a.favorite) || a.packId.localeCompare(b.packId));
  };

  /* ── t45 · deco 图层：净化 + 热应用（调执行器 decorefresh）── */
  function sanitizeDecoLayers(arr) {
    const out = [];
    const safe = /^[A-Za-z0-9._-]{1,80}$/;
    const anchors = new Set(['user-bubble', 'input-card', 'assistant-msg', 'workspace-card', 'tool-group', 'window-root',
      /* B1 侧栏四锚点（2026-12-27）—— 会话行 _sessionItem_ 本轮不挂 */
      'sidebar-host', 'session-search', 'user-bar', 'activity-bar', 'activity-bar-box', 'avatar-row', 'send-btn']);
    const edges = ['top-right', 'top-left', 'bottom-right', 'bottom-left', 'top-full', 'bottom-full', 'left-full', 'right-full'];
    const blends = ['normal', 'screen', 'overlay', 'soft-light', 'multiply', 'luminosity'];
    const num = (v, d, min, max) => { const n = Number(v); if (!Number.isFinite(n)) return d; return Math.max(min, Math.min(max, n)); };
    for (const l of arr.slice(0, 24)) {
      if (!l || typeof l !== 'object') continue;
      const asset = String(l.asset || '');
      if (!safe.test(asset)) continue;
      const anchor = String(l.anchor || '');
      if (!anchors.has(anchor)) continue;
      out.push({
        id: /^[a-z0-9-]{3,40}$/i.test(String(l.id || '')) ? String(l.id) : ('l-' + Math.random().toString(36).slice(2, 10)),
        name: String(l.name || '').slice(0, 60),
        enabled: l.enabled !== false,
        asset, anchor,
        slot: l.slot === 'before' ? 'before' : 'after',
        pos: { edge: edges.includes(l.pos && l.pos.edge) ? l.pos.edge : 'top-right',
          x: Math.round(num(l.pos && l.pos.x, 8, 0, 2000)), y: Math.round(num(l.pos && l.pos.y, 6, 0, 2000)) },
        size: { w: Math.round(num(l.size && l.size.w, 24, 4, 2000)), h: Math.round(num(l.size && l.size.h, 24, 4, 2000)) },
        opacity: Math.max(0, Math.min(1, num(l.opacity, 0.9, 0, 1))),
        rotate: Math.round(num(l.rotate, 0, -180, 180)),
        blend: blends.includes(l.blend) ? l.blend : 'normal',
        repeat: l.repeat === 'tile' ? 'tile' : 'single',
      });
    }
    return out;
  }
  function sanitizeHardcoded(h) {
    const out = {};
    if (h && typeof h === 'object') {
      if (h.userBubble === false) out.userBubble = false;
      if (h.inputCard === false) out.inputCard = false;
    }
    return out;
  }
  async function runDecoRefresh(packId) {
    try {
      const script = findExecutor();
      if (!script) return { ok: false, error: MISSING_EXECUTOR_OUTPUT };
      const perm = execChildPerms(script);
      const hanaHome = join(dataDir, '..', '..');
      const node = await resolveNode();
      try {
        const out = execFileSync(node, [...perm, script, '--hana-home', hanaHome, 'decorefresh', '--pack', packId, '--apply'], {
          encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true,
        });
        const line = out.trim().split('\n').filter(Boolean).pop() || '';
        let json = null; try { json = JSON.parse(line); } catch { /* 非 JSON 留原文 */ }
        return { ok: !!(json && json.ok), json, output: out.slice(-2000) };
      } catch (e) {
        const out = [e.stdout, e.stderr, e.message].filter(Boolean).join('\n').trim();
        let json = null; try { json = JSON.parse(out.split('\n').filter(Boolean).pop() || ''); } catch { /* */ }
        return { ok: false, json, output: out.slice(-2000), error: String((e && e.message) || e) };
      }
    } catch (e) {
      return { ok: false, error: 'decorefresh 异常：' + String((e && e.message) || e) };
    }
  }

  /* ── 路由 ── */
  await sdk.routes.register((app) => {
    app.get('/skins', (c) => c.json({ ok: true, skins: listSkins() }));

    /* ── t45 · deco 素材库 + 图层读写 ── */
    const decoDir = join(dataDir, 'deco');
    const decoFileRe = /^[A-Za-z0-9._-]{1,80}$/;

    app.get('/deco/assets', (c) => {
      const list = [];
      try {
        if (existsSync(decoDir)) {
          for (const n of readdirSync(decoDir)) {
            if (!/\.(png|webp|jpe?g)$/i.test(n)) continue;
            let st = null; try { st = statSync(join(decoDir, n)); } catch { /* */ }
            list.push({ file: n, name: n, size: st ? st.size : 0, mtime: st ? st.mtimeMs : 0 });
          }
        }
      } catch (e) { return c.json({ ok: false, error: e.message }, 500); }
      list.sort((a, b) => b.mtime - a.mtime);
      return c.json({ ok: true, assets: list });
    });

    app.get('/deco/assets/:file', (c) => {
      const f = c.req.param('file');
      if (!decoFileRe.test(f)) return c.text('bad name', 400);
      const p = join(decoDir, f);
      if (!existsSync(p)) return c.text('not found', 404);
      const buf = readFileSync(p);
      const mime = /\.png$/i.test(f) ? 'image/png' : /\.webp$/i.test(f) ? 'image/webp' : 'image/jpeg';
      return c.body(buf, 200, { 'content-type': mime, 'cache-control': 'max-age=300' });
    });

    app.post('/deco/assets', async (c) => {
      const body = await c.req.json().catch(() => null);
      if (!body || typeof body.dataUrl !== 'string') return c.json({ ok: false, error: 'dataUrl 缺失' }, 400);
      const m = /^data:(image\/(?:png|webp|jpeg));base64,([A-Za-z0-9+/=\s]+)$/.exec(body.dataUrl);
      if (!m) return c.json({ ok: false, error: '只收 PNG / WebP / JPEG 的 dataURL' }, 400);
      const buf = Buffer.from(m[2], 'base64');
      if (!buf.length) return c.json({ ok: false, error: '空图' }, 400);
      if (buf.length > 256 * 1024) return c.json({ ok: false, error: '素材太大（上限 256KB）' }, 413);
      const ext = m[1] === 'image/png' ? 'png' : m[1] === 'image/webp' ? 'webp' : 'jpg';
      const file = createHash('sha1').update(buf).digest('hex').slice(0, 8) + '.' + ext;
      try { mkdirSync(decoDir, { recursive: true }); writeFileSync(join(decoDir, file), buf); }
      catch (e) { return c.json({ ok: false, error: '写入失败：' + e.message }, 500); }
      const name = (typeof body.name === 'string' && body.name.slice(0, 80)) || file;
      return c.json({ ok: true, asset: { file, name, size: buf.length } });
    });

    app.get('/skins/:packId/deco', (c) => {
      const id = c.req.param('packId');
      const f = join(skinsDir, id, 'skin.json');
      if (!existsSync(f)) return c.json({ ok: false, error: '不存在' }, 404);
      try {
        const pack = JSON.parse(readFileSync(f, 'utf8'));
        const d = pack.deco || {};
        return c.json({ ok: true, layers: Array.isArray(d.layers) ? d.layers : [], hardcoded: d.hardcoded || {} });
      } catch (e) { return c.json({ ok: false, error: '解析失败：' + e.message }, 500); }
    });

    app.post('/skins/:packId/deco', async (c) => {
      const id = c.req.param('packId');
      if (!isValidPackId(id)) return c.json({ ok: false, error: 'packId 非法' }, 400);
      const f = join(skinsDir, id, 'skin.json');
      if (!existsSync(f)) return c.json({ ok: false, error: '不存在' }, 404);
      const body = await c.req.json().catch(() => null);
      if (!body || !Array.isArray(body.layers)) return c.json({ ok: false, error: 'layers 必须是数组' }, 400);
      if (body.layers.length > 24) return c.json({ ok: false, error: '最多 24 层' }, 400);
      const pack = JSON.parse(readFileSync(f, 'utf8'));
      const clean = sanitizeDecoLayers(body.layers);
      pack.deco = { version: 1, layers: clean, hardcoded: sanitizeHardcoded(body.hardcoded) };
      writeFileSync(f, JSON.stringify(pack, null, 2), 'utf8');
      const r = await runDecoRefresh(id);
      return c.json({ ok: true, saved: true, layers: clean.length, hot: (r.json || { flipped: false, note: r.error || (r.output || '').slice(-200) || '执行器无输出' }) });
    });

    /* ── 诊断 · CDP 调试端口开关 ──
       真源：APP_DATA/settings.json 的 cdpEnabled；宿主 bootstrap 在启动时读同一个文件（由
       .hanako-cn\diagnostics\patch-asar-cdp.mjs 注入）。这里只负责读写 + 探一下端口是否已在监听。 */
    const SETTINGS_FILE = join(dataDir, 'settings.json');
    function readSettingsFile() {
      try { const j = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8')); return (j && typeof j === 'object') ? j : {}; } catch { return {}; }
    }
    function writeSettingsFile(s) {
      try { mkdirSync(dataDir, { recursive: true }); writeFileSync(SETTINGS_FILE, JSON.stringify(s, null, 2), 'utf8'); return true; }
      catch (e) { sdk.logger.warn('settings.json 写入失败：' + e.message); return false; }
    }
    async function probeCdp(port = 9333) {
      try {
        const r = await fetch('http://127.0.0.1:' + port + '/json/version', { signal: AbortSignal.timeout(800) });
        if (!r.ok) return { listening: false, browser: '' };
        const j = await r.json().catch(() => ({}));
        return { listening: true, browser: String((j && j.Browser) || '') };
      } catch { return { listening: false, browser: '' }; }
    }
    app.get('/diag', async (c) => {
      const s = readSettingsFile();
      const p = await probeCdp(9333);
      return c.json({ ok: true, cdpEnabled: s.cdpEnabled === true, port: 9333, listening: p.listening, browser: p.browser });
    });
    app.post('/diag', async (c) => {
      const body = await c.req.json().catch(() => null);
      if (!body || typeof body.cdpEnabled !== 'boolean') return c.json({ ok: false, error: 'cdpEnabled 必须是布尔值' }, 400);
      const s = readSettingsFile();
      s.cdpEnabled = body.cdpEnabled;
      if (!writeSettingsFile(s)) return c.json({ ok: false, error: '写入 settings.json 失败' }, 500);
      const p = await probeCdp(9333);
      return c.json({ ok: true, cdpEnabled: s.cdpEnabled, port: 9333, listening: p.listening });
    });

    /* ── Step2 · 生图供应商目录（只读，不改用户偏好）──
       provider:media-providers 是宿主 bus 动词；返回目录快照，单次选择不动 preferences。 */
    const MEDIA_SETTINGS = join(dataDir, 'media-settings.json');
    function readMediaSettings() {
      try {
        const j = JSON.parse(readFileSync(MEDIA_SETTINGS, 'utf8'));
        return (j && typeof j === 'object') ? j : {};
      } catch { return {}; }
    }
    function writeMediaSettings(s) {
      try {
        mkdirSync(dataDir, { recursive: true });
        writeFileSync(MEDIA_SETTINGS, JSON.stringify(s, null, 2), 'utf8');
        return true;
      } catch (e) {
        sdk.logger.warn('media-settings 写入失败：' + e.message);
        return false;
      }
    }
    const LOCAL_URL_RE = /^(?:https?:\/\/)?(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:\/|$)/i;
    /** 本地还是云端：运行时/本地适配器、或任一 url 字段指向回环 → 本地；其余一律按云端算（宁严不宽） */
    function isLocalMediaProvider(p) {
      if (!p || typeof p !== 'object') return false;
      const kind = (p.source && p.source.kind) || '';
      if (kind === 'runtime' || kind === 'local') return true;
      for (const v of [p.baseUrl, p.endpoint, p.url, p.runtime && p.runtime.baseUrl, p.runtime && p.runtime.url, p.runtime && p.runtime.endpoint]) {
        if (typeof v === 'string' && LOCAL_URL_RE.test(v)) return true;
      }
      if (p.runtime && (p.runtime.kind === 'local' || p.runtime.local === true)) return true;
      if (p.local === true) return true;
      return false;
    }
    function providerBrief(p) {
      const models = (Array.isArray(p.models) ? p.models : []).map((m) => ({
        id: m.id,
        displayName: m.displayName || m.name || m.id,
        supportsEdit: !!m.supportsEdit,
        adapterAvailable: m.adapterAvailable !== false,
        ratios: Array.isArray(m.ratios) ? m.ratios : [],
        resolutions: Array.isArray(m.resolutions) ? m.resolutions : [],
      }));
      return {
        providerId: p.providerId || p.id,
        displayName: p.displayName || p.providerId || p.id,
        local: isLocalMediaProvider(p),
        authType: p.authType || null,
        hasCredentials: p.hasCredentials !== false,
        unavailableReason: p.unavailableReason || null,
        defaultModelId: p.defaultModelId || null,
        models,
      };
    }
    async function readImageCatalog() {
      const raw = await sdk.bus.request('provider:media-providers', { capability: 'image_generation' });
      const providers = Object.values((raw && raw.providers) || {}).map(providerBrief);
      // 注意：宿主动词只给 selection 策略（defaultConfigured 等），**不给具体 provider/model**
      const selection = (raw && raw.selection) || null;
      return { providers, selection };
    }
    /** 默认生图模型的真源是 user/preferences.json（App 读不到，走执行器）*/
    async function readHostDefaultImageModel() {
      const out = { ok: false, provider: null, model: null, error: null, source: 'user/preferences.json#imageGeneration.defaultImageModel' };
      try {
        const script = findExecutor();
        if (!script) { out.error = MISSING_EXECUTOR_OUTPUT; return out; }
        const perm = execChildPerms(script);
        const hanaHome = join(dataDir, '..', '..');
        const node = await resolveNode();
        try {
          const raw = execFileSync(node, [...perm, script, '--hana-home', hanaHome, 'image-default'], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, windowsHide: true });
          const line = raw.trim().split('\n').filter(Boolean).pop() || '';
          const j = JSON.parse(line);
          return { ...out, ...j, source: out.source };
        } catch (e) {
          const txt = [e && e.stdout, e && e.stderr, e && e.message].filter(Boolean).join('\n').trim();
          const line = txt.split('\n').filter(Boolean).pop() || '';
          try { return { ...out, ...JSON.parse(line), source: out.source }; } catch { /* 落下去 */ }
          out.error = String((e && e.message) || e);
          return out;
        }
      } catch (e) {
        out.error = 'image-default 异常：' + String((e && e.message) || e);
        return out;
      }
    }

    app.get('/media/state', async (c) => {
      const confs = readMediaSettings().confirmations || {};
      let cat;
      try { cat = await readImageCatalog(); }
      catch (e) {
        return c.json({ ok: false, error: String((e && e.message) || e), code: (e && e.code) || null, hasDefault: false, current: null, providers: [], confirmations: confs });
      }
      const { providers, selection } = cat;
      const def = await readHostDefaultImageModel();
      let current = null;
      if (def.ok && def.provider && def.model) {
        const p = providers.find((x) => x.providerId === def.provider) || null;
        const m = p ? (p.models.find((x) => x.id === def.model) || null) : null;
        current = {
          providerId: def.provider,
          providerName: p ? p.displayName : def.provider,
          modelId: def.model,
          modelName: m ? m.displayName : def.model,
          local: !!(p && p.local),
          known: !!p,
          hasCredentials: p ? p.hasCredentials : null,
          unavailableReason: p ? p.unavailableReason : null,
          confirmed: !!confs[def.provider + '/' + def.model],
        };
      }
      return c.json({
        ok: true,
        hasDefault: !!current,
        current,
        defaultSource: def.source,
        defaultError: def.ok ? null : def.error,
        defaultConfiguredFlag: selection ? selection.defaultConfigured === true : null,
        providers,
        confirmations: confs,
      });
    });

    /* ── Step2 · 云端确认门：按 providerId+modelId 记在衣橱自己的设置里，可撤销 ── */
    app.post('/media/confirm', async (c) => {
      const body = await c.req.json().catch(() => null);
      const providerId = String((body && body.providerId) || '');
      const modelId = String((body && body.modelId) || '');
      if (!/^[A-Za-z0-9_.:-]{1,120}$/.test(providerId) || !/^[A-Za-z0-9_.:\/-]{1,160}$/.test(modelId)) {
        return c.json({ ok: false, error: 'providerId/modelId 非法' }, 400);
      }
      const key = providerId + '/' + modelId;
      const st = readMediaSettings();
      st.confirmations = st.confirmations || {};
      if (body && body.revoke) {
        delete st.confirmations[key];
        writeMediaSettings(st);
        return c.json({ ok: true, revoked: true, key, confirmations: st.confirmations });
      }
      st.confirmations[key] = {
        at: new Date().toISOString(),
        providerName: String((body && body.providerName) || '').slice(0, 80),
        modelName: String((body && body.modelName) || '').slice(0, 80),
      };
      const written = writeMediaSettings(st);
      return c.json({ ok: written, confirmed: written, key, confirmations: st.confirmations, error: written ? undefined : '写入失败' });
    });

    /* ── Step2 · prompt 模板（预览用；模板只在 matte.mjs 里定义一份）── */
    app.get('/media/prompt-sample', (c) => {
      const subject = String(c.req.query('subject') || '一片银灰的树叶').slice(0, 120);
      const style = String(c.req.query('style') || 'flat');
      const bg = String(c.req.query('bg') || 'white');
      return c.json({
        ok: true,
        prompt: buildPrompt({ subject, style, bg }),
        styles: Object.entries(PROMPT_STYLES).map(([id, label]) => ({ id, label })),
        bgColors: BG_COLORS,
      });
    });

    /* ══ Step2 · 第 6 块：提交 → 轮询 → 后处理 → 候选 → 进素材库 ══
       dryRun 只走本地合成图（不联网），用来验链；真实提交仍挡在确认门后面。 */
    const GEN_DIR = join(dataDir, 'tmp', 'gen');
    const GEN_TASKS = join(dataDir, 'gen-tasks.json');
    function readGenTasks() {
      try { const j = JSON.parse(readFileSync(GEN_TASKS, 'utf8')); return Array.isArray(j) ? j : []; } catch { return []; }
    }
    function writeGenTasks(list) {
      try { mkdirSync(dataDir, { recursive: true }); writeFileSync(GEN_TASKS, JSON.stringify(list.slice(-60), null, 2), 'utf8'); return true; } catch { return false; }
    }
    /** 当前生图目标（默认模型 + 本地/云端判定）*/
    async function currentTarget() {
      const def = await readHostDefaultImageModel();
      if (!def.ok || !def.provider || !def.model) {
        return { ok: false, error: '没有默认生图模型：去「设置 → 模型」里指定一个，这里不猜、也不改你的偏好。', code: 'NO_DEFAULT' };
      }
      let cat;
      try { cat = await readImageCatalog(); } catch (e) { return { ok: false, error: '读不到供应商目录：' + ((e && e.message) || e), code: 'NO_CATALOG' }; }
      const p = cat.providers.find((x) => x.providerId === def.provider) || null;
      const m = p ? (p.models.find((x) => x.id === def.model) || null) : null;
      return {
        ok: true,
        providerId: def.provider,
        providerName: p ? p.displayName : def.provider,
        modelId: def.model,
        modelName: m ? m.displayName : def.model,
        local: !!(p && p.local),
        hasCredentials: p ? p.hasCredentials : null,
      };
    }
    async function runExecJson(args, { timeout = 60000 } = {}) {
      const script = findExecutor();
      if (!script) return { ok: false, error: MISSING_EXECUTOR_OUTPUT };
      const perm = execChildPerms(script);
      const node = await resolveNode();
      // 执行器靠 --hana-home 认宿主要目；漏了它会回落 homedir()/.hanako，在 W 盘安装下直接 ENOENT。
      const hanaHome = join(dataDir, '..', '..');
      // 权限模型默认禁止 dlopen（ERR_DLOPEN_DISABLED），sharp 是原生模块 → 这个子进程要 --allow-addons。
      // 只给本函数加，不动 execChildPerms：别的执行器不需要原生模块。
      try {
        const out = execFileSync(node, [...perm, '--allow-addons', script, '--hana-home', hanaHome, ...args], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, windowsHide: true, timeout });
        const line = out.trim().split('\n').filter(Boolean).pop() || '';
        try { return { ...JSON.parse(line), output: out.slice(-1500) }; } catch { return { ok: false, error: '执行器输出不是 JSON', output: out.slice(-1500) }; }
      } catch (e) {
        const out = [e && e.stdout, e && e.stderr].filter(Boolean).join('\n').trim();
        const line = out.split('\n').filter(Boolean).pop() || '';
        try { return { ...JSON.parse(line), output: out.slice(-1500) }; } catch { /* 落下去 */ }
        return { ok: false, error: String((e && e.message) || e), output: out.slice(-1500) };
      }
    }

    app.post('/media/generate', async (c) => {
      const body = await c.req.json().catch(() => ({}));
      const t = await currentTarget();
      if (!t.ok) return c.json({ ok: false, code: t.code, error: t.error }, 409);
      // dryRun 只在本机合成，不发任何网络请求 → 不该被云端确认门拦。门只管真发送。
      const dryRun = !!body.dryRun;
      const confs = readMediaSettings().confirmations || {};
      const key = t.providerId + '/' + t.modelId;
      if (!dryRun && !t.local && !confs[key]) {
        return c.json({ ok: false, code: 'NEED_CONFIRM', error: '云端供应商首次发送需要确认', current: t }, 409);
      }
      const subject = String(body.subject || '').slice(0, 120) || '一片银灰的树叶';
      const style = String(body.style || 'flat');
      const bg = ['white', 'green'].includes(String(body.bg)) ? String(body.bg) : 'white';
      const count = Math.max(1, Math.min(4, Number(body.count) || 1));
      const maxEdge = [256, 384].includes(Number(body.maxEdge)) ? Number(body.maxEdge) : 384;
      const prompt = buildPrompt({ subject, style, bg });
      const localId = 'gen-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
      const record = {
        taskId: localId, localId, prompt, subject, style, bg, count, maxEdge,
        providerId: t.providerId, modelId: t.modelId, modelName: t.modelName,
        dryRun, createdAt: new Date().toISOString(), status: 'queued', files: [],
      };
      if (dryRun) {
        const dir = join(GEN_DIR, localId);
        mkdirSync(dir, { recursive: true });
        for (let i = 0; i < count; i++) {
          const out = join(dir, 'src-' + i + '.png');
          const j = await runExecJson(['synth', '--out', out, '--seed', String((Date.now() % 97) + i * 13 + 1), '--bg', bg]);
          if (j.ok) record.files.push({ name: basename(out), path: out });
          else return c.json({ ok: false, code: 'SYNTH_FAILED', error: '本地合成图失败：' + (j.error || '未知'), output: j.output || null }, 500);
        }
        record.status = 'ready';
      } else {
        let r;
        try {
          r = await sdk.bus.request('media:generate-image', {
            scope: 'app',
            input: { prompt, providerId: t.providerId, modelId: t.modelId, deliveryMode: 'response', options: {} },
          });
        } catch (e) {
          return c.json({ ok: false, code: 'SUBMIT_FAILED', error: '提交失败：' + ((e && e.message) || e) }, 502);
        }
        const hostId = (r && (r.taskId || (Array.isArray(r.tasks) && r.tasks[0] && r.tasks[0].taskId))) || null;
        const inlineFiles = Array.isArray(r && r.files) ? r.files : [];
        sdk.logger.info('media-generate raw: ' + JSON.stringify({ ok: r && r.ok, kind: r && r.kind, taskId: hostId, status: r && r.status, inline: inlineFiles.length, keys: Object.keys((inlineFiles[0] && typeof inlineFiles[0] === 'object') ? inlineFiles[0] : {}) }).slice(0, 400));
        record.taskId = hostId || localId;
        record.hostTaskId = hostId;
        record.batchId = (r && r.batchId) || null;
        record.hostOk = !!(r && r.ok);
        record.status = (r && r.status) || 'submitted';
        if (inlineFiles.length) {
          // response 投递：产物可能直接内联回来 → 落盘当源图，后面走同一条后处理链
          const dir = join(GEN_DIR, localId);
          mkdirSync(dir, { recursive: true });
          const saved = [];
          for (let i = 0; i < inlineFiles.length; i++) {
            const f = inlineFiles[i];
            const src = typeof f === 'string' ? f : String((f && (f.dataUrl || f.data || f.base64 || f.url)) || '');
            const m = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(src);
            if (!m) continue;
            const ext = /png/i.test(m[1]) ? 'png' : /webp/i.test(m[1]) ? 'webp' : 'jpg';
            const out = join(dir, 'src-' + i + '.' + ext);
            try { writeFileSync(out, Buffer.from(m[2], 'base64')); saved.push({ name: basename(out), path: out }); } catch { /* 坏图跳过 */ }
          }
          record.files = saved;
          record.inline = true;
          record.status = saved.length ? 'ready' : 'failed';
          if (!saved.length) record.failReason = '宿主返回了内联产物，但不是 dataURL 形态';
        } else if (!hostId) {
          record.status = 'failed';
          record.failReason = '宿主既没返回 taskId 也没返回内联产物';
        }
      }
      const list = readGenTasks(); list.push(record); writeGenTasks(list);
      sdk.logger.info('media-generate: ' + record.taskId + ' dryRun=' + record.dryRun + ' status=' + record.status + ' count=' + count);
      return c.json({ ok: true, taskId: record.taskId, prompt, target: t, dryRun: record.dryRun, count, maxEdge, status: record.status });
    });

    app.get('/media/task', async (c) => {
      const id = String(c.req.query('id') || '');
      const list = readGenTasks();
      const rec = list.find((x) => x.taskId === id) || null;
      if (!rec) return c.json({ ok: false, error: '未知任务' }, 404);
      if (rec.dryRun) {
        return c.json({ ok: true, taskId: id, status: rec.status, dryRun: true, files: rec.files, prompt: rec.prompt });
      }
      let t = null;
      try { t = await sdk.media.getTask(rec.hostTaskId || id, { scope: 'own' }); }
      catch (e) { return c.json({ ok: false, code: 'POLL_FAILED', error: '轮询失败：' + ((e && e.message) || e), status: rec.status }, 502); }
      if (!t) return c.json({ ok: false, code: 'NO_TASK', error: '宿主没有这个任务', status: rec.status }, 404);
      let files = [];
      const ready = ['ready', 'succeeded', 'success', 'completed', 'done'].includes(String(t.status));
      if (ready) {
        try {
          const rr = await sdk.media.getTaskResources(rec.hostTaskId || id, { scope: 'own' });
          files = ((rr && rr.resources) || []).map((x) => ({
            name: x.name,
            path: x.resource && x.resource.kind === 'local-file' ? x.resource.path : null,
            resource: x.resource || null,
          })).filter((x) => x.path);
        } catch (e) { /* 资源还没落地，下次轮询再说 */ }
      }
      rec.status = t.status || rec.status;
      rec.failReason = t.failReason || null;
      if (files.length) rec.files = files;
      writeGenTasks(list);
      return c.json({ ok: true, taskId: id, status: rec.status, failReason: rec.failReason, files: rec.files, prompt: rec.prompt });
    });

    app.post('/media/collect', async (c) => {
      try {
      const body = await c.req.json().catch(() => ({}));
      const id = String(body.taskId || '');
      const list = readGenTasks();
      const rec = list.find((x) => x.taskId === id);
      if (!rec) return c.json({ ok: false, error: '未知任务' }, 404);
      const maxEdge = [256, 384].includes(Number(body.maxEdge)) ? Number(body.maxEdge) : (rec.maxEdge || 384);
      // App 进程不一定有源图所在目录（如宿主 plugin-data）的读权限，existsSync 会抛 EACCES。
      // 读不到就当它在 —— 真正读文件的是执行器子进程，它有更宽的读权。
      const safeExists = (p) => { try { return existsSync(p); } catch { return true; } };
      const srcs = (rec.files || []).filter((x) => x && x.path && safeExists(x.path));
      if (!srcs.length) {
        return c.json({ ok: false, code: 'NO_FILES', error: '任务还没有可用文件（状态 ' + (rec.status || '?') + '）', status: rec.status }, 409);
      }
      const dir = join(GEN_DIR, id);
      mkdirSync(dir, { recursive: true });
      const candidates = [];
      for (let i = 0; i < srcs.length; i++) {
        const out = join(dir, 'cand-' + i + '.webp');
        const j = await runExecJson(['matte', '--in', srcs[i].path, '--out', out, '--bg', rec.bg || 'white', '--max-edge', String(maxEdge)]);
        candidates.push({
          index: i, name: basename(out), file: j.ok ? out : null,
          pass: !!j.pass, reasons: j.reasons || [], metrics: j.metrics || null,
          w: j.width || null, h: j.height || null, size: j.size || null,
          error: j.ok ? null : (j.error || '后处理失败'),
        });
      }
      rec.maxEdge = maxEdge;
      rec.candidates = candidates.map((x) => ({ name: x.name, pass: x.pass, w: x.w, h: x.h, size: x.size }));
      writeGenTasks(list);
      sdk.logger.info('media-collect: ' + id + ' 候选 ' + candidates.length + ' 过质检 ' + candidates.filter((x) => x.pass).length);
      return c.json({ ok: true, taskId: id, maxEdge, candidates });
      } catch (e) {
        sdk.logger.warn('media-collect 异常: ' + ((e && e.stack) || e));
        return c.json({ ok: false, code: 'COLLECT_FAILED', error: String((e && e.message) || e), stack: String((e && e.stack) || '').slice(0, 600) }, 500);
      }
    });

    app.get('/media/candidate', (c) => {
      const task = String(c.req.query('task') || '');
      const name = String(c.req.query('name') || '');
      if (!/^[A-Za-z0-9._-]{1,48}$/.test(task) || !/^[A-Za-z0-9._-]{1,48}$/.test(name)) return c.text('bad name', 400);
      const p = join(GEN_DIR, task, name);
      if (!existsSync(p)) return c.text('not found', 404);
      return c.body(readFileSync(p), 200, { 'content-type': 'image/webp', 'cache-control': 'max-age=120' });
    });

    /* 选一张：进素材库 + 立即加为图层，走 Step 1 的热通道 */
    app.post('/media/use', async (c) => {
      const body = await c.req.json().catch(() => ({}));
      const task = String(body.taskId || '');
      const name = String(body.name || '');
      const packId = String(body.packId || '');
      if (!isValidPackId(packId)) return c.json({ ok: false, error: 'packId 非法' }, 400);
      if (!/^[A-Za-z0-9._-]{1,48}$/.test(task) || !/^[A-Za-z0-9._-]{1,48}$/.test(name)) return c.json({ ok: false, error: '候选名非法' }, 400);
      const src = join(GEN_DIR, task, name);
      if (!existsSync(src)) return c.json({ ok: false, error: '候选文件不在了' }, 404);
      const buf = readFileSync(src);
      if (!buf.length) return c.json({ ok: false, error: '空图' }, 400);
      const asset = createHash('sha1').update(buf).digest('hex').slice(0, 8) + '.webp';
      try { mkdirSync(decoDir, { recursive: true }); writeFileSync(join(decoDir, asset), buf); }
      catch (e) { return c.json({ ok: false, error: '素材写入失败：' + e.message }, 500); }
      const f = join(skinsDir, packId, 'skin.json');
      if (!existsSync(f)) return c.json({ ok: false, error: '包不存在', asset: { file: asset } }, 404);
      const pack = JSON.parse(readFileSync(f, 'utf8'));
      const d = (pack.deco && typeof pack.deco === 'object') ? pack.deco : {};
      const layers = Array.isArray(d.layers) ? d.layers.slice() : [];
      if (layers.length >= 24) return c.json({ ok: false, error: '最多 24 层', asset: { file: asset } }, 400);
      layers.push({
        id: 'l-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
        name: String(body.label || 'AI 生成').slice(0, 40),
        enabled: true, asset, anchor: 'user-bubble', slot: 'after',
        pos: { edge: 'top-right', x: 4, y: 4 }, size: { w: 20, h: 20 },
        opacity: 0.9, rotate: 0, blend: 'normal', repeat: 'single',
      });
      pack.deco = { version: 1, layers: sanitizeDecoLayers(layers), hardcoded: sanitizeHardcoded(d.hardcoded) };
      writeFileSync(f, JSON.stringify(pack, null, 2), 'utf8');
      const r = await runDecoRefresh(packId);
      const hot = r.json || { flipped: false, note: r.error || (r.output || '').slice(-200) || '执行器无输出' };
      sdk.logger.info('media-use: ' + asset + ' → ' + packId + ' flipped=' + !!(hot && (hot.flipped || (hot.flip && hot.flip.flipped))));
      return c.json({ ok: true, asset: { file: asset, size: buf.length }, layer: pack.deco.layers[pack.deco.layers.length - 1], layers: pack.deco.layers.length, hot });
    });

    // 读单个包的完整内容（工作台要用配色表）
    app.get('/skins/:packId', (c) => {
      const id = c.req.param('packId');
      const f = join(skinsDir, id, 'skin.json');
      if (!existsSync(f)) return c.json({ ok: false, error: '不存在' }, 404);
      try { return c.json({ ok: true, pack: JSON.parse(readFileSync(f, 'utf8')) }); }
      catch (e) { return c.json({ ok: false, error: '解析失败：' + e.message }, 500); }
    });

    // 封面图：包里存的是 data URI，这里解码后按需下发
    app.get('/skins/:packId/shot', (c) => {
      const id = c.req.param('packId');
      const f = join(skinsDir, id, 'skin.json');
      if (!existsSync(f)) return c.text('not found', 404);
      let shot;
      try { shot = JSON.parse(readFileSync(f, 'utf8'))?.theme?.shot || JSON.parse(readFileSync(f, 'utf8'))?.shot; } catch { return c.text('bad pack', 500); }
      if (!shot) return c.text('no shot', 404);
      const m = /^data:([^;]+);base64,([\s\S]+)$/.exec(shot);
      if (!m) return c.text('unsupported shot format', 415);
      const buf = Buffer.from(m[2], 'base64');
      return c.body(buf, 200, { 'content-type': m[1], 'cache-control': 'max-age=60' });
    });

    // 只改收藏位（前端不改整包）
    app.post('/skins/:packId/favorite', async (c) => {
      const id = c.req.param('packId');
      const f = join(skinsDir, id, 'skin.json');
      if (!existsSync(f)) return c.json({ ok: false, error: '不存在' }, 404);
      const body = await c.req.json().catch(() => ({}));
      const pack = JSON.parse(readFileSync(f, 'utf8'));
      pack.favorite = !!body.favorite;
      writeFileSync(f, JSON.stringify(pack, null, 2), 'utf8');
      return c.json({ ok: true, packId: id, favorite: pack.favorite });
    });

    app.post('/skins', async (c) => {
      const body = await c.req.json();
      const pack = body && body.pack;
      if (!pack || !pack.packId) return c.json({ ok: false, error: 'pack.packId 缺失' }, 400);
      const dir = join(skinsDir, pack.packId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'skin.json'), JSON.stringify(pack, null, 2), 'utf8');
      return c.json({ ok: true, packId: pack.packId, total: listSkins().length });
    });

    app.delete('/skins/:packId', (c) => {
      const id = c.req.param('packId');
      const dir = join(skinsDir, id);
      if (!existsSync(dir)) return c.json({ ok: false, error: '不存在' }, 404);
      rmSync(dir, { recursive: true, force: true });
      return c.json({ ok: true, packId: id });
    });

    // 包 ↔ 宿主用户自定义主题 id 映射（host-links.json）
    app.get('/host-links', (c) => c.json({ ok: true, links: readHostLinks() }));

    app.post('/host-links', async (c) => {
      const body = await c.req.json().catch(() => null);
      const packId = body && typeof body.packId === 'string' ? body.packId.trim() : '';
      if (!isValidPackId(packId)) {
        return c.json({ ok: false, error: 'packId 非法（只允许字母数字 _ . -）' }, 400);
      }
      const table = readHostLinks();
      if (body.links === null || body.links === undefined) {
        delete table[packId];
      } else {
        if (typeof body.links !== 'object' || Array.isArray(body.links)) {
          return c.json({ ok: false, error: 'links 必须是对象或 null' }, 400);
        }
        const clean = {};
        for (const [key, val] of Object.entries(body.links)) {
          if (!val || typeof val !== 'object' || typeof val.id !== 'string' || !val.id.trim()) continue;
          clean[key] = { id: val.id.trim(), name: typeof val.name === 'string' ? val.name : '' };
        }
        table[packId] = clean;
      }
      const w = writeHostLinks(table);
      if (!w.ok) return c.json({ ok: false, error: '写入 host-links 失败：' + w.error }, 500);
      return c.json({ ok: true, packId, links: table[packId] || null });
    });

    app.delete('/host-links/:packId', (c) => {
      const packId = c.req.param('packId');
      if (!isValidPackId(packId)) {
        return c.json({ ok: false, error: 'packId 非法（只允许字母数字 _ . -）' }, 400);
      }
      const table = readHostLinks();
      delete table[packId];
      const w = writeHostLinks(table);
      if (!w.ok) return c.json({ ok: false, error: '写入 host-links 失败：' + w.error }, 500);
      return c.json({ ok: true, packId });
    });

    app.get('/pending', (c) => {
      const pending = readPending();
      return c.json({ ok: true, pending, revision: revisionOf(pending) });
    });

    app.post('/pending', async (c) => {
      const body = await c.req.json().catch(() => ({}));
      if (!body || !body.op) return c.json({ ok: false, error: 'op 缺失' }, 400);
      const list = readPending();
      // 乐观锁（与 preferences.mjs 同做法）：带了 expectedRevision 且与当前不符 → 409，不覆盖别人的新条目。
      if (body.expectedRevision != null && String(body.expectedRevision) !== revisionOf(list)) {
        return c.json({ ok: false, error: '另一处刚改过待办队列，请刷新后再试', revision: revisionOf(list) }, 409);
      }
      const item = {
        id: 'op_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        op: body.op,
        packId: body.packId || null,
        themeId: body.themeId || null,
        at: new Date().toISOString(),
        done: false,
      };
      list.push(item);
      writePending(list);
      return c.json({ ok: true, item, total: list.length, revision: revisionOf(list) });
    });

    app.delete('/pending/:id', async (c) => {
      const id = c.req.param('id');
      const body = await c.req.json().catch(() => ({}));
      const expected = body && body.expectedRevision != null ? body.expectedRevision : c.req.query('expectedRevision');
      const list = readPending();
      if (expected != null && String(expected) !== revisionOf(list)) {
        return c.json({ ok: false, error: '另一处刚改过待办队列，请刷新后再试', revision: revisionOf(list) }, 409);
      }
      const next = list.filter((x) => x.id !== id);
      writePending(next);
      return c.json({ ok: true, total: next.length, revision: revisionOf(next) });
    });

    // 执行待办：读队列 -> 跑内置执行器 -> 标记完成（执行器自己写 pending.json）
    app.post('/execute', async (c) => {
      try {
        const r = await runExecutor();
        if (!r || typeof r !== 'object') return c.json({ ok: false, output: '执行器未返回结果' });
        return c.json({ ok: !!r.ok, output: String(r.output || '') });
      } catch (e) {
        return c.json({ ok: false, output: '执行待办异常：' + ((e && e.message) || e) });
      }
    });

    // 自愈闸门与状态：GET 看；POST { enabled?, run? } 改闸门 / 手动跑一次
    app.get('/heal', (c) => c.json({ ok: true, state: readSkinState(), last: lastHealReport }));
    app.post('/heal', async (c) => {
      const body = await c.req.json().catch(() => ({}));
      let state = readSkinState();
      if (body && typeof body.enabled === 'boolean') {
        try { state = writeSkinState(body.enabled); } catch (e) { return c.json({ ok: false, error: '写入 skin-state 失败：' + ((e && e.message) || e) }, 500); }
      }
      let last = lastHealReport;
      if (body && body.run) last = await healCheck('manual');
      return c.json({ ok: true, state, last });
    });

    app.get('/state', (c) => {
      // 只读：宿主版本 + 有多少皮肤包已入库
      let host = null;
      try {
        const p = join(process.env.HANA_HOME || process.env.USERPROFILE || process.env.HOME || '', '.hanako', 'artifacts', 'desktop-target.json');
        const t = JSON.parse(readFileSync(p, 'utf8')).current;
        host = { renderer: t.renderer.version, server: t.server.version };
      } catch { host = null; }
      const pending = readPending();
      return c.json({ ok: true, host, skins: listSkins().length, pending: pending.filter((x) => !x.done).length });
    });

    // 主题 Tokens（只读导出，给其他插件消费）——契约注释在 routes 外的 packTokens 上方
    app.get('/tokens', (c) => {
      const hostIds = readHostThemeIds();
      const wanted = c.req.query('packId');
      // ?themeId= 按宿主主题 id 反查包配置（data-theme 的值，如 hana-miku-dark）。
      // 运行时当前主题本身请读宿主根元素 data-theme 属性；这里只负责 id -> 包配置的映射。
      const wantTheme = c.req.query('themeId');
      if (wantTheme) {
        if (!/^[A-Za-z0-9_.-]+$/.test(wantTheme)) {
          return c.json({ ok: false, error: 'themeId 含非法字符' }, 400);
        }
        const m = /^hana-([A-Za-z0-9_.-]+?)(-dark|-light)?$/.exec(wantTheme);
        let resolved = null;
        if (m) {
          const variant = m[2] ? m[2].slice(1) : null;
          for (const name of readdirSync(skinsDir)) {
            const dir = join(skinsDir, name);
            if (!statSync(dir).isDirectory()) continue;
            const f = join(dir, 'skin.json');
            if (!existsSync(f)) continue;
            try {
              const pack = JSON.parse(readFileSync(f, 'utf8'));
              if (pack.packId !== m[1]) continue;
              const t = packTokens(pack, hostIds);
              const app = variant
                ? (t.appearances.find((a) => a.appearance === variant) || null)
                : (t.appearances[0] || null);
              resolved = {
                packId: t.skinId,
                variant: app ? app.appearance : variant,
                installed: t.installed,
                appearance: app,
                pack: t,
              };
              break;
            } catch { /* 下一目录 */ }
          }
        }
        return c.json({
          ok: true,
          version: 1,
          source: 'pack-config',
          themeId: wantTheme,
          resolved,
          note: '当前主题请读宿主根元素 data-theme；本接口按 themeId 反查衣橱包配置（原始配置值，非运行时快照）',
          generatedAt: new Date().toISOString(),
        });
      }
      const packs = [];
      for (const name of readdirSync(skinsDir)) {
        const dir = join(skinsDir, name);
        if (!statSync(dir).isDirectory()) continue;
        const f = join(dir, 'skin.json');
        if (!existsSync(f)) continue;
        try {
          const pack = JSON.parse(readFileSync(f, 'utf8'));
          if (wanted && pack.packId !== wanted) continue;
          packs.push(packTokens(pack, hostIds));
        } catch (e) {
          sdk.logger.warn('tokens: 包解析失败 ' + name + ' ' + e.message);
        }
      }
      return c.json({
        ok: true,
        version: 1,
        source: 'pack-config',
        note: '原始配置值（写入主题 CSS 的值），非运行时快照；字段只增不改语义，破坏性变更升 version',
        generatedAt: new Date().toISOString(),
        packs,
      });
    });

    // 视频 → 动态壁纸（本地 ffmpeg + Pillow，零网络）。body = 视频原始字节。
    // 产出入 animated WebP（data URI）+ poster；超过 5MB 硬上限时自动降档重试，仍超则拒绝。
    const resolveTool = (candidates, probeArgs) => {
      for (const p of candidates) {
        try { execFileSync(p, probeArgs, { timeout: 8000, stdio: 'ignore' }); return p; } catch { /* 下一个 */ }
      }
      return null;
    };
    let _ffmpeg = null, _ffprobe = null, _python = null;
    function ensureTools() {
      if (_ffmpeg !== null && _python !== null) return;
      const envFfmpeg = process.env.HANA_FFMPEG || null;
      _ffmpeg = resolveTool([envFfmpeg, 'ffmpeg', 'W:\\Games\\ffmpeg\\bin\\ffmpeg.exe', 'C:\\ffmpeg\\bin\\ffmpeg.exe'].filter(Boolean), ['-version']);
      _ffprobe = _ffmpeg ? _ffmpeg.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1') : null;
      // 注意：python 只认 --version，单杠 -version 是非法参数会被误判「找不到」（0.7.7 实锤）
      const envPy = process.env.HANA_PYTHON || null;
      _python = resolveTool([envPy, 'python', 'py', 'C:\\Users\\Administrator\\AppData\\Local\\Programs\\Python\\Python312\\python.exe'].filter(Boolean), ['--version']);
    }

    // 任务制：POST 收视频后立刻返回 jobId，转换在后台异步跑（不阻塞后端）；
    // 前端轮询 GET /wallpaper/job?id= 拿阶段进度。execFileSync 会独占事件循环，
    // 转换期间任何请求都答不了，所以异步段全部用 execFile Promise。
    const wpJobs = new Map(); // id → { id, stage, message, result, error, at }
    const wpJobGc = () => {
      const now = Date.now();
      for (const [id, j] of wpJobs) {
        if (now - j.at > 30 * 60 * 1000) {
          if (j.tmp) { try { rmSync(j.tmp, { recursive: true, force: true }); } catch { /* 清不掉算了 */ } }
          wpJobs.delete(id);
        }
      }
    };
    const runCmd = (cmd, args, timeoutMs) => new Promise((resolve, reject) => {
      execFile(cmd, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
        (err, stdout) => { if (err) reject(err); else resolve(String(stdout || '')); });
    });

    async function runWallpaperJob(job, opts) {
      const tmp = job.tmp;
      try {
        const inputPath = join(tmp, 'input.bin');

        job.stage = 'probe';
        job.message = '读取视频信息…';
        let duration = 0;
        try {
          const out = await runCmd(_ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', inputPath], 30000);
          duration = parseFloat(out.trim()) || 0;
        } catch { duration = 0; }
        const dur = duration > 0 ? Math.min(opts.dur, duration) : opts.dur;

        const ladder = [{ w: opts.width, f: opts.fps, q: opts.quality }];
        { let w = opts.width, f = opts.fps, qq = opts.quality;
          for (let i = 0; i < 3; i++) { qq -= 8; if (qq < 28) { qq = 40; w = Math.max(560, w - 96); f = Math.max(6, f - 2); } ladder.push({ w, f, q: qq }); } }

        let result = null, lastUri = 0;
        for (let i = 0; i < ladder.length; i++) {
          const L = ladder[i];
          job.stage = 'extract';
          job.message = '抽帧中（' + L.w + ' 宽 / ' + L.f + 'fps，第 ' + (i + 1) + ' 档）…';
          const framesDir = join(tmp, 'frames');
          rmSync(framesDir, { recursive: true, force: true });
          mkdirSync(framesDir, { recursive: true });
          await runCmd(_ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error',
            '-ss', String(opts.start), '-t', String(dur), '-i', inputPath,
            '-vf', 'scale=' + L.w + ':-2,fps=' + L.f, '-q:v', '2',
            join(framesDir, 'f%03d.png')], 120000);
          const framesN = readdirSync(framesDir).length;
          if (framesN < 2) throw new Error('抽帧失败：只出 ' + framesN + ' 帧（视频太短或格式读不了）');
          job.stage = 'encode';
          job.message = '编码 WebP（q' + L.q + '，' + (framesN + opts.dissolve) + ' 帧，这一步最慢）…';
          const webpPath = join(tmp, 'out.webp');
          const posterPath = join(tmp, 'poster.jpg');
          await runCmd(_python, [join(APP_ROOT, 'assets', 'wallpaper', 'webp_loop.py'),
            framesDir, webpPath, posterPath, String(opts.dissolve), String(L.q), String(L.f)], 180000);
          const webpBuf = readFileSync(webpPath);
          lastUri = Math.ceil(webpBuf.length * 4 / 3);
          result = { webpBuf, posterPath, L, frames: framesN };
          if (lastUri <= 5 * 1024 * 1024) break;
          job.message = '第 ' + (i + 1) + ' 档超限（' + (lastUri / 1048576).toFixed(1) + ' MB），自动降档重试…';
        }
        if (!result || lastUri > 5 * 1024 * 1024) {
          throw new Error('压缩后仍超 5MB（' + (lastUri / 1048576).toFixed(2) + ' MB），请用更短的片段');
        }

        job.stage = 'meta';
        job.message = '生成预览与尺寸…';
        let w = 0, h = 0;
        try {
          // 注意：ffprobe 读 WebP 容器在部分构建下不可靠（读出 NaN → 0×0），
          // poster.jpg 与成片同尺寸且 JPEG 探测万无一失（0.7.9 实测 0×0 教训）
          const out = await runCmd(_ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', posterPath], 30000);
          const dims = out.trim().split(',').map(Number);
          w = dims[0] || 0; h = dims[1] || 0;
        } catch { /* 尺寸拿不到就算了 */ }

        const asset = 'data:image/webp;base64,' + result.webpBuf.toString('base64');
        const poster = 'data:image/jpeg;base64,' + readFileSync(result.posterPath).toString('base64');
        job.stage = 'done';
        job.message = '完成';
        job.result = { asset, poster, width: w, height: h, frames: result.frames, fps: result.L.f, uriBytes: lastUri };
      } catch (e) {
        job.stage = 'error';
        job.message = '失败';
        job.error = (e && e.message) ? e.message : String(e);
      } finally {
        if (tmp) { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* 清不掉算了 */ } }
      }
    }

    // 分块三段式（实测决定）：宿主代理对大请求体会挂起不回（0.7.6：20MB 整块卡死 2 分钟）。
    // 开任务后前端按 2MB 一块 POST /wallpaper/chunk 追加，最后 finalize 开跑。
    app.post('/wallpaper/from-video', async (c) => {
      try {
        ensureTools();
        if (!_ffmpeg || !_ffprobe || !_python) {
          return c.json({ ok: false, error: '本机找不到 ffmpeg / python（视频转换需要它们装好并在 PATH 或默认位置）' }, 500);
        }
        const q = { get: (k) => c.req.query(k) }; // c.req.query 是方法不是对象，包一层兼容 q.get 写法
        const clamp = (v, lo, hi, def) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : def; };
        const size = Number(q.get('size')) || 0;
        if (size > 256 * 1024 * 1024) return c.json({ ok: false, error: '视频超过 256MB 上限，请先裁剪' }, 413);
        wpJobGc();
        const jobId = 'wp' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        const tmp = join(dataDir, 'tmp', 'wp-' + jobId);
        mkdirSync(tmp, { recursive: true });
        const job = { id: jobId, stage: 'uploading', message: '传输视频中…', at: Date.now(), result: null, error: null,
          tmp, received: 0, size,
          opts: {
            width: clamp(q.get('width'), 480, 1920, 800),
            fps: clamp(q.get('fps'), 4, 24, 10),
            quality: clamp(q.get('quality'), 28, 80, 42),
            dissolve: clamp(q.get('dissolve'), 0, 16, 8),
            dur: clamp(q.get('dur'), 2, 20, 10),
            start: Math.max(0, Number(q.get('start')) || 0),
          } };
        wpJobs.set(jobId, job);
        return c.json({ ok: true, jobId });
      } catch (e) {
        return c.json({ ok: false, error: '开任务失败：' + e.message }, 500);
      }
    });

    app.post('/wallpaper/chunk', async (c) => {
      try {
        const job = wpJobs.get(c.req.query('id') || '');
        if (!job) return c.json({ ok: false, error: '任务不存在或已过期' }, 404);
        if (job.stage !== 'uploading') return c.json({ ok: false, error: '任务已不在传输阶段' }, 409);
        const offset = Number(c.req.query('offset')) || 0;
        const body = await c.req.arrayBuffer();
        if (!body || !body.byteLength) return c.json({ ok: false, error: '空块' }, 400);
        if (body.byteLength > 8 * 1024 * 1024) return c.json({ ok: false, error: '单块超 8MB' }, 413);
        if (offset !== job.received) return c.json({ ok: false, error: '块序不连续（期望 offset ' + job.received + '，收到 ' + offset + '）' }, 409);
        appendFileSync(join(job.tmp, 'input.bin'), Buffer.from(body));
        job.received += body.byteLength;
        const pct = job.size > 0 ? Math.round((job.received / job.size) * 100) : '?';
        job.message = '传输视频中 ' + pct + '%…';
        return c.json({ ok: true, received: job.received });
      } catch (e) {
        return c.json({ ok: false, error: '写块失败：' + e.message }, 500);
      }
    });

    app.post('/wallpaper/finalize', async (c) => {
      try {
        const job = wpJobs.get(c.req.query('id') || '');
        if (!job) return c.json({ ok: false, error: '任务不存在或已过期' }, 404);
        if (job.stage !== 'uploading') return c.json({ ok: false, error: '任务已不在传输阶段' }, 409);
        if (job.received < 1024) return c.json({ ok: false, error: '没收到视频数据' }, 400);
        job.stage = 'queued';
        job.message = '排队转换…';
        runWallpaperJob(job, job.opts); // 不 await：后台跑
        return c.json({ ok: true });
      } catch (e) {
        return c.json({ ok: false, error: '启动转换失败：' + e.message }, 500);
      }
    });

    app.get('/wallpaper/job', (c) => {
      const job = wpJobs.get(c.req.query('id') || '');
      if (!job) return c.json({ ok: false, error: '任务不存在或已过期' }, 404);
      return c.json({ ok: true, stage: job.stage, message: job.message,
        elapsed: Math.round((Date.now() - job.at) / 1000), result: job.result, error: job.error });
    });

    /* ── Evergarden 联动（A 控制桌面壁纸 + C 取图/取视频做皮肤）──
       App 在沙箱里直接 spawn 碰不到 Evergarden 控制套接字，改用「宿主托管运行时」：
       由宿主以 local-machine 起 assets/exec/eg-bridge.mjs（普通权限），App 经 sdk.runtime.fetch 访问。
       运行时随 App 生命周期，无外部脚本、无开机自启。 */
    let egRtPromise = null;
    function ensureEgRuntime() {
      if (egRtPromise) return egRtPromise;
      egRtPromise = (async () => {
        if (!sdk.runtime || typeof sdk.runtime.start !== 'function') throw new Error('宿主 ctx.runtime 不可用（app/runtime.execute 未授予？）');
        const port = 39000 + Math.floor(Math.random() * 12000);
        const readyMarker = 'EGERADY' + Math.random().toString(36).slice(2) + Date.now().toString(36);
        const rt = await sdk.runtime.start({
          runtime: 'node', entry: 'assets/exec/eg-bridge.mjs', profile: 'local-machine',
          network: 'external', cwd: dataDir,
          args: ['--port', String(port), '--ready', readyMarker],
          service: { port, readyMarker },
        });
        const runtimeId = rt && rt.runtimeId;
        if (!runtimeId) throw new Error('runtime.start 未返回 runtimeId：' + JSON.stringify(rt || null));
        for (let i = 0; i < 60; i++) {
          await new Promise((r) => setTimeout(r, 150));
          let info = null; try { info = await sdk.runtime.get(runtimeId); } catch (_) {}
          const svc = info && info.service;
          if (info && (info.state === 'ready' || (svc && svc.state === 'ready'))) { try { sdk.logger.info('eg runtime ready ' + runtimeId); } catch (_) {} return runtimeId; }
          if (info && (info.state === 'failed' || info.state === 'exited')) throw new Error('eg runtime ' + info.state);
        }
        return runtimeId;
      })().catch((e) => { egRtPromise = null; throw e; });
      return egRtPromise;
    }
    const egQ = (c, k) => encodeURIComponent(c.req.query(k) || '');
    async function egProxy(c, path, method, bodyObj) {
      try {
        const runtimeId = await ensureEgRuntime();
        const init = { timeoutMs: 30000 };
        if (method === 'POST') { init.method = 'POST'; init.headers = { 'content-type': 'application/json' }; init.body = JSON.stringify(bodyObj || {}); }
        const res = await sdk.runtime.fetch(runtimeId, path, init);
        const txt = await res.text();
        let obj; try { obj = JSON.parse(txt); } catch { obj = { ok: false, error: (txt || '').slice(0, 200) }; }
        return c.json(obj);
      } catch (e) {
        return c.json({ ok: false, error: 'Evergarden 运行时不可用：' + ((e && e.message) || e) });
      }
    }
    async function egBinary(c, path, defCt) {
      try {
        const runtimeId = await ensureEgRuntime();
        const res = await sdk.runtime.fetch(runtimeId, path, { timeoutMs: 30000 });
        if (!res.ok) { const t = await res.text(); let obj; try { obj = JSON.parse(t); } catch { obj = { ok: false, error: (t || '').slice(0, 200) }; } return c.json(obj, res.status); }
        const ct = res.headers.get('content-type') || defCt;
        const ab = await res.arrayBuffer();
        return c.body(Buffer.from(ab), 200, { 'content-type': ct, 'cache-control': 'no-store' });
      } catch (e) {
        return c.json({ ok: false, error: 'Evergarden 运行时不可用：' + ((e && e.message) || e) }, 502);
      }
    }
    app.get('/eg/device', (c) => egProxy(c, '/device', 'GET'));
    app.get('/eg/stages', (c) => egProxy(c, '/stages', 'GET'));
    app.get('/eg/sources', (c) => egProxy(c, '/sources', 'GET'));
    app.get('/eg/folders', (c) => egProxy(c, '/folders?source=' + egQ(c, 'source'), 'GET'));
    app.get('/eg/items', (c) => egProxy(c, '/items?source=' + egQ(c, 'source'), 'GET'));
    app.post('/eg/apply', async (c) => { const b = await c.req.json().catch(() => ({})); return egProxy(c, '/apply', 'POST', b); });
    app.post('/eg/rotate', async (c) => { const b = await c.req.json().catch(() => ({})); return egProxy(c, '/rotate', 'POST', b); });
    app.get('/eg/image', (c) => egBinary(c, '/image?source=' + egQ(c, 'source') + '&id=' + egQ(c, 'id') + '&title=' + egQ(c, 'title') + (c.req.query('thumb') === '1' ? '&thumb=1' : ''), 'application/octet-stream'));
    app.get('/eg/video', (c) => egBinary(c, '/video?source=' + egQ(c, 'source') + '&id=' + egQ(c, 'id') + '&title=' + egQ(c, 'title'), 'video/mp4'));
    app.get('/eg/vidskin', (c) => egProxy(c, '/vidskin?source=' + egQ(c, 'source') + '&id=' + egQ(c, 'id') + '&title=' + egQ(c, 'title'), 'GET'));
    // 启动即预热托管运行时（随 App 生命周期，用户零动作）
    ensureEgRuntime().catch((e) => { try { sdk.logger.warn('eg prewarm: ' + ((e && e.message) || e)); } catch (_) {} });
  });

  /* ── 主题 Tokens（只读导出，给其他插件消费）──
     契约 v1（2026-11-13，源自群友意见书）：
     - 只读、带版本号；source: "pack-config" = 写入主题 CSS 的原始配置值，非运行时快照
     - 颜色 / 字体 / 圆角为核心字段；背景只给元数据不带位图；材质可选
     - 稳定契约：字段只增不改语义；破坏性变更升 version
     - 消费方式：GET /api/apps/skin-wardrobe/routes/tokens[?packId=xxx]
     - v1.1（2026-11-14）：新增 ?themeId= 反查（入参、响应字段均为增量）；
       运行时「当前主题」不由本接口提供——宿主已把它写在根元素 data-theme 属性上，
       同文档插件直接 documentElement.getAttribute('data-theme') 读取，再拿 id 来本接口查配置 */
  function packTokens(pack, hostIds) {
    const t = pack.theme || {};
    const variants = Array.isArray(t.variants) ? t.variants : null;
    const pick = (colors) => {
      if (!colors || typeof colors !== 'object') return null;
      const get = (k) => (typeof colors[k] === 'string' ? colors[k] : null);
      return {
        colors: { ...colors },
        fonts: { ui: get('--font-ui'), serif: get('--font-serif'), mono: get('--font-mono') },
        radius: {
          input: get('--radius-input'), card: get('--radius-card'),
          chatCard: get('--radius-chat-card'), chatSurface: get('--radius-chat-surface'),
        },
      };
    };
    const bgMeta = (bg) => (bg ? {
      hasImage: !!(bg.asset || bg.dataUri),
      motion: (bg.motion && bg.motion.mode) || 'none',
      fit: bg.fit || null,
      position: bg.position || null,
      panelAlpha: typeof bg.panelAlpha === 'number' ? bg.panelAlpha : null,
      cardAlpha: typeof bg.cardAlpha === 'number' ? bg.cardAlpha : null,
    } : null);
    const materialOf = (m) => (m ? {
      tier: m.tier || m.material || null,
      rim: typeof m.rim === 'number' ? m.rim : null,
      blur: typeof m.blur === 'number' ? m.blur : null,
      edge: typeof m.edge === 'string' ? m.edge : null,
    } : null);
    const one = (appearance, colors, background, material) => ({
      appearance,
      ...pick(colors),
      background: bgMeta(background),
      material: materialOf(material),
    });

    let appearances;
    if (variants) {
      appearances = variants
        .filter((v) => v && (v.appearance === 'light' || v.appearance === 'dark'))
        .map((v) => one(v.appearance, v.colors, v.background, v.material));
    } else {
      appearances = [one(t.appearance === 'light' ? 'light' : 'dark', t.colors, t.background, t.material)];
    }

    const pid = pack.packId;
    const ids = variants
      ? ['hana-' + pid + '-dark', 'hana-' + pid + '-light']
      : ['hana-' + pid];
    return {
      schema: pack.schema || null,
      skinId: pid,
      names: pack.names || {},
      tags: pack.tags || [],
      group: pack.group || '',
      installed: hostIds ? ids.some((id) => hostIds.has(id)) : null,
      adaptive: (t.adaptive && t.adaptive.mode) || 'manual',
      appearances,
    };
  }

  /* ── 跨 App 应用主题通道（app:skin-wardrobe/apply-theme）──
     契约 v1（2026-11-14）：
     - 调用：bus.requestService('app:skin-wardrobe/apply-theme', { themeId })
       调用方 App 需持 app/services.call capability；本 App 持 app/services.provide（manifest 已声明）
     - payload: { themeId: string }——宿主注册表里已注册的主题 id（双套带 -dark/-light 后缀，内置如 warm-paper）
     - 返回: { ok, themeId, caller, effectiveAfterRestart, output? } / { ok:false, themeId, caller, error }
     - 行为: 校验 id 已注册 → 备份 user/preferences.json → 写 appearance.theme → 立即执行（不进待办队列、不碰注册表）
     - 生效时机: 重启 Hana；callerAppId 由宿主盖章（不可伪造）并记入衣橱日志
     - 运行时当前主题读取: 宿主根元素 data-theme 属性（见 /tokens 契约注释） */
  await sdk.bus.handle('apply-theme', async (payload, ctx) => {
    const themeId = payload && typeof payload === 'object' ? String(payload.themeId || '') : '';
    if (!/^[A-Za-z0-9_.-]+$/.test(themeId)) {
      return { ok: false, error: 'themeId 非法（只允许字母数字 _ . -）' };
    }
    const r = await runApplyTheme(themeId);
    try { sdk.logger.info('apply-theme: caller=' + (ctx && ctx.callerAppId) + ' theme=' + themeId + ' ok=' + r.ok); } catch { /* 日志不可用就算了 */ }
    return r.ok
      ? { ok: true, themeId, caller: ctx && ctx.callerAppId, effectiveAfterRestart: true, output: r.output.slice(-400) }
      : { ok: false, themeId, caller: ctx && ctx.callerAppId, error: r.output.slice(-400) };
  }, { allowCrossApp: true });

  /* ── 跨 App 清单通道（app:skin-wardrobe/list-themes）──
     契约 v1（2026-11-21）：
     - 调用：bus.requestService('app:skin-wardrobe/list-themes')，payload 可省
       调用方 App 需持 app/services.call；本 App 持 app/services.provide
     - 返回: { ok, current, themes: [{ id, packId, name, appearance, accent, bg, enabled, current }] }
     - 语义: 一条一个主题 id；双套包拆成 -dark / -light 两条；
             enabled 取宿主注册表真值，读不到为 null（调用方别当成「没装」）；
             accent / bg 只是画菜单够用的两个色，全量配色仍走宿主 theme.css
     - 只读: 不写偏好、不碰注册表、不进待办
     数据源：app-data/skin-wardrobe/skins/<packId>/skin.json + 宿主注册表 + user/preferences.json */
  await sdk.bus.handle('list-themes', async () => {
    try {
      const packs = [];
      for (const dirName of readdirSync(skinsDir)) {
        const dir = join(skinsDir, dirName);
        try {
          if (!statSync(dir).isDirectory()) continue;
          const f = join(dir, 'skin.json');
          if (!existsSync(f)) continue;
          const pack = JSON.parse(readFileSync(f, 'utf8'));
          packs.push({ packId: pack.packId || dirName, pack });
        } catch (e) {
          // 一个包坏了不拖累整张清单
          sdk.logger.warn('list-themes: 跳过 ' + dirName + ' ' + e.message);
        }
      }
      const report = await runReport();
      const hostThemeIds = report && report.ok && Array.isArray(report.themes) ? new Set(report.themes) : null;
      const currentTheme = (report && report.current) || null;
      const inv = buildThemeInventory({ packs, hostThemeIds, currentTheme });
      try { sdk.logger.info('list-themes: ' + inv.themes.length + ' 条'); } catch { /* 日志不可用就算了 */ }
      return { ok: true, ...inv };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }, { allowCrossApp: true });

  /* ── 工具：给 agent 读待办 ── */
  await sdk.tools.register({
    name: 'wardrobe_pending',
    description: '读衣橱的待办队列（用户在 App 里点了启用/停用，需要 agent 改宿主注册表）。',
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      const list = readPending().filter((x) => !x.done);
      if (!list.length) return { content: [{ type: 'text', text: '衣橱没有待办。' }] };
      const lines = list.map((x) => `- [${x.id}] ${x.op}  ${x.themeId || x.packId || ''}  (${x.at})`);
      return {
        content: [{ type: 'text', text: '待办 ' + list.length + ' 条（revision ' + revisionOf(readPending()) + '）：\n' + lines.join('\n') }],
      };
    },
  });

  await sdk.tools.register({
    name: 'wardrobe_apply_theme',
    description: '应用一个已注册的宿主主题（切换外观）。themeId 如 hana-miku-dark / warm-paper；双套包带 -dark/-light 后缀。重启 Hana 后生效。',
    parameters: {
      type: 'object',
      properties: { themeId: { type: 'string', description: '已注册的主题 id' } },
      required: ['themeId'],
    },
    execute: async (args) => {
      const themeId = String((args && args.themeId) || '');
      if (!/^[A-Za-z0-9_.-]+$/.test(themeId)) return { content: [{ type: 'text', text: 'themeId 非法（只允许字母数字 _ . -）' }] };
      const r = await runApplyTheme(themeId);
      return { content: [{ type: 'text', text: (r.ok ? '已应用 ' : '应用失败：') + themeId + '\n' + r.output }] };
    },
  });

  await sdk.tools.register({
    name: 'wardrobe_mark_done',
    description: '把衣橱里某条待办标记为完成（改完注册表后调用）。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '待办 id，形如 op_xxx' },
        expectedRevision: { type: 'string', description: '可选：读待办时拿到的 revision，账本被别处改过会报冲突' },
      },
      required: ['id'],
    },
    execute: async (args) => {
      const id = args && args.id;
      const list = readPending();
      if (args && args.expectedRevision != null && String(args.expectedRevision) !== revisionOf(list)) {
        return { content: [{ type: 'text', text: '待办队列已被别处改动（当前 revision ' + revisionOf(list) + '），请先重新读再标记。' }] };
      }
      const hit = list.find((x) => x.id === id);
      if (!hit) return { content: [{ type: 'text', text: '找不到待办 ' + id }] };
      hit.done = true;
      hit.doneAt = new Date().toISOString();
      writePending(list);
      return { content: [{ type: 'text', text: '已标记完成：' + id }] };
    },
  });

  await sdk.tools.register({
    name: 'wardrobe_execute',
    description: '执行衣橱待办：读 pending 队列 → 运行内置补丁执行器写宿主注册表 → 标记完成。需要 app/process.spawn 已授权。',
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      const r = await runExecutor();
      return { content: [{ type: 'text', text: r.output }] };
    },
  });

  await sdk.tools.register({
    name: 'wardrobe_heal',
    description: '自愈开关与手动运行：读/写 skin-state.json 闸门，或立刻按账本把缺失的已启用皮肤幂等补装进宿主。enabled=false 时自愈不会写任何东西。',
    parameters: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: '可选：设自愈闸门开关（false=停用自愈，不自动装回）' },
        run: { type: 'boolean', description: '可选：传 true 立刻跑一次自愈自检+补装' },
      },
    },
    execute: async (args) => {
      let state = readSkinState();
      if (args && typeof args.enabled === 'boolean') state = writeSkinState(args.enabled);
      let last = lastHealReport;
      if (args && args.run) last = await healCheck('tool');
      return { content: [{ type: 'text', text: '自愈闸门 enabled=' + state.enabled + (last ? ' · 上次：' + last.action + '/' + (last.ok ? 'ok' : 'fail') + ' ' + last.message : '') }] };
    },
  });

  /* ── 升级自愈：Hana 换掉 renderer 目录后，主题 CSS 与注册表条目会一起消失 ──
     启动即查一次 → 4s 复查一次 → 之后每 8s 盯 desktop-target.json（内容变了才再查）。
     盯版本目录靠执行器 report 回指纹（App 进程被权限模型关在自己的 dataDir 里，
     直接读 ~/.hanako/artifacts 会被拒），指纹没变就什么都不做。
     闸门关闭时 healCheck 直接返回，不 spawn、不写任何文件。 */
  (function startHealWatch() {
    let stopped = false;
    const run = (source) => { if (!stopped) void healCheck(source).catch((e) => sdk.logger.warn('自愈异常：' + ((e && e.message) || e))); };
    run('startup');
    const t = setTimeout(() => run('recheck'), 4000);
    t.unref?.();
    let lastFingerprint = null;
    const iv = setInterval(async () => {
      if (stopped) return;
      try {
        const rep = await runReport();
        const fp = rep && rep.targetFingerprint ? rep.targetFingerprint : null;
        if (!fp) return;
        const first = lastFingerprint === null;
        if (fp === lastFingerprint) return;
        lastFingerprint = fp;
        if (!first) run('target-changed'); // 第一次只记基线，不重复装
      } catch { /* report 失败下轮再说 */ }
    }, 8000);
    iv.unref?.();
    sdk.logger.info('[skin-wardrobe] 自愈已挂上：启动即查、4s 复查、每 8s 盯版本目录');
  })();

  await sdk.logger.info('skin-wardrobe v2 后端就绪，库存 ' + listSkins().length + ' 个');
});
// step6 · 第 6 块路由已接入（提交→轮询→后处理→候选→素材库）
