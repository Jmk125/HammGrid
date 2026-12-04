// "Set a scale to continue": a small floating window shown when something that
// needs a scale is started on a sheet without one. Deliberately not a modal -
// the drawing stays fully pannable/zoomable behind it so the scale note can be
// found - and picking a scale carries straight on with what was being done.
// Recently picked scales are listed first.
import { makeDraggable } from '/js/draggable.js';

const RECENT_KEY = 'hg:recentScales';
const RECENT_LIMIT = 3;
const same = (a, b) => Math.abs(a - b) < 0.0001;

export function recentScales() {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY));
    return Array.isArray(list) ? list.filter((v) => Number.isFinite(v) && v > 0) : [];
  } catch (err) {
    return [];
  }
}

export function rememberScale(feetPerInch) {
  if (!(feetPerInch > 0)) return;
  const list = [feetPerInch, ...recentScales().filter((v) => !same(v, feetPerInch))];
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, RECENT_LIMIT)));
  } catch (err) {
    // storage full/blocked - the list just won't be remembered
  }
}

export function createScalePrompt({ scales, labelFor, onPick }) {
  let panel = null;
  let pending = null;

  const isOpen = () => !!panel;

  function close() {
    if (!panel) return;
    panel.remove();
    panel = null;
    pending = null;
    window.removeEventListener('keydown', onKey, true);
  }

  // Closes the window and carries on with whatever was waiting on a scale.
  function resume() {
    const next = pending;
    close();
    if (next) next();
  }

  async function pick(feetPerInch) {
    const next = pending;
    close();
    await onPick(feetPerInch);
    if (next) next();
  }

  function onKey(e) {
    if (document.querySelector('.modal-backdrop')) return;
    const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName) && !panel.contains(e.target);
    if (typing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
    } else if (e.key === 'Enter' && !panel.contains(e.target)) {
      const first = panel.querySelector('[data-scale].primary');
      if (!first) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      first.click();
    }
  }

  function button(feetPerInch, primary) {
    return `<button type="button" class="scale-prompt-option${primary ? ' primary' : ''}" data-scale="${feetPerInch}">${labelFor(feetPerInch)}</button>`;
  }

  // `then` runs once a scale is set. Calling again just replaces what's waiting.
  function open(then) {
    pending = then || null;
    if (panel) return;
    const recent = recentScales();
    const others = scales.map((s) => s.feetPerInch).filter((v) => !recent.some((r) => same(r, v)));
    panel = document.createElement('div');
    panel.className = 'scale-prompt';
    panel.setAttribute('role', 'dialog');
    panel.innerHTML = `
      <button type="button" class="icon-btn scale-prompt-close" title="Cancel (Esc)">&times;</button>
      <h2>Set this sheet's scale</h2>
      <p class="muted">Pan and zoom the drawing to find it. Pick it and you'll carry right on.</p>
      <div class="scale-prompt-list">
        ${
          recent.length
            ? `<div class="scale-prompt-heading">Last used</div>${recent.map((v, i) => button(v, i === 0)).join('')}
               <div class="scale-prompt-heading">All scales</div>`
            : ''
        }
        ${others.map((v) => button(v, false)).join('')}
      </div>
      <form class="scale-prompt-custom">
        <input type="number" step="any" min="0" inputmode="decimal" placeholder="Custom: ft per inch">
        <button type="submit">Set</button>
      </form>
    `;
    document.body.appendChild(panel);
    const area = document.querySelector('.sheet-canvas-area');
    const rect = area ? area.getBoundingClientRect() : { top: 60, left: 12 };
    panel.style.top = `${rect.top + 12}px`;
    panel.style.left = `${rect.left + 12}px`;
    panel.style.maxHeight = `${window.innerHeight - rect.top - 24}px`;
    makeDraggable(panel);

    panel.querySelector('.scale-prompt-close').addEventListener('click', close);
    panel.querySelectorAll('[data-scale]').forEach((b) => b.addEventListener('click', () => pick(Number(b.dataset.scale))));
    panel.querySelector('form').addEventListener('submit', (e) => {
      e.preventDefault();
      const value = parseFloat(panel.querySelector('input').value);
      if (value > 0) pick(value);
      else panel.querySelector('input').focus();
    });
    // Typing in here mustn't trigger the drawing's own shortcuts.
    panel.addEventListener('keydown', (e) => e.stopPropagation());
    window.addEventListener('keydown', onKey, true);
    const first = panel.querySelector('[data-scale].primary');
    if (first) first.focus();
  }

  return { open, close, resume, isOpen };
}
