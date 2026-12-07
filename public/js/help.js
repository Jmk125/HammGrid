import { renderShell } from '/js/shell.js';
import { CATEGORIES } from '/js/tipsData.js';
import { tipsFor, keyCaps, tipMedia, openShortcutSheet, isTouchDevice } from '/js/tips.js';

function escapeHtml(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
}

// Every tip this person can use, grouped, with a plain word search.
function setupTips(me) {
  const listEl = document.getElementById('help-tips-list');
  const search = document.getElementById('help-tips-search');
  const tips = tipsFor(me);
  function render() {
    const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    const matches = tips.filter((t) => {
      const text = `${t.title} ${t.body} ${(t.keys || []).join(' ')}`.toLowerCase();
      return words.every((w) => text.includes(w));
    });
    listEl.innerHTML =
      CATEGORIES.map((c) => {
        const own = matches.filter((t) => t.category === c.id);
        if (!own.length) return '';
        return `<div class="help-tips-category">${escapeHtml(c.label)}</div>${own
          .map(
            (t) => `<details class="help-topic"><summary>${escapeHtml(t.title)}</summary><p>${escapeHtml(t.body)}</p>${keyCaps(t.keys)}${tipMedia(t)}</details>`
          )
          .join('')}`;
      }).join('') || '<p class="muted">Nothing matches that.</p>';
  }
  search.addEventListener('input', render);
  const shortcutsBtn = document.getElementById('help-shortcuts-btn');
  if (isTouchDevice()) shortcutsBtn.style.display = 'none';
  shortcutsBtn.addEventListener('click', () => openShortcutSheet(me));
  render();
  // The list is built after load, so the #tips jump has to be redone.
  if (window.location.hash === '#tips') document.getElementById('tips').scrollIntoView();
}

const projectId = new URLSearchParams(window.location.search).get('projectId');

(async function init() {
  const me = await requireSession();
  if (!me) return;
  await renderShell({
    topbarEl: document.getElementById('topbar'),
    sidebarEl: document.getElementById('sidebar'),
    projectId,
    active: 'help',
    me,
  });
  setupTips(me);
  if (me.role === 'admin' || me.can_takeoff) {
    document.getElementById('help-takeoffs').style.display = '';
  }
})();
