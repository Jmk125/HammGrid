// Undo/redo for the take-offs on the open drawing. Session only: the stacks
// live as long as the page does.
//
// One user action is one step, however many requests it took (one trace feeding
// three items, a whole assembly box, a subtraction). A step is a list of ops:
//   { kind: 'create', id, itemId }
//   { kind: 'delete', id, itemId }
//   { kind: 'update', id, before, after }  - {geometry, quantity, perimeter, item_id}
// Deleted instances are brought back by the server with their original id (see
// takeoffTrash.js), so later steps that refer to them keep working.

const LIMIT = 100;

export function createTakeoffHistory({ api, onChange, onApplied, showToast }) {
  let undoStack = [];
  let redoStack = [];
  let busy = false;

  const changed = () => onChange && onChange();

  // Takes its place in the stack immediately, so quick successive clicks stay
  // in click order even when their saves finish out of order.
  function begin() {
    let finish;
    const step = { ops: [], done: null, ready: new Promise((resolve) => (finish = resolve)) };
    step.add = (op) => step.ops.push(op);
    step.done = () => {
      if (step.ops.length === 0) {
        undoStack = undoStack.filter((s) => s !== step);
      } else {
        redoStack = [];
      }
      finish();
      changed();
    };
    undoStack.push(step);
    if (undoStack.length > LIMIT) undoStack.shift();
    changed();
    return step;
  }

  async function applyOp(op, undoing) {
    if (op.kind === 'update') {
      const target = undoing ? op.before : op.after;
      const other = undoing ? op.after : op.before;
      const body = {};
      if (target.item_id !== other.item_id) body.item_id = target.item_id;
      const shape = (s) => JSON.stringify([s.geometry, s.quantity, s.perimeter]);
      if (shape(target) !== shape(other)) {
        Object.assign(body, { geometry: target.geometry, quantity: target.quantity, perimeter: target.perimeter });
      }
      await api('PATCH', `/api/take-off-instances/${op.id}`, body);
      return;
    }
    const remove = (op.kind === 'create') === undoing;
    if (!remove) {
      await api('POST', `/api/take-off-instances/${op.id}/restore`);
      return;
    }
    try {
      await api('DELETE', `/api/take-off-instances/${op.id}`);
    } catch (err) {
      if (err.status !== 404) throw err; // already gone is what we wanted
    }
  }

  async function run(undoing) {
    if (busy) return;
    const from = undoing ? undoStack : redoStack;
    if (from.length === 0) return;
    busy = true;
    try {
      const step = from[from.length - 1];
      await step.ready;
      const stack = undoing ? undoStack : redoStack;
      const index = stack.indexOf(step);
      if (index === -1) return; // it ended up changing nothing, or was purged
      stack.splice(index, 1);
      const ops = undoing ? [...step.ops].reverse() : step.ops;
      try {
        for (const op of ops) await applyOp(op, undoing);
        (undoing ? redoStack : undoStack).push(step);
      } catch (err) {
        // A step that can't be applied is dropped rather than blocking the rest.
        showToast(`Couldn't ${undoing ? 'undo' : 'redo'}: ${err.message}`, 'error');
      }
      await onApplied();
    } finally {
      busy = false;
      changed();
    }
  }

  return {
    begin,
    undo: () => run(true),
    redo: () => run(false),
    canUndo: () => undoStack.length > 0,
    canRedo: () => redoStack.length > 0,
    // A deleted take-off item can't be brought back, so forget its shapes.
    purgeItem(itemId) {
      const refers = (op) =>
        op.itemId === itemId || (op.kind === 'update' && (op.before.item_id === itemId || op.after.item_id === itemId));
      for (const stack of [undoStack, redoStack]) {
        for (const step of stack) step.ops = step.ops.filter((op) => !refers(op));
      }
      undoStack = undoStack.filter((s) => s.ops.length > 0);
      redoStack = redoStack.filter((s) => s.ops.length > 0);
      changed();
    },
  };
}
