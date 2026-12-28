/**
 * matte.mjs —— Step2 素材后处理：prompt 模板 + 色键抠底 + 质检（先不接 UI，可单测）
 *
 * 依赖：sharp。App 自己不装依赖，所以按「先正常 import，失败再回退到宿主 node_modules」的顺序取。
 * 纯函数边界：qaFromRgba() 只看像素数组，不碰磁盘，方便单测。
 *
 * 质检三条（方案 v2 §2.3）：
 *   ① 四角与边缘采样命中底色 ≥ 95%
 *   ② 主体 alpha 面积占比 5%–60%
 *   ③ 边缘残底：主体边界那圈像素与底色的距离过小 → 判残底
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

export const BG_COLORS = { white: '#FFFFFF', green: '#00FF00' };

export const DEFAULT_QA = {
  cornerEdgeHitPct: 95,      // ① 下限
  subjectAreaPct: [5, 60],   // ② 区间
  edgeResidualFringeMax: 0.25, // ③ 边界圈里「仍是底色」的占比上限
  keyThreshold: 18,          // 逐像素与底色的最大通道距离，> 此值算不透明
};

/* ── sharp 解析 ───────────────────────────────────────────── */
let sharpRef = null;
function hostVersionDirs() {
  const out = [];
  try {
    const t = JSON.parse(readFileSync(join(HERE, '..', '..', '..', '..', 'artifacts', 'desktop-target.json'), 'utf8'));
    const cur = t && t.current;
    if (cur && cur.server && cur.server.versionDir) out.push(cur.server.versionDir);
    if (cur && cur.renderer && cur.renderer.versionDir) out.push(cur.renderer.versionDir);
  } catch { /* 拿不到就走下面的候选 */ }
  return out;
}
export async function loadSharp() {
  if (sharpRef) return sharpRef;
  try {
    const m = await import('sharp');
    sharpRef = m.default || m;
    return sharpRef;
  } catch { /* App 目录没有依赖，回退宿主 */ }
  for (const dir of hostVersionDirs()) {
    const pkgDir = join(dir, 'node_modules', 'sharp');
    let entry = join(pkgDir, 'dist', 'index.cjs');
    try {
      const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
      if (typeof pkg.main === 'string' && pkg.main) entry = join(pkgDir, pkg.main);
    } catch { /* 没 package.json 就用默认入口 */ }
    for (const p of [entry, join(pkgDir, 'dist', 'index.cjs'), join(pkgDir, 'lib', 'index.js')]) {
      try {
        const m = await import(pathToFileURL(p).href);
        sharpRef = m.default || m;
        return sharpRef;
      } catch { /* 继续找下一个 */ }
    }
  }
  throw new Error('sharp 不可用：App 目录与宿主 node_modules 都没找到');
}

/* ── prompt 模板（方案 v2 §2.5）───────────────────────────── */
export const PROMPT_STYLES = {
  flat: '扁平插画，纯色块面，无渐变',
  outline: '单色描边贴纸，线宽统一，内部留白',
  silhouette: '纯剪影，单色实心，边缘干净',
  doodle: '手绘 doodle 线条，轻微不匀',
};

export function buildPrompt({ subject = '', style = 'flat', bg = 'white', extra = '' } = {}) {
  const word = String(subject || '').trim();
  const bgHex = BG_COLORS[bg] || bg || BG_COLORS.white;
  const styleText = PROMPT_STYLES[style] || PROMPT_STYLES.flat;
  const tail = String(extra || '').trim();
  return [
    `装饰素材，单个主体：${word || '（未填）'}。`,
    `${styleText}；`,
    `孤立主体放在纯色背景上（底色 ${bgHex}），无投影、无渐变、无地面、无文字；`,
    `居中、边缘干净、对比清晰、贴纸感；构图为方形。`,
  ].join('\n') + (tail ? `\n补充：${tail}` : '');
}

/* ── 颜色工具 ─────────────────────────────────────────────── */
export function parseHex(hex) {
  const s = String(hex || '').replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(s)) throw new Error('底色只认 6 位 hex：' + hex);
  return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)];
}
/** 与底色的「最大通道距离」：白/绿这类纯色底比欧氏距离更好分 */
export function bgDistance(r, g, b, bg) {
  return Math.max(Math.abs(r - bg[0]), Math.abs(g - bg[1]), Math.abs(b - bg[2]));
}

/* ── 纯函数质检：只看 RGBA 数组 ────────────────────────────── */
export function qaFromRgba(rgba, width, height, { bg = '#FFFFFF', qa = DEFAULT_QA, alphaCut = 128, checks = ['bg', 'area', 'residual'] } = {}) {
  const want = new Set(checks);
  const bgRgb = parseHex(bg);
  const thr = qa.keyThreshold;
  const band = 2; // 采样边带宽度（px）
  let edgeSamples = 0, edgeHits = 0;
  const isBg = (i) => bgDistance(rgba[i], rgba[i + 1], rgba[i + 2], bgRgb) <= thr;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const onBand = x < band || y < band || x >= width - band || y >= height - band;
      if (!onBand) continue;
      edgeSamples++;
      const i = (y * width + x) * 4;
      if (isBg(i)) edgeHits++;
    }
  }
  const cornerEdgeHitPct = edgeSamples ? (edgeHits / edgeSamples) * 100 : 0;

  let subject = 0;
  const alpha = new Uint8Array(width * height);
  for (let p = 0, i = 3; p < width * height; p++, i += 4) {
    const a = rgba[i];
    alpha[p] = a;
    if (a >= alphaCut) subject++;
  }
  const subjectAreaPct = (subject / (width * height)) * 100;

  // ③ 边界圈：不透明像素里、有相邻透明像素的那些
  let ring = 0, ringStillBg = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      if (alpha[p] < alphaCut) continue;
      const near =
        (x > 0 && alpha[p - 1] < alphaCut) ||
        (x < width - 1 && alpha[p + 1] < alphaCut) ||
        (y > 0 && alpha[p - width] < alphaCut) ||
        (y < height - 1 && alpha[p + width] < alphaCut);
      if (!near) continue;
      ring++;
      const i = p * 4;
      if (bgDistance(rgba[i], rgba[i + 1], rgba[i + 2], bgRgb) <= thr * 1.5) ringStillBg++;
    }
  }
  const edgeResidualFringe = ring ? ringStillBg / ring : 0;

  const reasons = [];
  if (want.has('bg') && cornerEdgeHitPct < qa.cornerEdgeHitPct) {
    reasons.push(`四角与边缘命中底色 ${cornerEdgeHitPct.toFixed(1)}% < ${qa.cornerEdgeHitPct}%（背景不纯或主体贴边）`);
  }
  const [minA, maxA] = qa.subjectAreaPct;
  if (want.has('area')) {
    if (subjectAreaPct < minA) reasons.push(`主体占比 ${subjectAreaPct.toFixed(1)}% < ${minA}%（抠没了或主体太小）`);
    if (subjectAreaPct > maxA) reasons.push(`主体占比 ${subjectAreaPct.toFixed(1)}% > ${maxA}%（没抠开，背景被当成主体）`);
  }
  if (want.has('residual') && edgeResidualFringe > qa.edgeResidualFringeMax) {
    reasons.push(`边缘残底 ${(edgeResidualFringe * 100).toFixed(1)}% > ${(qa.edgeResidualFringeMax * 100).toFixed(0)}%（边界圈仍是底色）`);
  }

  return {
    pass: reasons.length === 0,
    reasons,
    metrics: {
      cornerEdgeHitPct: +cornerEdgeHitPct.toFixed(2),
      subjectAreaPct: +subjectAreaPct.toFixed(2),
      edgeResidualFringe: +edgeResidualFringe.toFixed(4),
      edgeRingPixels: ring,
      subjectPixels: subject,
      size: [width, height],
    },
  };
}

/* ── 色键：把纯色底抠成 alpha ─────────────────────────────── */
export function keyRgba(rgba, width, height, { bg = '#FFFFFF', qa = DEFAULT_QA, feather = 1 } = {}) {
  const bgRgb = parseHex(bg);
  const thr = qa.keyThreshold;
  const out = new Uint8Array(width * height);
  for (let p = 0, i = 0; p < width * height; p++, i += 4) {
    out[p] = bgDistance(rgba[i], rgba[i + 1], rgba[i + 2], bgRgb) > thr ? 255 : 0;
  }
  // 边缘 1px 收缩：与透明相邻的不透明像素先降一档，压掉底边描边残留
  let alpha = out;
  if (feather > 0) {
    alpha = new Uint8Array(out);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = y * width + x;
        if (out[p] === 0) continue;
        const touch =
          (x > 0 && out[p - 1] === 0) || (x < width - 1 && out[p + 1] === 0) ||
          (y > 0 && out[p - width] === 0) || (y < height - 1 && out[p + width] === 0);
        if (touch) alpha[p] = 128;
      }
    }
  }
  const rgbaOut = Buffer.alloc(width * height * 4);
  for (let p = 0, i = 0; p < width * height; p++, i += 4) {
    rgbaOut[i] = rgba[i]; rgbaOut[i + 1] = rgba[i + 1]; rgbaOut[i + 2] = rgba[i + 2]; rgbaOut[i + 3] = alpha[p];
  }
  return { rgba: rgbaOut, alpha };
}

/* ── 底色实测：生成器未必给纯色（要 #00FF00 可能给 #00B701），
      按固定色去抠会一个像素都去不掉。四角一致时就按实测色算。 ── */
export function detectBgHex(rgba, width, height, size = 8) {
  const pts = [];
  const grab = (x0, y0) => {
    for (let y = y0; y < Math.min(y0 + size, height); y++) {
      for (let x = x0; x < Math.min(x0 + size, width); x++) {
        const i = (y * width + x) * 4;
        pts.push([rgba[i], rgba[i + 1], rgba[i + 2]]);
      }
    }
  };
  grab(0, 0); grab(width - size, 0); grab(0, height - size); grab(width - size, height - size);
  if (!pts.length) return null;
  const med = (k) => { const v = pts.map((p) => p[k]).sort((a, b) => a - b); return v[Math.floor(v.length / 2)]; };
  const c = [med(0), med(1), med(2)];
  let dev = 0;
  let within = 0;
  for (const p of pts) {
    const d = Math.abs(p[0] - c[0]) + Math.abs(p[1] - c[1]) + Math.abs(p[2] - c[2]);
    if (d > dev) dev = d;
    if (d <= 40) within++;
  }
  // cover：四角像素里跟中位色足够接近的比例。拿它当「背景够不够纯」的判据，比看最大偏差稳。
  return { hex: '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase(), dev, cover: within / pts.length };
}

/* ── 主入口：一张图 → 抠底 + 质检 ─────────────────────────── */
export async function matteAndQa(input, { bg = 'white', qa = DEFAULT_QA, feather = 1 } = {}) {
  const sharp = await loadSharp();
  const declared = BG_COLORS[bg] || bg || BG_COLORS.white;
  const { data, info } = await sharp(input).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const width = info.width, height = info.height;
  // 四角实测：九成以上的四角像素贴近中位色 → 认定这是底色（生成器给的色常常不是纯色）
  const det = detectBgHex(data, width, height);
  const useDetected = !!(det && det.cover >= 0.9);
  const hex = useDetected ? det.hex : declared;
  // 底色本身带噪声时，固定阈值 18 会留一圈“还像底色”的噪点 → 抠不掉，残底反而超标。
  // 阈值跟着实测噪声走（封顶 44，免得吃掉主体软边）。
  const effQa = useDetected ? { ...qa, keyThreshold: Math.max(qa.keyThreshold, Math.min(44, det.dev + 12)) } : qa;
  const qaPre = qaFromRgba(data, width, height, { bg: hex, qa: effQa, checks: ['bg'] });   // 抠底前只看底色干不干净
  const keyed = keyRgba(data, width, height, { bg: hex, qa: effQa, feather });
  const qaPost = qaFromRgba(keyed.rgba, width, height, { bg: hex, qa: effQa });
  const buffer = await sharp(Buffer.from(keyed.rgba), { raw: { width, height, channels: 4 } })
    .png({ compressionLevel: 9 })
    .toBuffer();
  const reasons = [...new Set([...qaPre.reasons, ...qaPost.reasons])];
  return {
    ok: true,
    pass: qaPre.pass && qaPost.pass,
    bg: hex,
    bgDeclared: declared,
    bgDetected: det ? det.hex : null,
    bgDev: det ? det.dev : null,
    bgCover: det ? det.cover : null,
    keyThreshold: effQa.keyThreshold,
    buffer,
    width, height,
    qaPre, qaPost,
    metrics: qaPost.metrics,
    reasons,
  };
}

/* ── 生成产物后处理：抠底 → 裁包围盒 → 缩到最长边 → webp ──────── */
export async function postProcess(input, { bg = 'white', qa = DEFAULT_QA, maxEdge = 384, outFile = null, pad = 2, alphaCut = 128 } = {}) {
  const sharp = await loadSharp();
  const m = await matteAndQa(input, { bg, qa });
  const { data } = await sharp(m.buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const w = m.width, h = m.height;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (data[(row + x) * 4 + 3] > alphaCut) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) {
    return { ok: false, pass: false, reasons: [...m.reasons, '抠底后没有主体像素'], qa: m.qaPost, metrics: m.metrics, width: w, height: h, file: null };
  }
  const bx = Math.max(0, x0 - pad), by = Math.max(0, y0 - pad);
  const bw = Math.min(w - bx, x1 - x0 + 1 + pad * 2);
  const bh = Math.min(h - by, y1 - y0 + 1 + pad * 2);
  let img = sharp(m.buffer).ensureAlpha().extract({ left: bx, top: by, width: bw, height: bh });
  if (Math.max(bw, bh) > maxEdge) {
    img = img.resize({ width: bw >= bh ? maxEdge : null, height: bh > bw ? maxEdge : null, fit: 'inside', kernel: 'lanczos3' });
  }
  const { data: out, info } = await img.webp({ quality: 92, alphaQuality: 100 }).toBuffer({ resolveWithObject: true });
  if (outFile) {
    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, out);
  }
  return {
    ok: true,
    pass: m.pass,
    reasons: m.reasons,
    qa: m.qaPost,
    metrics: m.metrics,
    bbox: { x: bx, y: by, w: bw, h: bh },
    source: { width: w, height: h },
    width: info.width,
    height: info.height,
    size: out.length,
    file: outFile,
  };
}

export default { buildPrompt, matteAndQa, postProcess, qaFromRgba, keyRgba, loadSharp, parseHex, bgDistance, BG_COLORS, DEFAULT_QA, PROMPT_STYLES };
