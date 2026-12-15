// Browser UI for "color by property" rules: the template modal's "Advanced
// colors" editor, and the locked/override color field on take-off items that
// carry a rule. The color math itself lives in takeoffColorRuleCore.js (shared
// with the server), loaded here for its side effect.
import '/js/takeoffColorRuleCore.js';

const core = globalThis.TakeoffColorRule;

export const parseColorRule = core.parse;

// Inline style for a list swatch: the whole scale for a rule template.
export function templateSwatchStyle(template) {
  const rule = core.parse(template.color_rule);
  if (template.random_color && !rule) {
    return 'background:conic-gradient(#e11d48,#f59e0b,#16a34a,#0ea5e9,#7c3aed,#e11d48);';
  }
  return `background:${rule ? core.cssScale(rule, '135deg') : template.color};`;
}

// The advanced-fields section changes through typing, selects and its own
// add/remove buttons - all of which can change what a rule computes. A removed
// row's button click still reaches the container.
function onPropertiesChanged(advancedRoot, handler) {
  for (const type of ['input', 'change', 'click']) advancedRoot.addEventListener(type, handler);
}

// Template modal. `manualColorField` is hidden while a rule is on, since the
// rule then decides the color.
export function setupColorRuleEditor(containerEl, { rule: initialRule, advanced, advancedRoot, manualColorField }) {
  const initial = core.parse(initialRule);
  const rule = { ...core.DEFAULTS, low: 0, high: 100, ...(initial || {}) };
  let enabled = !!initial;
  let expanded = enabled;
  let mode = rule.mode;

  const slider = (id, label, max, value) => `
    <div class="color-rule-slider">
      <span>${label}</span>
      <input type="range" id="${id}" min="0" max="${max}" step="1" value="${value}">
      <span class="color-rule-chip" id="${id}-chip"></span>
    </div>`;

  containerEl.innerHTML = `
    <button type="button" class="takeoff-advanced-toggle" id="cr-toggle"></button>
    <div id="cr-body">
      <label class="permission-option"><input type="checkbox" id="cr-enabled"><span><b>Color by property</b></span></label>
      <div id="cr-fields">
        <div class="color-rule-grid">
          <div class="field"><label>Property</label><select id="cr-property"></select></div>
          <div class="field"><label>Low value</label><input type="number" id="cr-low" step="any"></div>
          <div class="field"><label>High value</label><input type="number" id="cr-high" step="any"></div>
        </div>
        <div class="color-rule-modes">
          <button type="button" class="tool-btn" data-mode="shade">Shade</button>
          <button type="button" class="tool-btn" data-mode="spectrum">Spectrum</button>
          <button type="button" class="tool-btn" data-mode="two">Two colors</button>
        </div>
        <div data-panel="shade">
          <div class="color-rule-pick"><span>Base color</span><input type="color" id="cr-base"></div>
          <div class="color-rule-strip" id="cr-light-strip"></div>
          ${slider('cr-light-low', 'Low end', 90, rule.lightLow)}
          ${slider('cr-light-high', 'High end', 90, rule.lightHigh)}
        </div>
        <div data-panel="spectrum">
          <div class="color-rule-strip" id="cr-hue-strip"></div>
          ${slider('cr-hue-low', 'Low end', 360, rule.hueLow)}
          ${slider('cr-hue-high', 'High end', 360, rule.hueHigh)}
        </div>
        <div data-panel="two">
          <div class="color-rule-pick"><span>Low color</span><input type="color" id="cr-color-low"></div>
          <div class="color-rule-pick"><span>High color</span><input type="color" id="cr-color-high"></div>
        </div>
        <div class="color-rule-pick">
          <span>Steps</span>
          <select id="cr-steps">
            <option value="0">Smooth</option>
            <option value="4">4 bands</option>
            <option value="5">5 bands</option>
            <option value="6">6 bands</option>
          </select>
        </div>
        <div class="color-rule-strip color-rule-result" id="cr-result"></div>
        <div class="color-rule-ends muted"><span id="cr-end-low"></span><span id="cr-end-high"></span></div>
        <div class="color-rule-pick muted"><span class="takeoff-color-dot" id="cr-sample-dot"></span><span id="cr-sample"></span></div>
      </div>
      <p class="error" id="cr-error" style="display:none;"></p>
    </div>
  `;

  const $ = (id) => containerEl.querySelector(`#${id}`);
  $('cr-enabled').checked = enabled;
  $('cr-low').value = rule.low;
  $('cr-high').value = rule.high;
  $('cr-base').value = rule.baseColor;
  $('cr-color-low').value = rule.colorLow;
  $('cr-color-high').value = rule.colorHigh;
  $('cr-steps').value = String(rule.steps);
  const hueStops = Array.from({ length: 13 }, (_, i) => core.hslToHex(i * 30, core.SPECTRUM_SATURATION, core.SPECTRUM_LIGHTNESS));
  $('cr-hue-strip').style.background = `linear-gradient(to right, ${hueStops.join(', ')})`;

  const propertyNames = () => advanced.getValue().properties.map((p) => p.name).filter(Boolean);
  let selectedName = rule.property;
  let selectedIndex = -1;
  let lastCount = 0;

  // Keeps the same property selected while the user renames it above.
  function refreshPropertyOptions() {
    const names = propertyNames();
    const select = $('cr-property');
    let index = names.findIndex((n) => core.slug(n) === core.slug(selectedName));
    if (index < 0 && names.length === lastCount && selectedIndex >= 0) index = selectedIndex;
    if (index < 0 && !initial && names.length) index = 0;
    lastCount = names.length;
    select.innerHTML = '';
    if (!names.length) select.add(new Option('Add a property first', ''));
    else if (index < 0) select.add(new Option('Pick one...', ''));
    names.forEach((n) => select.add(new Option(n, n)));
    if (index >= 0) {
      selectedIndex = index;
      selectedName = names[index];
      select.value = selectedName;
    } else {
      select.value = '';
    }
  }

  function read() {
    return {
      property: $('cr-property').value,
      low: $('cr-low').value,
      high: $('cr-high').value,
      mode,
      steps: Number($('cr-steps').value),
      baseColor: $('cr-base').value,
      lightLow: Number($('cr-light-low').value),
      lightHigh: Number($('cr-light-high').value),
      hueLow: Number($('cr-hue-low').value),
      hueHigh: Number($('cr-hue-high').value),
      colorLow: $('cr-color-low').value,
      colorHigh: $('cr-color-high').value,
    };
  }

  function render() {
    $('cr-toggle').textContent = `${expanded ? '▾' : '▸'} Advanced colors${enabled && !expanded ? ' (on)' : ''}`;
    $('cr-body').style.display = expanded ? '' : 'none';
    $('cr-fields').style.display = enabled ? '' : 'none';
    if (manualColorField) manualColorField.style.display = enabled ? 'none' : '';
    containerEl.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
    containerEl.querySelectorAll('[data-panel]').forEach((p) => (p.style.display = p.dataset.panel === mode ? '' : 'none'));

    const live = read();
    const [h, s] = core.hexToHsl(live.baseColor);
    const lightStops = Array.from({ length: 10 }, (_, i) => core.hslToHex(h, s, i * 10));
    $('cr-light-strip').style.background = `linear-gradient(to right, ${lightStops.join(', ')})`;
    const flat = { ...live, steps: 0 };
    for (const [prefix, key] of [['cr-light', 'shade'], ['cr-hue', 'spectrum']]) {
      $(`${prefix}-low-chip`).style.background = core.colorAt({ ...flat, mode: key }, 0);
      $(`${prefix}-high-chip`).style.background = core.colorAt({ ...flat, mode: key }, 1);
    }
    $('cr-result').style.background = core.cssScale(live);
    $('cr-end-low').textContent = live.low;
    $('cr-end-high').textContent = live.high;

    const { properties } = advanced.getValue();
    const checked = core.validate(live);
    const color = checked.ok ? core.compute(checked.rule, properties) : null;
    const match = properties.find((p) => p.name === live.property);
    $('cr-sample-dot').style.background = color || 'transparent';
    $('cr-sample').textContent = color ? `This template's ${live.property} of ${match.value}` : '';
  }

  $('cr-toggle').addEventListener('click', () => {
    expanded = !expanded;
    render();
  });
  $('cr-enabled').addEventListener('change', (e) => {
    enabled = e.target.checked;
    refreshPropertyOptions();
    render();
  });
  $('cr-property').addEventListener('change', (e) => {
    selectedName = e.target.value;
    selectedIndex = propertyNames().indexOf(selectedName);
  });
  containerEl.querySelectorAll('[data-mode]').forEach((b) =>
    b.addEventListener('click', () => {
      mode = b.dataset.mode;
      render();
    })
  );
  containerEl.addEventListener('input', render);
  containerEl.addEventListener('change', render);
  onPropertiesChanged(advancedRoot, () => {
    refreshPropertyOptions();
    render();
  });
  refreshPropertyOptions();
  render();

  // null when the rule is off.
  function getValue() {
    if (!enabled) return null;
    const result = core.validate(read());
    return result.ok ? result.rule : null;
  }

  function validate() {
    const errorEl = $('cr-error');
    const result = enabled ? core.validate(read()) : { ok: true };
    errorEl.textContent = result.ok ? '' : result.error;
    errorEl.style.display = result.ok ? 'none' : 'block';
    if (!result.ok) {
      expanded = true;
      render();
    }
    return result;
  }

  // The color the template itself should carry, from its own property value.
  function currentColor() {
    const value = getValue();
    if (!value) return null;
    return core.compute(value, advanced.getValue().properties) || core.colorAt(value, 0.5);
  }

  return { getValue, validate, currentColor };
}

// Item create/edit modals. With no rule this does nothing and getRule() is
// undefined (so a PATCH leaves the stored value alone). With one, the color
// input is locked to the computed color until the user overrides it.
export function bindRuleColor({ colorInput, rule: rawRule, advanced, advancedRoot }) {
  const rule = core.parse(rawRule);
  if (!rule) return { getRule: () => undefined };
  let override = !!rule.override;

  const row = document.createElement('div');
  row.className = 'color-rule-lock';
  row.innerHTML = '<span class="muted"></span><button type="button"></button>';
  colorInput.insertAdjacentElement('afterend', row);
  const note = row.querySelector('span');
  const button = row.querySelector('button');

  function update() {
    const auto = core.compute(rule, advanced.getValue().properties);
    colorInput.disabled = !override && !!auto;
    if (override) {
      note.textContent = 'Color set by hand.';
      button.textContent = 'Return to auto';
      button.style.display = '';
    } else if (auto) {
      colorInput.value = auto;
      note.textContent = `Locked: automatic from ${rule.property}.`;
      button.textContent = 'Override';
      button.style.display = '';
    } else {
      note.textContent = `No "${rule.property}" property, so pick a color.`;
      button.style.display = 'none';
    }
  }

  button.addEventListener('click', () => {
    override = !override;
    update();
  });
  onPropertiesChanged(advancedRoot, update);
  update();

  return {
    getRule: () => {
      const { override: _ignored, ...base } = rule;
      return override ? { ...base, override: true } : base;
    },
  };
}
