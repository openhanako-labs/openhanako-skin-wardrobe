// 衣橱面板的悬停提示：自绘小浮层，替代浏览器原生 title。
// 浮层节点只建一个，常驻 document.body，position: fixed；同一时刻只显示一个。
// 文案可来自 data-tip（高频改写）或 title（读完摘掉，原生提示不再出现）。

const SHOW_DELAY = 420;
const SWEEP_DELAY = 160;
const BINDING = Symbol('wdHoverTipBinding');
const AUTO_ARIA = Symbol('wdHoverTipAutoAria');

const records = new Set();
let tipEl = null;
let owner = null;
let pendingTarget = null;
let showTimer = null;
let sweepTimer = null;
let scrollBound = false;
let observer = null;

/* ── 浮层节点与定位 ── */
function ensureTipEl(target) {
  const doc = (target && target.ownerDocument) || document;
  if (!tipEl || tipEl.ownerDocument !== doc) {
    tipEl = doc.createElement('div');
    tipEl.className = 'wd-hovertip';
    tipEl.setAttribute('role', 'tooltip');
    tipEl.setAttribute('aria-hidden', 'true');
  }
  if (!tipEl.isConnected) doc.body.appendChild(tipEl);
  return tipEl;
}

function placeTip(target, tip) {
  const win = (target.ownerDocument && target.ownerDocument.defaultView) || window;
  const r = target.getBoundingClientRect();
  const gap = 8;
  tip.style.left = '0px';
  tip.style.top = '0px';
  const w = tip.offsetWidth;
  const h = tip.offsetHeight;
  const vw = win.innerWidth || (target.ownerDocument || document).documentElement.clientWidth || 320;
  const vh = win.innerHeight || (target.ownerDocument || document).documentElement.clientHeight || 480;
  let left = r.left + r.width / 2 - w / 2;
  let top = r.bottom + gap;
  if (top + h > vh - 6) top = r.top - h - gap;
  if (top < 6) top = Math.max(6, Math.min(top, vh - h - 6));
  const maxLeft = Math.max(6, vw - w - 6);
  left = Math.min(Math.max(6, left), maxLeft);
  tip.style.left = Math.round(left) + 'px';
  tip.style.top = Math.round(top) + 'px';
}

function clearShowTimer() {
  if (showTimer != null) {
    clearTimeout(showTimer);
    showTimer = null;
  }
  pendingTarget = null;
}

function hideTip() {
  clearShowTimer();
  owner = null;
  if (tipEl) {
    tipEl.classList.remove('is-in');
    tipEl.setAttribute('aria-hidden', 'true');
  }
}

function showTipFor(target, render) {
  let content;
  try {
    content = typeof render === 'function' ? render() : render;
  } catch (_) {
    return;
  }
  const parts = Array.isArray(content)
    ? content.filter((x) => x != null && x !== '')
    : (content == null || content === '' ? [] : [content]);
  if (!parts.length) return;

  if (owner && owner !== target) hideTip();
  const doc = target.ownerDocument || document;
  const nodes = parts.map((part) => (typeof part === 'string' ? doc.createTextNode(part) : part));
  const tip = ensureTipEl(target);
  tip.replaceChildren(...nodes);
  tip.classList.remove('is-in');
  placeTip(target, tip);
  owner = target;
  pendingTarget = null;
  tip.setAttribute('aria-hidden', 'false');
  const show = () => {
    if (owner === target && tipEl === tip) tip.classList.add('is-in');
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(show);
  else show();
}

/* ── 回收与共享监听 ── */
function sweep() {
  for (const rec of [...records]) {
    if (rec.target.isConnected) {
      rec.seen = true;
      rec.misses = 0;
      continue;
    }
    if (rec.seen) { rec.cleanup(); continue; }
    if (++rec.misses > 20) rec.cleanup();
  }
}

function scheduleSweep() {
  if (sweepTimer != null) return;
  sweepTimer = setTimeout(() => {
    sweepTimer = null;
    sweep();
  }, SWEEP_DELAY);
}

function bindSharedScroll() {
  if (scrollBound) return;
  scrollBound = true;
  window.addEventListener('scroll', onWindowScroll, true);
}

function unbindSharedScroll() {
  if (!scrollBound) return;
  scrollBound = false;
  window.removeEventListener('scroll', onWindowScroll, true);
}

function onWindowScroll() {
  if (owner || pendingTarget || showTimer != null) hideTip();
  if (records.size) scheduleSweep();
}

function cleanupRecord(rec) {
  const t = rec.target;
  t.removeEventListener('mouseenter', rec.onEnter);
  t.removeEventListener('mouseleave', rec.onLeave);
  t.removeEventListener('mousedown', rec.onDown);
  records.delete(rec);
  const wasBound = t[BINDING] === rec.cleanup;
  if (wasBound) t[BINDING] = null;
  if (wasBound && (owner === t || pendingTarget === t)) hideTip();
  if (!records.size) {
    unbindSharedScroll();
    if (sweepTimer != null) {
      clearTimeout(sweepTimer);
      sweepTimer = null;
    }
  }
}

/* ── 对外：绑定一条悬停提示 ── */
export function attachHoverTip(target, render, { delay = SHOW_DELAY } = {}) {
  if (!target || typeof target.addEventListener !== 'function') return () => {};
  const prev = target[BINDING];
  if (typeof prev === 'function') prev();

  const onEnter = () => {
    clearShowTimer();
    if (owner && owner !== target) hideTip();
    pendingTarget = target;
    showTimer = setTimeout(() => {
      showTimer = null;
      const waiting = pendingTarget === target;
      pendingTarget = null;
      if (!waiting || !target.isConnected) return;
      showTipFor(target, render);
    }, delay);
  };
  const onLeave = () => {
    if (owner === target || pendingTarget === target) hideTip();
  };
  const onDown = () => {
    if (owner === target || pendingTarget === target) hideTip();
  };

  const rec = { target, seen: target.isConnected, misses: 0, cleanup: null, onEnter, onLeave, onDown };
  rec.cleanup = () => cleanupRecord(rec);
  target[BINDING] = rec.cleanup;
  target.addEventListener('mouseenter', onEnter);
  target.addEventListener('mouseleave', onLeave);
  target.addEventListener('mousedown', onDown);
  records.add(rec);
  bindSharedScroll();
  scheduleSweep();
  return rec.cleanup;
}

/** 收起当前提示（传 root 时只收起悬停在该子树里的那一个）。 */
export function closeHoverTip(root = null) {
  const live = owner || pendingTarget;
  if (!live) return;
  if (root && typeof root.contains === 'function' && !root.contains(live)) return;
  hideTip();
}

/* ── title / data-tip 升级 ── */
function splitLines(text) {
  return String(text || '').split(/\n+/).map((s) => s.trim()).filter(Boolean);
}

function lineNodes(target, text) {
  const doc = target.ownerDocument || document;
  return splitLines(text).map((line) => {
    const d = doc.createElement('div');
    d.className = 'wd-hovertip-line';
    d.textContent = line;
    return d;
  });
}

function readTipText(el) {
  if (el.hasAttribute('data-tip')) return el.getAttribute('data-tip') || '';
  if (el.hasAttribute('title')) return el.getAttribute('title') || '';
  return '';
}

function refreshVisible(el) {
  if (owner !== el || !tipEl) return;
  const nodes = lineNodes(el, readTipText(el));
  if (!nodes.length) { hideTip(); return; }
  tipEl.replaceChildren(...nodes);
  placeTip(el, tipEl);
}

function syncTipElement(el) {
  if (!el || el.nodeType !== 1) return;
  const hasData = el.hasAttribute('data-tip');
  const hasTitle = el.hasAttribute('title');
  if (!hasData && !hasTitle) return;
  let text = hasData ? (el.getAttribute('data-tip') || '') : (el.getAttribute('title') || '');
  // 原生 title 只当数据源，读完立刻摘掉，浏览器就不会再弹旧式提示
  if (hasTitle) el.removeAttribute('title');
  text = text.trim();
  if (!text) {
    if (typeof el[BINDING] === 'function') el[BINDING]();
    return;
  }

  const ariaText = text.replace(/\n+/g, '，');
  if (!el.hasAttribute('aria-label') && !el.hasAttribute('aria-labelledby')) {
    el.setAttribute('aria-label', ariaText);
    el[AUTO_ARIA] = ariaText;
  } else if (el[AUTO_ARIA] != null && el.getAttribute('aria-label') === el[AUTO_ARIA] && el[AUTO_ARIA] !== ariaText) {
    el.setAttribute('aria-label', ariaText);
    el[AUTO_ARIA] = ariaText;
  }

  if (hasData) {
    // data-tip 会被高频改写：文案每次现读，不重建绑定
    if (typeof el[BINDING] === 'function') {
      if (owner === el) refreshVisible(el);
      return;
    }
    attachHoverTip(el, () => lineNodes(el, readTipText(el)));
    return;
  }
  attachHoverTip(el, () => lineNodes(el, text));
}

/** 把 root 子树里带 title / data-tip 的元素升级成自绘提示；幂等。 */
export function upgradeTitles(root = document) {
  if (!root) return;
  if (root.nodeType === 1) {
    if (typeof root.matches === 'function' && root.matches('[title], [data-tip]')) syncTipElement(root);
  }
  const host = root.nodeType === 1 ? root : (root.documentElement || root);
  if (host && typeof host.querySelectorAll === 'function') {
    host.querySelectorAll('[title], [data-tip]').forEach(syncTipElement);
  }
}

/** 启动时升级一次，并用一个 MutationObserver 接住后续动态写入的 title / data-tip。 */
export function installTitleTips(root = document) {
  const doc = root && root.nodeType === 9 ? root : document;
  upgradeTitles(root || doc);
  const body = doc.body;
  if (!body) return null;
  if (observer) return observer;

  observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === 'attributes') {
        const t = m.target;
        if (!t || t.nodeType !== 1) continue;
        if (tipEl && (t === tipEl || (typeof tipEl.contains === 'function' && tipEl.contains(t)))) continue;
        if (m.attributeName === 'title') {
          // 只处理新写入的 title；升级函数自己摘掉 title 的变更在这里被忽略，不会死循环
          if (t.hasAttribute('title')) syncTipElement(t);
        } else if (m.attributeName === 'data-tip') {
          if (t.hasAttribute('data-tip')) syncTipElement(t);
          else if (t.hasAttribute('title')) syncTipElement(t);
          else if (typeof t[BINDING] === 'function') t[BINDING]();
        }
      } else if (m.type === 'childList') {
        if (tipEl && (m.target === tipEl || (typeof tipEl.contains === 'function' && tipEl.contains(m.target)))) continue;
        for (const n of m.addedNodes) {
          if (n && n.nodeType === 1) upgradeTitles(n);
        }
        if (m.removedNodes.length) scheduleSweep();
      }
    }
  });
  observer.observe(body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['title', 'data-tip'],
  });
  return observer;
}
