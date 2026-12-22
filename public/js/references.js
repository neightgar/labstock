/* References pages — CRUD without page reload */

const API = {
  location:     '/references/api/locations',
  manufacturer: '/references/api/manufacturers',
  supplier:     '/references/api/suppliers',
  itemtype:     '/references/api/item-types',
  unit:         '/references/api/units',
};

const feedback = document.getElementById('feedback');
const T = (function () {
  const el = document.getElementById('ref-i18n');
  return el ? JSON.parse(el.textContent) : {};
}());
const IS_EN = document.documentElement.lang === 'en';

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showFeedback(msg, isError = false) {
  if (!feedback) return;
  feedback.textContent = msg;
  feedback.classList.toggle('is-error', isError);
  feedback.hidden = false;
  clearTimeout(feedback._timer);
  feedback._timer = setTimeout(() => { feedback.hidden = true; }, 3000);
}

async function apiFetch(url, method, body) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Error');
  return data;
}

function val(id) {
  const el = document.getElementById(id);
  return el ? el.value.trim() : '';
}

function closeAdd(key) {
  const form = document.getElementById(`add-${key}`);
  const openBtn = document.querySelector(`[data-open-add="${key}"]`);
  if (form) form.hidden = true;
  if (openBtn) openBtn.hidden = false;
}

function addRow(listId, html) {
  const list = document.getElementById(listId);
  if (!list) return;
  const empty = list.querySelector('.empty-text');
  if (empty) empty.remove();
  list.insertAdjacentHTML('beforeend', html);
}

// ── Add forms ────────────────────────────────────────────

document.querySelectorAll('[data-open-add]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const key = btn.dataset.openAdd;
    const form = document.getElementById(`add-${key}`);
    if (form) form.hidden = false;
    btn.hidden = true;
  });
});

document.querySelectorAll('[data-cancel-add]').forEach((btn) => {
  btn.addEventListener('click', () => closeAdd(btn.dataset.cancelAdd));
});

document.querySelectorAll('[data-save-add]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const key = btn.dataset.saveAdd;

    try {
      if (key === 'manufacturer') {
        const name = val('mfr-name');
        if (!name) return showFeedback(T.enterName, true);
        const item = await apiFetch(API.manufacturer, 'POST', { name });
        addRow('manufacturers-list', buildManufacturerRow(item));
        document.getElementById('mfr-name').value = '';
      } else if (key === 'supplier') {
        const name = val('sup-name');
        if (!name) return showFeedback(T.enterName, true);
        const item = await apiFetch(API.supplier, 'POST', { name });
        addRow('suppliers-list', buildSupplierRow(item));
        document.getElementById('sup-name').value = '';
      } else if (key === 'itemtype') {
        const nameRu = val('itype-nameRu');
        const nameEn = val('itype-nameEn');
        const category = document.getElementById('itype-category').value;
        if (!nameRu || !nameEn) return showFeedback(T.fillAll, true);
        const item = await apiFetch(API.itemtype, 'POST', { nameRu, nameEn, category });
        addRow('item-types-list', buildItemTypeRow(item));
        document.getElementById('itype-nameRu').value = '';
        document.getElementById('itype-nameEn').value = '';
      } else if (key === 'unit') {
        const code = val('unit-code');
        const nameRu = val('unit-nameRu');
        const nameEn = val('unit-nameEn');
        const sortOrder = document.getElementById('unit-sortOrder').value;
        if (!code) return showFeedback(T.unitCodeRequired || T.enterName, true);
        if (!nameRu) return showFeedback(T.fillAll, true);
        const item = await apiFetch(API.unit, 'POST', { code, nameRu, nameEn, sortOrder });
        addRow('units-list', buildUnitRow(item));
        document.getElementById('unit-code').value = '';
        document.getElementById('unit-nameRu').value = '';
        document.getElementById('unit-nameEn').value = '';
      }

      closeAdd(key);
      showFeedback(T.added);
    } catch (e) {
      showFeedback(e.message, true);
    }
  });
});

// ── Row edit / delete (event delegation) ─────────────────

document.querySelectorAll('.ref-list').forEach((list) => {
  list.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-edit],[data-delete],[data-cancel-edit],[data-save-edit]');
    if (!btn) return;

    const row  = btn.closest('.ref-row');
    const view = row.querySelector('.ref-row-view');
    const edit = row.querySelector('.ref-row-edit');
    const id   = row.dataset.id;
    const type = row.dataset.type;

    if (btn.hasAttribute('data-edit')) {
      view.hidden = true;
      edit.hidden = false;
      return;
    }

    if (btn.hasAttribute('data-cancel-edit')) {
      view.hidden = false;
      edit.hidden = true;
      return;
    }

    if (btn.hasAttribute('data-save-edit')) {
      try {
        let body;
        let name;
        let alt = null;
        let badge = null;

        if (type === 'manufacturer' || type === 'supplier') {
          body = { name: edit.querySelector('.edit-name').value.trim() };
          if (!body.name) return showFeedback(T.enterName, true);
          name = body.name;
        } else if (type === 'itemtype') {
          body = {
            nameRu:   edit.querySelector('.edit-nameRu').value.trim(),
            nameEn:   edit.querySelector('.edit-nameEn').value.trim(),
            category: edit.querySelector('.edit-category').value,
          };
          if (!body.nameRu || !body.nameEn) return showFeedback(T.fillAll, true);
          name = IS_EN ? body.nameEn : body.nameRu;
          alt  = IS_EN ? body.nameRu : body.nameEn;
          badge = body.category === 'glassware' ? T.categoryGlassware : T.categoryConsumable;
        } else if (type === 'unit') {
          body = {
            code:      edit.querySelector('.edit-code').value.trim(),
            nameRu:    edit.querySelector('.edit-nameRu').value.trim(),
            nameEn:    edit.querySelector('.edit-nameEn').value.trim(),
            sortOrder: edit.querySelector('.edit-sortOrder').value,
          };
          if (!body.code) return showFeedback(T.unitCodeRequired || T.enterName, true);
          if (!body.nameRu) return showFeedback(T.fillAll, true);
          const saved = await apiFetch(`${API.unit}/${id}`, 'PUT', body);
          name = saved.code;
          alt  = `${saved.nameRu} / ${saved.nameEn}`;
          badge = String(saved.sortOrder);
          applyRow(view, name, alt, badge);
          view.hidden = false;
          edit.hidden = true;
          showFeedback(T.saved);
          return;
        }

        await apiFetch(`${API[type]}/${id}`, 'PUT', body);
        applyRow(view, name, alt, badge);
        view.hidden = false;
        edit.hidden = true;
        showFeedback(T.saved);
      } catch (err) {
        showFeedback(err.message, true);
      }
      return;
    }

    if (btn.hasAttribute('data-delete')) {
      if (!confirm(T.confirmDelete)) return;
      try {
        await apiFetch(`${API[type]}/${id}`, 'DELETE');
        row.remove();
        showFeedback(T.deleted);
      } catch (err) {
        showFeedback(err.message, true);
      }
    }
  });
});

function applyRow(view, name, alt, badge) {
  const nameEl = view.querySelector('.ref-name');
  if (nameEl && name != null) nameEl.textContent = name;

  const altEl = view.querySelector('.ref-name-alt');
  if (altEl && alt != null) altEl.textContent = alt;

  const badgeEl = view.querySelector('.ref-badge');
  if (badgeEl && badge != null) badgeEl.textContent = badge;
}

function editIcon() {
  return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>';
}

function deleteIcon() {
  return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>';
}

function rowActions() {
  return `<div class="ref-actions">
    <button type="button" class="med-action" data-edit>${editIcon()}</button>
    <button type="button" class="med-action danger" data-delete>${deleteIcon()}</button>
  </div>`;
}

function editActions() {
  return `<div class="ref-actions">
    <button type="button" class="btn btn-ghost btn-sm" data-cancel-edit>${esc(T.cancel || 'Cancel')}</button>
    <button type="button" class="btn btn-primary btn-sm" data-save-edit>${esc(T.save || 'Save')}</button>
  </div>`;
}

function buildSupplierRow(sup) {
  return `<div class="ref-row" data-id="${esc(sup.id)}" data-type="supplier">
    <div class="ref-row-view">
      <span class="ref-name">${esc(sup.name)}</span>
      ${rowActions()}
    </div>
    <div class="ref-row-edit" hidden>
      <input type="text" class="edit-name" value="${esc(sup.name)}">
      ${editActions()}
    </div>
  </div>`;
}

function buildManufacturerRow(mfr) {
  return `<div class="ref-row" data-id="${esc(mfr.id)}" data-type="manufacturer">
    <div class="ref-row-view">
      <span class="ref-name">${esc(mfr.name)}</span>
      ${rowActions()}
    </div>
    <div class="ref-row-edit" hidden>
      <input type="text" class="edit-name" value="${esc(mfr.name)}">
      ${editActions()}
    </div>
  </div>`;
}

function buildItemTypeRow(it) {
  const name = IS_EN ? it.nameEn : it.nameRu;
  const alt  = IS_EN ? it.nameRu : it.nameEn;
  const catLabel = it.category === 'glassware' ? T.categoryGlassware : T.categoryConsumable;
  return `<div class="ref-row" data-id="${esc(it.id)}" data-type="itemtype">
    <div class="ref-row-view">
      <span class="ref-name">${esc(name)}</span>
      <span class="ref-name-alt">${esc(alt)}</span>
      <span class="ref-badge">${esc(catLabel)}</span>
      ${rowActions()}
    </div>
    <div class="ref-row-edit" hidden>
      <input type="text" class="edit-nameRu" value="${esc(it.nameRu)}">
      <input type="text" class="edit-nameEn" value="${esc(it.nameEn)}">
      <select class="edit-category">
        <option value="consumable" ${it.category === 'consumable' ? 'selected' : ''}>${esc(T.categoryConsumable)}</option>
        <option value="glassware" ${it.category === 'glassware' ? 'selected' : ''}>${esc(T.categoryGlassware)}</option>
      </select>
      ${editActions()}
    </div>
  </div>`;
}

function buildUnitRow(u) {
  return `<div class="ref-row" data-id="${esc(u.id)}" data-type="unit">
    <div class="ref-row-view">
      <span class="ref-name">${esc(u.code)}</span>
      <span class="ref-name-alt">${esc(u.nameRu)} / ${esc(u.nameEn)}</span>
      <span class="ref-badge">${esc(u.sortOrder)}</span>
      ${rowActions()}
    </div>
    <div class="ref-row-edit" hidden>
      <input type="text" class="edit-code" maxlength="32" value="${esc(u.code)}">
      <input type="text" class="edit-nameRu" value="${esc(u.nameRu)}">
      <input type="text" class="edit-nameEn" value="${esc(u.nameEn)}">
      <input type="number" class="edit-sortOrder" step="1" value="${esc(u.sortOrder)}">
      ${editActions()}
    </div>
  </div>`;
}
