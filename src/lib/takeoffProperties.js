// Server-side validation for take-off item/template "properties": named
// values used by an output formula, each either a number or its own formula
// (see public/js/takeoffFormulaCore.js, shared with the browser). Calculated
// values are worked out here too, so what gets stored never depends on what
// the client claims the answer was.
const { slugifyPropertyName, resolveProperties, RESERVED_VARIABLE_NAME } = require('../../public/js/takeoffFormulaCore');

const MAX_FORMULA_LENGTH = 500;

// Returns { ok: true, properties: [{name, value, expr?}] } or { ok: false, error }.
function validateTakeoffProperties(rawProperties) {
  if (rawProperties === undefined) return { ok: true, properties: [] };
  if (!Array.isArray(rawProperties)) return { ok: false, error: 'properties must be an array' };

  const properties = [];
  const slugs = [];
  for (const p of rawProperties) {
    const name = p && typeof p.name === 'string' ? p.name.trim() : '';
    if (!name) return { ok: false, error: 'Every property needs a name' };
    const expr = typeof p.expr === 'string' ? p.expr.trim() : '';
    if (expr.length > MAX_FORMULA_LENGTH) return { ok: false, error: `"${name}" has too long a formula` };
    const value = Number(p.value);
    if (!expr && !Number.isFinite(value)) return { ok: false, error: `"${name}" needs a number or a formula` };
    const slug = slugifyPropertyName(name);
    if (slug === RESERVED_VARIABLE_NAME) {
      return { ok: false, error: `A property can't be named "${RESERVED_VARIABLE_NAME}"` };
    }
    if (slugs.includes(slug)) return { ok: false, error: `Property names must be unique ("${slug}" is used more than once)` };
    slugs.push(slug);
    properties.push(expr ? { name, value: null, expr } : { name, value });
  }

  const results = resolveProperties(properties);
  for (let i = 0; i < properties.length; i++) {
    if (results[i].error) return { ok: false, error: `"${properties[i].name}": ${results[i].error}` };
    properties[i].value = results[i].value;
  }
  return { ok: true, properties };
}

module.exports = { validateTakeoffProperties, slugifyPropertyName, RESERVED_VARIABLE_NAME };
