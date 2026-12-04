// Lets a pop-up window be dragged out of the way of whatever is behind it.
// Dragging starts on the title (or the window's own blank padding), never on a
// field or button. Works with mouse, pen and touch.

const KEEP_VISIBLE = 80; // how much of the window must stay reachable, px

export function makeDraggable(el, { onMove } = {}) {
  let x = 0;
  let y = 0;
  let drag = null;

  function place(nx, ny) {
    el.style.translate = `${nx}px ${ny}px`;
    const rect = el.getBoundingClientRect();
    // Nudge back if the title would end up somewhere it can't be grabbed.
    if (rect.top < 0) ny -= rect.top;
    else if (rect.top > window.innerHeight - 48) ny -= rect.top - (window.innerHeight - 48);
    if (rect.right < KEEP_VISIBLE) nx += KEEP_VISIBLE - rect.right;
    else if (rect.left > window.innerWidth - KEEP_VISIBLE) nx -= rect.left - (window.innerWidth - KEEP_VISIBLE);
    x = nx;
    y = ny;
    el.style.translate = `${x}px ${y}px`;
  }

  const isHandle = (target) =>
    target === el || (!!target.closest('h2') && !target.closest('button, input, select, textarea, a'));

  el.classList.add('draggable-window');
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !isHandle(e.target)) return;
    // The window's own scrollbar reports the window as its target.
    if (e.target === el && e.offsetX >= el.clientWidth) return;
    drag = { id: e.pointerId, startX: e.clientX - x, startY: e.clientY - y, moved: false };
    el.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  el.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const nx = e.clientX - drag.startX;
    const ny = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(nx - x, ny - y) < 3) return;
    drag.moved = true;
    place(nx, ny);
    if (onMove) onMove();
  });
  const end = (e) => {
    if (drag && e.pointerId === drag.id) drag = null;
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);

  // A window that grows (Advanced opening) mustn't push its title off screen.
  if (window.ResizeObserver) {
    new ResizeObserver(() => {
      if (el.isConnected && (x || y)) place(x, y);
    }).observe(el);
  }
}
