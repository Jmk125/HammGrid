// Take-off formula engine: the arithmetic evaluator plus property resolution
// (a property's value can itself be a formula over other properties and
// "takeoff"). Shared by both sides - the server require()s it and the browser
// loads it through takeoffFormula.js - hence no import/export statements.
//
// Safe by construction: a hand-written recursive-descent parser over a tiny
// grammar - numbers, identifiers, + - * / and parens only. No eval, no
// property access, no function calls; the tokenizer rejects anything else.
//
// Property shape: { name, value, expr? }. `expr` is present when the value is
// calculated; `value` then holds the last computed number, or null when it
// depends on the take-off quantity and so only exists at display time.
(function (root) {
  function tokenize(input) {
    const tokens = [];
    let i = 0;
    while (i < input.length) {
      const ch = input[i];
      if (/\s/.test(ch)) {
        i++;
        continue;
      }
      if (/[0-9.]/.test(ch)) {
        let j = i;
        while (j < input.length && /[0-9.]/.test(input[j])) j++;
        const text = input.slice(i, j);
        if (!/^\d+(\.\d+)?$|^\.\d+$/.test(text)) throw new Error(`Invalid number "${text}"`);
        tokens.push({ type: 'NUMBER', value: parseFloat(text) });
        i = j;
        continue;
      }
      if (/[A-Za-z_]/.test(ch)) {
        let j = i;
        while (j < input.length && /[A-Za-z0-9_]/.test(input[j])) j++;
        tokens.push({ type: 'IDENT', value: input.slice(i, j) });
        i = j;
        continue;
      }
      const single = { '+': 'PLUS', '-': 'MINUS', '*': 'STAR', '/': 'SLASH', '(': 'LPAREN', ')': 'RPAREN' }[ch];
      if (!single) throw new Error(`Unexpected character "${ch}"`);
      tokens.push({ type: single });
      i++;
    }
    tokens.push({ type: 'EOF' });
    return tokens;
  }

  function parse(tokens) {
    let pos = 0;
    const peek = () => tokens[pos];
    const consume = (type) => {
      const t = tokens[pos];
      if (t.type !== type) throw new Error(`Expected ${type} but found ${t.type === 'EOF' ? 'end of formula' : t.type}`);
      pos++;
      return t;
    };

    function parseExpression() {
      let node = parseTerm();
      while (peek().type === 'PLUS' || peek().type === 'MINUS') {
        const op = consume(peek().type).type;
        node = { type: 'BinOp', op, left: node, right: parseTerm() };
      }
      return node;
    }
    function parseTerm() {
      let node = parseFactor();
      while (peek().type === 'STAR' || peek().type === 'SLASH') {
        const op = consume(peek().type).type;
        node = { type: 'BinOp', op, left: node, right: parseFactor() };
      }
      return node;
    }
    function parseFactor() {
      if (peek().type === 'MINUS') {
        consume('MINUS');
        return { type: 'Neg', operand: parseFactor() };
      }
      if (peek().type === 'LPAREN') {
        consume('LPAREN');
        const node = parseExpression();
        consume('RPAREN');
        return node;
      }
      if (peek().type === 'NUMBER') return { type: 'Number', value: consume('NUMBER').value };
      if (peek().type === 'IDENT') return { type: 'Ident', name: consume('IDENT').value };
      throw new Error(peek().type === 'EOF' ? 'Formula ends unexpectedly' : `Unexpected "${peek().type}"`);
    }

    const node = parseExpression();
    if (peek().type !== 'EOF') throw new Error('Unexpected trailing text after a complete expression');
    return node;
  }

  function evaluateNode(node, variables) {
    switch (node.type) {
      case 'Number':
        return node.value;
      case 'Neg':
        return -evaluateNode(node.operand, variables);
      case 'Ident':
        if (!(node.name in variables)) throw new Error(`Unknown variable "${node.name}"`);
        return variables[node.name];
      case 'BinOp': {
        const l = evaluateNode(node.left, variables);
        const r = evaluateNode(node.right, variables);
        if (node.op === 'PLUS') return l + r;
        if (node.op === 'MINUS') return l - r;
        if (node.op === 'STAR') return l * r;
        if (node.op === 'SLASH') return l / r;
        throw new Error('Invalid operator');
      }
      default:
        throw new Error('Invalid expression');
    }
  }

  // { ok: true, value } | { ok: false, error }
  function evaluateFormula(formula, variables) {
    if (!formula || !formula.trim()) return { ok: false, error: 'No formula' };
    try {
      const value = evaluateNode(parse(tokenize(formula)), variables);
      if (!Number.isFinite(value)) return { ok: false, error: 'Result is not a finite number (check for divide-by-zero)' };
      return { ok: true, value };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  // "Wall Height" -> "Wall_Height" - the identifier usable inside a formula.
  function slugifyPropertyName(name) {
    let slug = String(name || '')
      .trim()
      .replace(/[^A-Za-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (!slug) slug = 'Property';
    if (/^[0-9]/.test(slug)) slug = `_${slug}`;
    return slug;
  }

  const RESERVED_VARIABLE_NAME = 'takeoff';

  function identifiersIn(node, out = []) {
    if (node.type === 'Ident') out.push(node.name);
    else if (node.type === 'Neg') identifiersIn(node.operand, out);
    else if (node.type === 'BinOp') {
      identifiersIn(node.left, out);
      identifiersIn(node.right, out);
    }
    return out;
  }

  // Lets a formula name a property the way it reads - "Wall Height * 2" or
  // "[Wall Height] * 2" - as well as by its identifier ("Wall_Height").
  function normalizeFormula(formula, properties) {
    const names = (properties || [])
      .map((p) => String((p && p.name) || '').trim())
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
    let out = String(formula || '').replace(/\[([^\]]+)\]/g, (match, wanted) => {
      const name = names.find((n) => n.toLowerCase() === wanted.trim().toLowerCase());
      return name ? slugifyPropertyName(name) : match;
    });
    for (const name of names) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`(^|[^A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'gi'), (m, before) => before + slugifyPropertyName(name));
    }
    return out;
  }

  const CIRCULAR = 'Circular reference: these properties depend on each other';

  // Works out every property, in whatever order they reference each other.
  // `takeoff` is the raw quantity, or undefined when there isn't one yet.
  // Returns [{ slug, value: number|null, dynamic, error }] in the input order;
  // dynamic = needs the take-off quantity, which wasn't given.
  function resolveProperties(properties, takeoff) {
    const list = properties || [];
    const slugs = list.map((p) => slugifyPropertyName(p && p.name));
    const done = new Array(list.length);
    const visiting = new Set();

    function resolve(i) {
      if (done[i]) return done[i];
      const p = list[i] || {};
      const result = { slug: slugs[i], value: null, dynamic: false, error: null };
      if (!p.expr) {
        const n = p.value === null ? NaN : Number(p.value);
        if (Number.isFinite(n)) result.value = n;
        else result.error = 'Needs a number or a formula';
        return (done[i] = result);
      }
      visiting.add(i);
      try {
        const tree = parse(tokenize(normalizeFormula(p.expr, list)));
        const variables = {};
        for (const name of identifiersIn(tree)) {
          if (name === RESERVED_VARIABLE_NAME) {
            if (takeoff === undefined) result.dynamic = true;
            else variables[name] = takeoff;
            continue;
          }
          const j = slugs.indexOf(name);
          if (j < 0) throw new Error(`Unknown variable "${name}"`);
          if (visiting.has(j)) throw new Error(j === i ? "A property can't use itself" : CIRCULAR);
          const other = resolve(j);
          if (other.error) throw new Error(other.error === CIRCULAR ? CIRCULAR : `"${name}" has an error`);
          if (other.dynamic) result.dynamic = true;
          else variables[name] = other.value;
        }
        if (!result.dynamic) {
          const value = evaluateNode(tree, variables);
          if (!Number.isFinite(value)) throw new Error('Result is not a finite number (check for divide-by-zero)');
          result.value = value;
        }
      } catch (err) {
        result.error = err.message;
        result.dynamic = false;
      }
      visiting.delete(i);
      return (done[i] = result);
    }

    return list.map((_, i) => resolve(i));
  }

  // { slug: number } for every property that has a value right now.
  function propertyVariables(properties, takeoff) {
    const variables = {};
    for (const r of resolveProperties(properties, takeoff)) {
      if (r.value !== null) variables[r.slug] = r.value;
    }
    if (takeoff !== undefined) variables[RESERVED_VARIABLE_NAME] = takeoff;
    return variables;
  }

  const api = { evaluateFormula, normalizeFormula, slugifyPropertyName, resolveProperties, propertyVariables, RESERVED_VARIABLE_NAME };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TakeoffFormula = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
