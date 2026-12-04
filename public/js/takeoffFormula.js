// Browser face of the take-off formula engine (takeoffFormulaCore.js, shared
// with the server), plus the display helpers built on it.
import '/js/takeoffFormulaCore.js';

const core = globalThis.TakeoffFormula;
export const { evaluateFormula, normalizeFormula, slugifyPropertyName, resolveProperties, RESERVED_VARIABLE_NAME } = core;

// "[Width] x [Height] Footing" + [{name:"Width",value:2},{name:"Height",value:2.5}]
// -> "2 x 2.5 Footing". Matched against the property's display name (not
// its slug), case-insensitively, so it reads naturally when typing a name
// by hand. An unmatched bracket (typo, a removed property, or one that only
// exists once there's a take-off quantity) is left as literal text rather than
// silently disappearing - a wrong name is obvious, a name that's silently
// missing a chunk is not.
export function resolveTakeoffName(nameTemplate, properties) {
  if (!nameTemplate) return nameTemplate;
  return nameTemplate.replace(/\[([^\]]+)\]/g, (match, propName) => {
    const prop = (properties || []).find((p) => p.name && p.name.trim().toLowerCase() === propName.trim().toLowerCase());
    if (!prop || prop.value === null) return match;
    return String(prop.expr ? Number(Number(prop.value).toFixed(4)) : prop.value);
  });
}

export function parseTakeoffProperties(propertiesJson) {
  try {
    const parsed = typeof propertiesJson === 'string' ? JSON.parse(propertiesJson) : propertiesJson;
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    return [];
  }
}

// The single entry point everywhere a take-off total is displayed. Never
// throws - a malformed/missing formula just falls back to the raw quantity
// so a bad formula can never break the pane or the totals page.
export function computeTakeoffOutput(item, rawQuantity) {
  if (!item || !item.formula) return { value: rawQuantity, isOutput: false, label: null };
  const properties = parseTakeoffProperties(item.properties);
  const result = evaluateFormula(normalizeFormula(item.formula, properties), core.propertyVariables(properties, rawQuantity));
  if (!result.ok) return { value: rawQuantity, isOutput: false, label: null };
  return { value: result.value, isOutput: true, label: item.output_label || null };
}
