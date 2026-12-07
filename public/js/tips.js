// Feature tips: the "5 tips" greeting window, the top-bar light bulb and the
// keyboard shortcut sheet (press ?). Content lives in tipsData.js.
import { openModal, closeModal } from '/js/shell.js';
import { TIPS, SHORTCUTS, CATEGORIES } from '/js/tipsData.js';

const PER_VISIT = 5;
const AUTO_ADVANCE_MS = 12000;
const NEW_FOR_DAYS = 45;
const MEDIA_DIR = '/img/tips/';

export const isTouchDevice = () => window.matchMedia('(pointer: coarse)').matches;

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function allowed(entry, me) {
  if (entry.needs === 'takeoff') return me.role === 'admin' || !!me.can_takeoff;
  if (entry.needs === 'editor') return me.role === 'admin' || me.role === 'editor';
  if (entry.needs === 'admin') return me.role === 'admin';
  return true;
}

// Only what this person can actually use, on the device in their hands.
export function tipsFor(me) {
  const device = isTouchDevice() ? 'touch' : 'desktop';
  return TIPS.filter((t) => allowed(t, me) && (!t.device || t.device === device));
}

// What's been shown, per login on this device.
const stateKey = (me) => `hg:tips:${me.id}`;

function readState(me) {
  try {
    const state = JSON.parse(localStorage.getItem(stateKey(me)));
    if (state && typeof state === 'object') return { seen: {}, ...state };
  } catch (err) {
    // fall through to a clean slate
  }
  return { seen: {} };
}

function writeState(me, state) {
  try {
    localStorage.setItem(stateKey(me), JSON.stringify(state));
  } catch (err) {
    // storage blocked - tips may just repeat
  }
}

function isNew(tip) {
  return !!tip.added && Date.now() - new Date(`${tip.added}T00:00:00`).getTime() < NEW_FOR_DAYS * 86400000;
}

function shuffle(list) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

// Unseen first (for a returning user, newly added ones lead), then whatever
// was seen longest ago.
function pickTips(me) {
  const { seen } = readState(me);
  const pool = shuffle(tipsFor(me));
  const returning = Object.keys(seen).length > 0;
  const rank = (t) => (seen[t.id] ? 2 : returning && isNew(t) ? 0 : 1);
  pool.sort((a, b) => rank(a) - rank(b) || (seen[a.id] || 0) - (seen[b.id] || 0));
  return pool.slice(0, PER_VISIT);
}

function markSeen(me, tip) {
  const state = readState(me);
  state.seen[tip.id] = Date.now();
  writeState(me, state);
}

export function keyCaps(keys) {
  if (!keys || isTouchDevice()) return '';
  return `<div class="tip-keys">${keys.map((k) => `<kbd>${escapeHtml(k)}</kbd>`).join('')}</div>`;
}

// The optional picture or clip. A file that's missing just doesn't show.
export function tipMedia(tip) {
  if (!tip.image) return '';
  const src = `${MEDIA_DIR}${encodeURIComponent(tip.image)}`;
  const gone = 'onerror="this.closest(\'.tip-media\').remove()"';
  const inner = /\.(mp4|webm)$/i.test(tip.image)
    ? `<video src="${src}" autoplay muted loop playsinline ${gone}></video>`
    : `<img src="${src}" alt="${escapeHtml(tip.title)}" loading="lazy" ${gone}>`;
  return `<div class="tip-media">${inner}</div>`;
}

// Fetched once so the service worker keeps a copy for offline viewing.
function prefetchMedia(me) {
  if (!navigator.onLine) return;
  for (const tip of tipsFor(me)) {
    if (tip.image) fetch(`${MEDIA_DIR}${encodeURIComponent(tip.image)}`).catch(() => {});
  }
}

export async function setShowTips(me, show) {
  const { user } = await api('PUT', '/api/auth/settings', { showTips: show });
  setCachedSessionUser(user);
  me.settings = user.settings;
}

function helpHref() {
  const projectId = new URLSearchParams(window.location.search).get('projectId');
  return projectId ? `/help.html?projectId=${encodeURIComponent(projectId)}#tips` : '/help.html#tips';
}

export function openTipsWindow(me) {
  const tips = pickTips(me);
  if (!tips.length) return;
  const showing = !(me.settings && me.settings.showTips === false);
  const backdrop = openModal(`
    <div class="tips-window">
      <h2>Did you know?</h2>
      <div class="tip-card" aria-live="polite"></div>
      <div class="tips-nav">
        <button type="button" data-step="-1" title="Previous tip">&#9664;</button>
        <div class="tips-dots">${tips.map((t, i) => `<button type="button" data-go="${i}" title="Tip ${i + 1}"></button>`).join('')}</div>
        <button type="button" data-step="1" title="Next tip">&#9654;</button>
      </div>
      <div class="tips-links">
        <a href="${helpHref()}">All features &amp; tips</a>
        ${isTouchDevice() ? '' : '<button type="button" class="tips-link-btn" data-shortcuts>Keyboard shortcuts</button>'}
      </div>
      <div class="tips-footer">
        <label class="settings-checkbox"><input type="checkbox" data-show ${showing ? 'checked' : ''}> Show tips when I open HammGrid</label>
        <button type="button" class="primary" data-close>Got it</button>
      </div>
    </div>
  `);
  const root = backdrop.querySelector('.tips-window');
  const card = root.querySelector('.tip-card');
  let index = 0;

  function show(next) {
    index = (next + tips.length) % tips.length;
    const tip = tips[index];
    const category = CATEGORIES.find((c) => c.id === tip.category);
    card.innerHTML = `
      <div class="tip-meta">${escapeHtml(category ? category.label : '')}${isNew(tip) ? '<span class="tip-new">New</span>' : ''}</div>
      <h3>${escapeHtml(tip.title)}</h3>
      <p>${escapeHtml(tip.body)}</p>
      ${keyCaps(tip.keys)}
      ${tipMedia(tip)}
    `;
    root.querySelectorAll('[data-go]').forEach((d, i) => d.classList.toggle('active', i === index));
    markSeen(me, tip);
  }

  // Cycles on its own until someone takes an interest.
  let timer = setInterval(() => {
    if (!backdrop.isConnected) stop();
    else if (!document.hidden) show(index + 1);
  }, AUTO_ADVANCE_MS);
  function stop() {
    clearInterval(timer);
  }
  root.addEventListener('pointerenter', stop);
  root.addEventListener('pointerdown', stop);

  function onKey(e) {
    if (!backdrop.isConnected) {
      window.removeEventListener('keydown', onKey, true);
      return;
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      stop();
      show(index + (e.key === 'ArrowLeft' ? -1 : 1));
    } else if (e.key === 'Escape') {
      closeModal();
    } else if (e.key === 'Tab' || e.key === 'Enter' || e.key === ' ') {
      return; // normal keyboard use of the window's own buttons
    }
    // Nothing else should reach the drawing's shortcuts while this is up.
    e.stopImmediatePropagation();
    if (e.key.startsWith('Arrow')) e.preventDefault();
  }
  window.addEventListener('keydown', onKey, true);

  root.querySelectorAll('[data-step]').forEach((b) => b.addEventListener('click', () => show(index + Number(b.dataset.step))));
  root.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => show(Number(b.dataset.go))));
  root.querySelector('[data-close]').addEventListener('click', closeModal);
  const shortcuts = root.querySelector('[data-shortcuts]');
  if (shortcuts) shortcuts.addEventListener('click', () => openShortcutSheet(me));
  const box = root.querySelector('[data-show]');
  box.addEventListener('change', () => {
    setShowTips(me, box.checked).catch(() => {
      box.checked = !box.checked; // offline or server error - say so by not moving
    });
  });
  show(0);
}

// The greeting: at most once a day, unless turned off.
export function maybeShowStartupTips(me) {
  prefetchMedia(me);
  if (me.settings && me.settings.showTips === false) return;
  if (document.querySelector('.modal-backdrop')) return;
  const state = readState(me);
  const today = new Date().toDateString();
  if (state.lastShown === today) return;
  state.lastShown = today;
  writeState(me, state);
  openTipsWindow(me);
}

export function openShortcutSheet(me) {
  openModal(`
    <h2>Keyboard shortcuts</h2>
    <div class="shortcut-sheet">
      ${SHORTCUTS.filter((g) => allowed(g, me))
        .map(
          (g) => `<section><h4>${escapeHtml(g.group)}</h4>${g.items
            .map(([key, what]) => `<div class="shortcut-row"><kbd>${escapeHtml(key)}</kbd><span>${escapeHtml(what)}</span></div>`)
            .join('')}</section>`
        )
        .join('')}
    </div>
    <div class="modal-actions"><button type="button" class="primary" id="modal-cancel">Close</button></div>
  `);
  const modal = document.querySelector('.shortcut-sheet').closest('.modal');
  modal.classList.add('modal-wide');
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
}

let keyInstalled = false;

// Puts the light bulb on a top bar (and arms the ? key).
export function addTipsButton(actionsRow, me) {
  if (!actionsRow || actionsRow.querySelector('#tips-btn')) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = 'tips-btn';
  btn.className = 'topbar-tool-btn';
  btn.title = isTouchDevice() ? 'Tips' : 'Tips (press ? for shortcuts)';
  btn.innerHTML =
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18h6"/><path d="M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.3 1 2.1V18h6v-1.2c0-.8.4-1.6 1-2.1A7 7 0 0 0 12 2Z"/></svg>';
  btn.addEventListener('click', () => openTipsWindow(me));
  actionsRow.insertBefore(btn, actionsRow.querySelector('#user-menu-slot'));

  if (keyInstalled) return;
  keyInstalled = true;
  document.addEventListener('keydown', (e) => {
    if (e.key !== '?' || e.ctrlKey || e.metaKey || e.altKey) return;
    const el = document.activeElement;
    if (el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName))) return;
    if (document.querySelector('.modal-backdrop')) return;
    e.preventDefault();
    openShortcutSheet(me);
  });
}
