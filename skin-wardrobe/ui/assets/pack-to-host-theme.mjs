/**
 * pack-to-host-theme.mjs — 把衣橱皮肤包映射成宿主「用户自定义主题」定义。
 *
 * 纯函数、零 DOM：宿主自定义主题只吃闭合词表，没有背景图 / 材质 / 取景框；
 * 映射失败时返回中文原因，由面板退回旧通道（生成主题文件 + 注册表）。
 */
import { BASE_COLORS } from './skinpack.mjs';

const MAX_NAME = 80;
const RADIUS_MIN = 0;
const RADIUS_MAX = 32;
const FONT_MAX_ITEMS = 8;
const FONT_ITEM_MAX = 80;
const OPAQUE_COLORS = new Set([
  '--bg', '--bg-card', '--accent', '--link', '--green', '--coral', '--danger',
]);

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function fallbackSpec(name) {
  if (name.startsWith('--radius-')) {
    return { name, type: 'length', min: RADIUS_MIN, max: RADIUS_MAX };
  }
  if (name.startsWith('--font-')) {
    return {
      name, type: 'font-family', minItems: 1,
      maxItems: FONT_MAX_ITEMS, itemMaxLength: FONT_ITEM_MAX,
    };
  }
  return { name, type: 'color', opaque: OPAQUE_COLORS.has(name) };
}

function resolveSpecs(schemaArg) {
  if (schemaArg && !Array.isArray(schemaArg) && Array.isArray(schemaArg.variables) && schemaArg.variables.length) {
    return schemaArg.variables
      .filter((v) => v && typeof v.name === 'string')
      .map((v) => ({
        name: v.name,
        type: v.type,
        opaque: v.opaque === true,
        min: typeof v.min === 'number' ? v.min : RADIUS_MIN,
        max: typeof v.max === 'number' ? v.max : RADIUS_MAX,
        minItems: typeof v.minItems === 'number' ? v.minItems : 1,
        maxItems: typeof v.maxItems === 'number' ? v.maxItems : FONT_MAX_ITEMS,
        itemMaxLength: typeof v.itemMaxLength === 'number' ? v.itemMaxLength : FONT_ITEM_MAX,
      }));
  }
  if (Array.isArray(schemaArg) && schemaArg.length) {
    if (typeof schemaArg[0] === 'object') {
      return schemaArg.filter((v) => v && typeof v.name === 'string').map((v) => ({
        name: v.name,
        type: v.type,
        opaque: v.opaque === true,
        min: typeof v.min === 'number' ? v.min : RADIUS_MIN,
        max: typeof v.max === 'number' ? v.max : RADIUS_MAX,
        minItems: typeof v.minItems === 'number' ? v.minItems : 1,
        maxItems: typeof v.maxItems === 'number' ? v.maxItems : FONT_MAX_ITEMS,
        itemMaxLength: typeof v.itemMaxLength === 'number' ? v.itemMaxLength : FONT_ITEM_MAX,
      }));
    }
    return schemaArg.filter((n) => typeof n === 'string').map((name) => fallbackSpec(name));
  }
  return Object.keys(BASE_COLORS).map((name) => fallbackSpec(name));
}

/**
 * 颜色值归一化：hex（3/4/6/8 位）或 rgb()/rgba() → #RRGGBB / #RRGGBBAA（大写）。
 * opaque=true 时 alpha 必须为 FF（6 位 hex 或 alpha=1），否则返回 null（不偷偷截断）。
 */
export function normalizeColor(value, opaque = false) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s) return null;
  let r, g, b, a = 255;

  if (s.startsWith('#')) {
    const body = s.slice(1);
    if (!/^[0-9a-f]+$/i.test(body)) return null;
    if (body.length === 3) {
      r = parseInt(body[0] + body[0], 16);
      g = parseInt(body[1] + body[1], 16);
      b = parseInt(body[2] + body[2], 16);
    } else if (body.length === 4) {
      r = parseInt(body[0] + body[0], 16);
      g = parseInt(body[1] + body[1], 16);
      b = parseInt(body[2] + body[2], 16);
      a = parseInt(body[3] + body[3], 16);
    } else if (body.length === 6) {
      r = parseInt(body.slice(0, 2), 16);
      g = parseInt(body.slice(2, 4), 16);
      b = parseInt(body.slice(4, 6), 16);
    } else if (body.length === 8) {
      r = parseInt(body.slice(0, 2), 16);
      g = parseInt(body.slice(2, 4), 16);
      b = parseInt(body.slice(4, 6), 16);
      a = parseInt(body.slice(6, 8), 16);
    } else {
      return null;
    }
  } else if (/^rgba?\(/i.test(s)) {
    const m = /^rgba?\(([^)]+)\)$/i.exec(s);
    if (!m) return null;
    const inner = m[1].trim();
    let parts;
    if (inner.includes(',')) {
      parts = inner.split(',').map((x) => x.trim());
    } else {
      const [rgbPart, alphaPart] = inner.split('/').map((x) => x.trim());
      parts = rgbPart.split(/\s+/).filter(Boolean);
      if (alphaPart !== undefined) parts.push(alphaPart);
    }
    if (parts.length !== 3 && parts.length !== 4) return null;
    const rgb = parts.slice(0, 3).map(parseRgbComponent);
    if (rgb.some((n) => n === null)) return null;
    [r, g, b] = rgb;
    if (parts.length === 4) {
      const alpha = parseAlpha(parts[3]);
      if (alpha === null) return null;
      a = Math.round(clamp(alpha, 0, 1) * 255);
    }
  } else {
    return null;
  }

  if (opaque && a !== 255) return null;
  const hx = (n) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, '0');
  const base = ('#' + hx(r) + hx(g) + hx(b)).toUpperCase();
  return a === 255 ? base : (base + hx(a).toUpperCase());
}

function parseRgbComponent(part) {
  if (!part) return null;
  if (part.endsWith('%')) {
    const n = Number(part.slice(0, -1));
    if (!Number.isFinite(n)) return null;
    return clamp((n * 255) / 100, 0, 255);
  }
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(part)) return null;
  const n = Number(part);
  return Number.isFinite(n) ? clamp(n, 0, 255) : null;
}

function parseAlpha(part) {
  if (!part) return null;
  if (part.endsWith('%')) {
    const n = Number(part.slice(0, -1));
    return Number.isFinite(n) ? n / 100 : null;
  }
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(part)) return null;
  const n = Number(part);
  return Number.isFinite(n) ? n : null;
}

/** "18px" / 18 → 整数，夹到 [min, max]；非法返回 null。 */
export function normalizeRadius(value, min = RADIUS_MIN, max = RADIUS_MAX) {
  let n;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string') {
    const m = /^\s*(-?\d+(?:\.\d+)?)\s*(?:px)?\s*$/i.exec(value);
    if (!m) return null;
    n = Number(m[1]);
  } else {
    return null;
  }
  if (!Number.isFinite(n)) return null;
  return clamp(Math.round(n), min, max);
}

/** 字体串/数组 → 数组（逗号拆、trim、去空、最多 8 项、每项截到 80 字）；空则 null。 */
export function normalizeFontStack(value, spec = {}) {
  const maxItems = typeof spec.maxItems === 'number' ? spec.maxItems : FONT_MAX_ITEMS;
  const maxLen = typeof spec.itemMaxLength === 'number' ? spec.itemMaxLength : FONT_ITEM_MAX;
  let parts;
  if (typeof value === 'string') parts = value.split(',');
  else if (Array.isArray(value)) parts = value;
  else return null;

  const out = [];
  for (const raw of parts) {
    if (typeof raw !== 'string') continue;
    let item = raw.trim();
    if (!item) continue;
    if (item.length > maxLen) item = item.slice(0, maxLen);
    out.push(item);
    if (out.length >= maxItems) break;
  }
  return out.length ? out : null;
}

function clampName(name) {
  const t = String(name == null ? '' : name).trim();
  return t.length > MAX_NAME ? t.slice(0, MAX_NAME).trim() : t;
}

function hasBackground(variant) {
  const bg = variant && variant.background;
  if (!bg || typeof bg !== 'object') return false;
  if (typeof bg.asset === 'string' && bg.asset.length > 0) return true;
  if (typeof bg.dataUri === 'string' && bg.dataUri.length > 0) return true;
  return false;
}

/**
 * 把皮肤包映射成宿主自定义主题定义列表。
 * schemaArg 可传宿主 getSchema() 结果（权威字段），或变量名数组，缺省用 BASE_COLORS 键。
 * 返回 { ok:true, themes:[{ key, name, appearance, variables }] } 或 { ok:false, reason }。
 */
export function packToCustomThemes(pack, schemaArg) {
  if (!pack || typeof pack !== 'object') return { ok: false, reason: '皮肤包不是有效对象' };
  const theme = pack.theme;
  if (!theme || typeof theme !== 'object') return { ok: false, reason: '包缺少 theme 配置' };

  const display = clampName((pack.names && (pack.names.zh || pack.names.en)) || pack.packId || '');
  if (!display) return { ok: false, reason: '缺少皮肤显示名' };

  const specs = resolveSpecs(schemaArg);
  if (!specs.length) return { ok: false, reason: '宿主主题变量表为空' };
  const allowed = new Set(specs.map((s) => s.name));

  let entries;
  if (Array.isArray(theme.variants) && theme.variants.length) {
    const dark = theme.variants.find((v) => v && v.appearance === 'dark');
    const light = theme.variants.find((v) => v && v.appearance === 'light');
    if (!dark || !light) return { ok: false, reason: '双套皮肤缺少暗色或亮色 variant' };
    entries = [
      { key: 'dark', appearance: 'dark', name: clampName(display + ' · 暗色'), variant: dark },
      { key: 'light', appearance: 'light', name: clampName(display + ' · 亮色'), variant: light },
    ];
  } else if (theme.colors && typeof theme.colors === 'object') {
    entries = [{
      key: 'single',
      appearance: theme.appearance === 'light' ? 'light' : 'dark',
      name: display,
      variant: theme,
    }];
  } else {
    return { ok: false, reason: '包缺少 theme.colors 或 theme.variants' };
  }

  const themes = [];
  for (const entry of entries) {
    const v = entry.variant;
    if (!v || typeof v !== 'object') return { ok: false, reason: `${entry.name} 的 variant 不是对象` };
    if (hasBackground(v)) {
      return { ok: false, reason: `${entry.name} 含背景图，宿主用户主题只支持纯配色` };
    }
    const colors = v.colors;
    if (!colors || typeof colors !== 'object' || Array.isArray(colors)) {
      return { ok: false, reason: `${entry.name} 缺少配色变量表` };
    }
    for (const key of Object.keys(colors)) {
      if (!allowed.has(key)) {
        return { ok: false, reason: `${entry.name} 含词表外变量 ${key}` };
      }
    }
    const variables = {};
    for (const spec of specs) {
      if (!Object.prototype.hasOwnProperty.call(colors, spec.name)) {
        return { ok: false, reason: `${entry.name} 缺少必需变量 ${spec.name}` };
      }
      const raw = colors[spec.name];
      if (spec.type === 'color') {
        const val = normalizeColor(raw, spec.opaque === true);
        if (val === null) {
          return {
            ok: false,
            reason: `${entry.name} 的 ${spec.name} 颜色值无法归一化（${spec.opaque ? '必须是不透明 6 位 hex' : '需 hex 或 rgb()'}）`,
          };
        }
        variables[spec.name] = val;
      } else if (spec.type === 'length') {
        const val = normalizeRadius(raw, spec.min, spec.max);
        if (val === null) return { ok: false, reason: `${entry.name} 的 ${spec.name} 圆角值无效` };
        variables[spec.name] = val;
      } else if (spec.type === 'font-family') {
        const val = normalizeFontStack(raw, spec);
        if (val === null) return { ok: false, reason: `${entry.name} 的 ${spec.name} 字体值无效` };
        variables[spec.name] = val;
      } else {
        return { ok: false, reason: `不支持的变量类型 ${String(spec.type)}（${spec.name}）` };
      }
    }
    themes.push({ key: entry.key, name: entry.name, appearance: entry.appearance, variables });
  }
  return { ok: true, themes };
}
