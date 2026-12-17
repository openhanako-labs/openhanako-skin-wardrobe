// 衣橱面板自绘控件：下拉 / 滑杆 / 取色器 / 开关（纯 CSS）。
// 原生元素原地保留、仅视觉隐藏，仍是唯一状态源；改值后照常派发原生 input / change。
// 模块顶层不碰 document / window，颜色换算纯函数可在 Node 里直接测。

/* ── 颜色换算（纯函数） ── */
export function normalizeHex(input) {
  if (typeof input !== 'string') return null;
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/.exec(input.trim().toLowerCase());
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  return '#' + h;
}

export function hexToRgb(hex) {
  const n = normalizeHex(hex);
  if (!n) return null;
  const v = parseInt(n.slice(1), 16);
  return { r: (v >> 16) & 255, g: (v >> 8) & 255, b: v & 255 };
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function rgbToHex(r, g, b) {
  const part = (n) => clamp(Math.round(Number(n) || 0), 0, 255).toString(16).padStart(2, '0');
  return '#' + part(r) + part(g) + part(b);
}

export function rgbToHsv(r, g, b) {
  const rn = clamp(Number(r) || 0, 0, 255) / 255;
  const gn = clamp(Number(g) || 0, 0, 255) / 255;
  const bn = clamp(Number(b) || 0, 0, 255) / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === rn) h = 60 * (((gn - bn) / d) % 6);
    else if (max === gn) h = 60 * ((bn - rn) / d + 2);
    else h = 60 * ((rn - gn) / d + 4);
    if (h < 0) h += 360;
  }
  return { h, s: max === 0 ? 0 : d / max, v: max };
}

export function hsvToRgb(h, s, v) {
  const hn = ((((Number(h) || 0) % 360) + 360) % 360) / 60;
  const ss = clamp(Number(s) || 0, 0, 1);
  const vv = clamp(Number(v) || 0, 0, 1);
  const i = Math.floor(hn) % 6;
  const f = hn - Math.floor(hn);
  const p = vv * (1 - ss);
  const q = vv * (1 - ss * f);
  const t = vv * (1 - ss * (1 - f));
  const c = [[vv, t, p], [q, vv, p], [p, vv, t], [p, q, vv], [t, p, vv], [vv, p, q]][i];
  return { r: Math.round(c[0] * 255), g: Math.round(c[1] * 255), b: Math.round(c[2] * 255) };
}

function hsvToHex(h, s, v) {
  const c = hsvToRgb(h, s, v);
  return rgbToHex(c.r, c.g, c.b);
}

/* ── 公共状态 ── */
const DROPDOWN_FADE = 130;
const PICKER_FADE = 120;
const PICKER_PRESETS = [
  '#141313', '#1e1d1e', '#3b6fd4', '#cd5b85', '#f0eff0', '#ffffff',
  '#f6f7fb', '#8c6335', '#e06b6b', '#f2c14e', '#3fae6a', '#6c5ce7',
];

let activeSelectCloser = null;
let activePickerCloser = null;

/** 关闭所有挂在 body 上的浮层（下拉与取色器）；重建宿主容器前调用。 */
export function closeAllPickers() {
  if (activeSelectCloser) activeSelectCloser();
  if (activePickerCloser) activePickerCloser();
}

/** 拦截实例的 value 赋值，程序化改值也能同步触发器显示（不改原生行为）。 */
function watchValue(el, sync) {
  if (el._wdValueWatched) return;
  const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
  if (!desc || !desc.get || !desc.set) return;
  Object.defineProperty(el, 'value', {
    configurable: true,
    enumerable: desc.enumerable,
    get() { return desc.get.call(el); },
    set(v) { desc.set.call(el, v); sync(); },
  });
  el._wdValueWatched = true;
}

/* ══════════════════════════════════════════
   自绘下拉（原生 <select> 保留为状态源）
   ══════════════════════════════════════════ */
function mountSelect(select) {
  const doc = select.ownerDocument || document;
  const win = doc.defaultView || window;
  const EventCtor = win.Event || Event;
  select.setAttribute('data-wd-native-select', '');
  select.classList.add('wd-select-native');
  select.tabIndex = -1;
  select.setAttribute('aria-hidden', 'true');

  const trigger = doc.createElement('button');
  trigger.type = 'button';
  trigger.className = 'wd-select';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  const labelEl = doc.createElement('span');
  labelEl.className = 'wd-select-label';
  trigger.appendChild(labelEl);
  if (select.parentNode) select.parentNode.insertBefore(trigger, select.nextSibling);

  let panel = null;
  let open = false;
  let hideTimer = null;
  let itemEls = [];
  let activeIndex = -1;

  function syncLabel() {
    let text = '';
    for (const o of select.options) {
      if (o.value === select.value) { text = o.textContent; break; }
    }
    labelEl.textContent = text;
    if (text) trigger.setAttribute('data-tip', text);
    else trigger.removeAttribute('data-tip');
  }

  function ensurePanel() {
    if (panel) return panel;
    panel = doc.createElement('div');
    panel.className = 'wd-select-panel';
    panel.setAttribute('role', 'listbox');
    // 点面板不抢走触发器的焦点，键盘操作一直留在触发器上
    panel.addEventListener('mousedown', (e) => e.preventDefault());
    return panel;
  }

  function buildOptions() {
    const p = ensurePanel();
    const frag = doc.createDocumentFragment();
    itemEls = [];
    const addOption = (o) => {
      const index = itemEls.length;
      const opt = doc.createElement('div');
      opt.className = 'wd-select-option';
      opt.setAttribute('role', 'option');
      opt.setAttribute('aria-selected', String(o.value === select.value));
      opt.dataset.value = o.value;
      opt.textContent = o.textContent;
      opt.addEventListener('click', (e) => { e.stopPropagation(); choose(o.value); });
      opt.addEventListener('pointerenter', () => setActive(index));
      itemEls.push(opt);
      frag.appendChild(opt);
    };
    for (const child of Array.from(select.children)) {
      if (child.tagName === 'OPTGROUP') {
        if (child.label) {
          const head = doc.createElement('div');
          head.className = 'wd-select-group';
          head.setAttribute('aria-hidden', 'true');
          head.textContent = child.label;
          frag.appendChild(head);
        }
        for (const o of Array.from(child.children)) if (o.tagName === 'OPTION') addOption(o);
      } else if (child.tagName === 'OPTION') {
        addOption(child);
      }
    }
    p.replaceChildren(frag);
  }

  function setActive(i, scroll) {
    if (!itemEls.length) { activeIndex = -1; return; }
    activeIndex = (i + itemEls.length) % itemEls.length;
    itemEls.forEach((n, idx) => n.classList.toggle('active', idx === activeIndex));
    if (scroll) itemEls[activeIndex].scrollIntoView({ block: 'nearest' });
  }

  function clearActive() {
    activeIndex = -1;
    for (const n of itemEls) n.classList.remove('active');
  }

  function choose(value) {
    if (select.value !== value) {
      select.value = value;
      select.dispatchEvent(new EventCtor('input', { bubbles: true }));
      select.dispatchEvent(new EventCtor('change', { bubbles: true }));
    }
    syncLabel();
    close();
  }

  function openPanel() {
    if (open) return;
    if (activeSelectCloser) activeSelectCloser();
    if (activePickerCloser) activePickerCloser();
    if (hideTimer != null) { win.clearTimeout(hideTimer); hideTimer = null; }
    const p = ensurePanel();
    buildOptions();
    doc.body.appendChild(p);
    const r = trigger.getBoundingClientRect();
    const vw = win.innerWidth || doc.documentElement.clientWidth || 320;
    const vh = win.innerHeight || doc.documentElement.clientHeight || 480;
    const pad = 8;
    const gap = 4;
    p.style.minWidth = Math.max(r.width, 120) + 'px';
    p.style.maxHeight = '240px';
    p.style.left = Math.round(r.left) + 'px';
    p.style.top = Math.round(r.bottom + gap) + 'px';
    p.classList.remove('flip', 'open');
    open = true;
    const ph = p.offsetHeight;
    if (r.bottom + gap + ph > vh - pad) {
      if (r.top - gap - ph >= pad) {
        p.style.top = Math.round(r.top - gap - ph) + 'px';
        p.classList.add('flip');
      } else {
        p.style.maxHeight = Math.max(96, vh - pad - r.bottom - gap) + 'px';
      }
    }
    if (r.left + p.offsetWidth > vw - pad) {
      p.style.left = Math.max(pad, vw - p.offsetWidth - pad) + 'px';
    }
    void p.offsetHeight;
    p.classList.add('open');
    trigger.classList.add('open');
    trigger.setAttribute('aria-expanded', 'true');
    const selIdx = itemEls.findIndex((n) => n.dataset.value === select.value);
    setActive(selIdx >= 0 ? selIdx : 0, false);
    activeSelectCloser = closeNow;
    doc.addEventListener('pointerdown', onDocPointer, true);
    doc.addEventListener('keydown', onDocKey, true);
    win.addEventListener('scroll', onScroll, true);
    win.addEventListener('resize', closeOnResize, true);
  }

  function detach() {
    doc.removeEventListener('pointerdown', onDocPointer, true);
    doc.removeEventListener('keydown', onDocKey, true);
    win.removeEventListener('scroll', onScroll, true);
    win.removeEventListener('resize', closeOnResize, true);
  }

  function close(immediate) {
    if (!open) return;
    open = false;
    if (panel) panel.classList.remove('open');
    trigger.classList.remove('open');
    trigger.setAttribute('aria-expanded', 'false');
    detach();
    clearActive();
    if (activeSelectCloser === closeNow) activeSelectCloser = null;
    if (hideTimer != null) win.clearTimeout(hideTimer);
    if (immediate) {
      hideTimer = null;
      if (panel) panel.remove();
    } else {
      hideTimer = win.setTimeout(() => {
        hideTimer = null;
        if (!open && panel) panel.remove();
      }, DROPDOWN_FADE);
    }
  }

  function closeNow() { close(true); }
  function closeOnResize() { close(); }

  function onDocPointer(e) {
    if ((panel && panel.contains(e.target)) || trigger.contains(e.target)) return;
    close();
  }
  function onScroll(e) {
    if (panel && panel.contains(e.target)) return;
    close();
  }
  function onDocKey(e) {
    if (e.key === 'Escape' && open) {
      e.preventDefault();
      e.stopPropagation();
      close();
      trigger.focus();
    }
  }

  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    if (open) close(); else openPanel();
  });
  trigger.addEventListener('keydown', (e) => {
    switch (e.key) {
      case 'Enter':
        e.preventDefault();
        if (!open) { openPanel(); break; }
        if (activeIndex >= 0 && itemEls[activeIndex]) choose(itemEls[activeIndex].dataset.value);
        break;
      case ' ':
        e.preventDefault();
        if (!open) openPanel(); else close();
        break;
      case 'ArrowDown':
        e.preventDefault();
        if (!open) openPanel(); else setActive(activeIndex + 1, true);
        break;
      case 'ArrowUp':
        e.preventDefault();
        if (!open) openPanel(); else setActive(activeIndex - 1, true);
        break;
      case 'Home':
        if (open) { e.preventDefault(); setActive(0, true); }
        break;
      case 'End':
        if (open) { e.preventDefault(); setActive(itemEls.length - 1, true); }
        break;
      case 'Tab':
        if (open) close();
        break;
      default:
        break;
    }
  });

  watchValue(select, syncLabel);
  select.addEventListener('change', syncLabel);
  syncLabel();
}

export function enhanceSelects(root = document) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  const list = [];
  if (typeof root.matches === 'function' && root.matches('select:not([data-wd-native-select])')) list.push(root);
  root.querySelectorAll('select:not([data-wd-native-select])').forEach((s) => list.push(s));
  for (const s of list) mountSelect(s);
}

/* ══════════════════════════════════════════
   自绘滑杆（原生 range 保留为状态源）
   ══════════════════════════════════════════ */
function updateRangeFill(input) {
  const min = Number(input.min);
  const max = Number(input.max);
  const val = Number(input.value);
  const lo = Number.isFinite(min) ? min : 0;
  const hi = Number.isFinite(max) && max !== lo ? max : 100;
  const pct = clamp(((Number.isFinite(val) ? val : lo) - lo) / (hi - lo), 0, 1) * 100;
  input.style.setProperty('--wd-fill', pct.toFixed(2) + '%');
}

export function enhanceRanges(root = document) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  const list = [];
  if (typeof root.matches === 'function' && root.matches('input[type="range"]:not([data-wd-range])')) list.push(root);
  root.querySelectorAll('input[type="range"]:not([data-wd-range])').forEach((el) => list.push(el));
  for (const input of list) {
    input.setAttribute('data-wd-range', '');
    input.classList.add('wd-range');
    const sync = () => updateRangeFill(input);
    watchValue(input, sync);
    input.addEventListener('input', sync);
    input.addEventListener('change', sync);
    sync();
  }
}

/* ══════════════════════════════════════════
   自绘取色器（单例浮层，原生 color input 为状态源）
   ══════════════════════════════════════════ */
let picker = null;

function ensurePicker() {
  if (picker) return picker;
  const doc = document;
  const win = doc.defaultView || window;
  const EventCtor = win.Event || Event;

  const root = doc.createElement('div');
  root.className = 'wd-picker';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', '选择颜色');

  const main = doc.createElement('div');
  main.className = 'wd-picker-main';
  const sv = doc.createElement('div');
  sv.className = 'wd-picker-sv';
  sv.tabIndex = 0;
  sv.setAttribute('role', 'slider');
  sv.setAttribute('aria-label', '饱和度与明度');
  const svThumb = doc.createElement('div');
  svThumb.className = 'wd-picker-sv-thumb';
  sv.appendChild(svThumb);
  const hue = doc.createElement('div');
  hue.className = 'wd-picker-hue';
  hue.tabIndex = 0;
  hue.setAttribute('role', 'slider');
  hue.setAttribute('aria-label', '色相');
  const hueThumb = doc.createElement('div');
  hueThumb.className = 'wd-picker-hue-thumb';
  hue.appendChild(hueThumb);
  main.append(sv, hue);

  const hexInput = doc.createElement('input');
  hexInput.type = 'text';
  hexInput.className = 'wd-picker-hex';
  hexInput.maxLength = 7;
  hexInput.spellcheck = false;
  hexInput.autocomplete = 'off';
  hexInput.setAttribute('aria-label', '十六进制颜色');

  const presets = doc.createElement('div');
  presets.className = 'wd-picker-presets';

  const p = {
    root, sv, svThumb, hue, hueThumb, hex: hexInput,
    open: false, input: null, trigger: null,
    h: 0, s: 0, v: 0, lastHex: '#000000',
    dragging: null, hideTimer: null,
  };

  function render() {
    sv.style.backgroundColor = hsvToHex(p.h, 1, 1);
    svThumb.style.left = (p.s * 100) + '%';
    svThumb.style.top = ((1 - p.v) * 100) + '%';
    svThumb.style.backgroundColor = hsvToHex(p.h, p.s, p.v);
    hueThumb.style.top = ((p.h / 360) * 100) + '%';
    hexInput.value = p.lastHex;
    sv.setAttribute('aria-valuetext', p.lastHex);
    hue.setAttribute('aria-valuetext', Math.round(p.h) + '°');
  }

  function emit() {
    if (!p.input) return;
    p.input.value = p.lastHex;
    p.input.dispatchEvent(new EventCtor('input', { bubbles: true }));
  }

  function commit(emitEvent) {
    const hex = hsvToHex(p.h, p.s, p.v);
    const changed = hex !== p.lastHex;
    if (changed) {
      p.lastHex = hex;
      if (emitEvent) emit();
    }
    render();
  }

  function applyHex(value) {
    const n = normalizeHex(value);
    if (!n) return false;
    const rgb = hexToRgb(n);
    const hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
    p.h = hsv.h;
    p.s = hsv.s;
    p.v = hsv.v;
    p.lastHex = n;
    if (p.input && p.input.value !== n) emit();
    render();
    return true;
  }

  function commitHex() {
    const n = normalizeHex(hexInput.value);
    if (!n) { hexInput.value = p.lastHex; return false; }
    applyHex(n);
    return true;
  }

  function bindDrag(el, kind) {
    const onMove = (e) => {
      if (p.dragging !== kind) return;
      const r = el.getBoundingClientRect();
      if (kind === 'sv') {
        p.s = clamp((e.clientX - r.left) / r.width, 0, 1);
        p.v = 1 - clamp((e.clientY - r.top) / r.height, 0, 1);
      } else {
        const t = clamp((e.clientY - r.top) / r.height, 0, 1);
        p.h = t >= 1 ? 359.999 : t * 360;
      }
      commit(true);
    };
    const onUp = (e) => {
      if (p.dragging !== kind) return;
      p.dragging = null;
      try { el.releasePointerCapture(e.pointerId); } catch (_) { /* 已释放 */ }
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
    };
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      e.preventDefault();
      el.focus({ preventScroll: true });
      p.dragging = kind;
      try { el.setPointerCapture(e.pointerId); } catch (_) { /* 无指针捕获 */ }
      el.addEventListener('pointermove', onMove);
      el.addEventListener('pointerup', onUp);
      el.addEventListener('pointercancel', onUp);
      onMove(e);
    });
  }
  bindDrag(sv, 'sv');
  bindDrag(hue, 'hue');

  sv.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 0.05 : 0.01;
    switch (e.key) {
      case 'ArrowLeft': p.s = clamp(p.s - step, 0, 1); break;
      case 'ArrowRight': p.s = clamp(p.s + step, 0, 1); break;
      case 'ArrowUp': p.v = clamp(p.v + step, 0, 1); break;
      case 'ArrowDown': p.v = clamp(p.v - step, 0, 1); break;
      default: return;
    }
    e.preventDefault();
    commit(true);
  });
  hue.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 10 : 2;
    switch (e.key) {
      case 'ArrowUp': case 'ArrowRight': p.h = (p.h + step) % 360; break;
      case 'ArrowDown': case 'ArrowLeft': p.h = (p.h - step + 360) % 360; break;
      case 'Home': p.h = 0; break;
      case 'End': p.h = 359.999; break;
      default: return;
    }
    e.preventDefault();
    commit(true);
  });

  hexInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitHex();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      p.close(true);
    }
  });
  hexInput.addEventListener('blur', () => { if (p.open) commitHex(); });

  for (const c of PICKER_PRESETS) {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = 'wd-picker-preset';
    b.style.backgroundColor = c;
    b.setAttribute('data-tip', c);
    b.setAttribute('aria-label', '使用颜色 ' + c);
    b.addEventListener('click', () => applyHex(c));
    presets.appendChild(b);
  }

  root.append(main, hexInput, presets);

  function onDocPointer(e) {
    if (!p.open) return;
    if (root.contains(e.target) || (p.trigger && p.trigger.contains(e.target))) return;
    p.close(false);
  }
  function onDocKey(e) {
    if (e.key === 'Escape' && p.open) {
      e.preventDefault();
      e.stopPropagation();
      p.close(true);
    }
  }
  function onScroll(e) {
    if (!p.open || root.contains(e.target)) return;
    p.close(false);
  }
  function onResize() {
    if (p.open) p.close(false);
  }

  p.close = function close(restoreFocus) {
    if (!p.open) return;
    // 关浮层即确认：先把 hex 框里未提交的内容按规则处理（非法恢复显示）
    commitHex();
    const input = p.input;
    const trigger = p.trigger;
    p.open = false;
    p.dragging = null;
    root.classList.remove('open');
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
    doc.removeEventListener('pointerdown', onDocPointer, true);
    doc.removeEventListener('keydown', onDocKey, true);
    win.removeEventListener('scroll', onScroll, true);
    win.removeEventListener('resize', onResize, true);
    if (activePickerCloser === p.closeNow) activePickerCloser = null;
    if (input) input.dispatchEvent(new EventCtor('change', { bubbles: true }));
    if (p.hideTimer != null) win.clearTimeout(p.hideTimer);
    p.hideTimer = win.setTimeout(() => {
      p.hideTimer = null;
      if (!p.open) root.remove();
    }, PICKER_FADE);
    p.input = null;
    p.trigger = null;
    if (restoreFocus && trigger && typeof trigger.focus === 'function') trigger.focus();
  };

  p.closeNow = function closeNow() {
    if (!p.open) return;
    p.close(false);
    if (p.hideTimer != null) { win.clearTimeout(p.hideTimer); p.hideTimer = null; }
    root.remove();
  };

  p.openFor = function openFor(input, trigger) {
    if (p.open) p.close(false);
    if (activeSelectCloser) activeSelectCloser();
    if (p.hideTimer != null) { win.clearTimeout(p.hideTimer); p.hideTimer = null; }
    p.input = input;
    p.trigger = trigger;
    p.open = true;
    p.dragging = null;
    const hex = normalizeHex(input.value) || '#000000';
    const rgb = hexToRgb(hex);
    const hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
    p.h = hsv.h;
    p.s = hsv.s;
    p.v = hsv.v;
    p.lastHex = hex;
    render();
    trigger.setAttribute('aria-expanded', 'true');
    doc.body.appendChild(root);
    root.classList.remove('open');
    const r = trigger.getBoundingClientRect();
    const vw = win.innerWidth || doc.documentElement.clientWidth || 320;
    const vh = win.innerHeight || doc.documentElement.clientHeight || 480;
    const pad = 8;
    const gap = 6;
    const pw = root.offsetWidth;
    const ph = root.offsetHeight;
    let left = r.left;
    let top = r.bottom + gap;
    if (left + pw > vw - pad) left = vw - pw - pad;
    if (left < pad) left = pad;
    if (top + ph > vh - pad) {
      if (r.top - gap - ph >= pad) top = r.top - gap - ph;
      else top = Math.max(pad, vh - pad - ph);
    }
    root.style.left = Math.round(left) + 'px';
    root.style.top = Math.round(top) + 'px';
    void root.offsetHeight;
    root.classList.add('open');
    activePickerCloser = p.closeNow;
    doc.addEventListener('pointerdown', onDocPointer, true);
    doc.addEventListener('keydown', onDocKey, true);
    win.addEventListener('scroll', onScroll, true);
    win.addEventListener('resize', onResize, true);
    sv.focus({ preventScroll: true });
  };

  picker = p;
  return p;
}

function mountColor(input) {
  const doc = input.ownerDocument || document;
  input.setAttribute('data-wd-native-color', '');
  input.classList.add('wd-color-native');

  const wrap = typeof input.closest === 'function' ? input.closest('label') : null;
  const labelText = ((wrap && wrap.textContent) || '').replace(/\s+/g, ' ').trim();
  const titleText = (wrap && (wrap.getAttribute('data-tip') || wrap.title)) || input.title || '';
  const trigger = doc.createElement('button');
  trigger.type = 'button';
  trigger.className = 'wd-color-trigger';
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-label', titleText || labelText || '选择颜色');
  trigger.setAttribute('data-tip', titleText || labelText || '选择颜色');

  const syncSwatch = () => {
    trigger.style.backgroundColor = normalizeHex(input.value) || '#000000';
  };
  watchValue(input, syncSwatch);
  input.addEventListener('input', syncSwatch);
  input.addEventListener('change', syncSwatch);
  syncSwatch();
  if (input.parentNode) input.parentNode.insertBefore(trigger, input.nextSibling);

  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    const p = ensurePicker();
    if (p.open && p.input === input) p.close(true);
    else p.openFor(input, trigger);
  });
}

export function enhanceColors(root = document) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  const list = [];
  if (typeof root.matches === 'function' && root.matches('input[type="color"]:not([data-wd-native-color])')) list.push(root);
  root.querySelectorAll('input[type="color"]:not([data-wd-native-color])').forEach((el) => list.push(el));
  for (const input of list) mountColor(input);
}
