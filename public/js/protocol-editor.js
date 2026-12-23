/**
 * Protocol form: Quill rich-text editor.
 * Loaded only on protocols/form.ejs; Quill 1.3.x is loaded from CDN before it.
 */
(function () {
  'use strict';

  var TOOLBAR = [
    [{ header: [2, 3, false] }],
    ['bold', 'italic', 'underline'],
    [{ list: 'ordered' }, { list: 'bullet' }],
    ['clean'],
  ];

  var quillRu = new Quill('#editor-ru', {
    theme: 'snow',
    modules: { toolbar: TOOLBAR },
    placeholder: 'Содержание протокола (RU)…',
  });

  var quillEn = new Quill('#editor-en', {
    theme: 'snow',
    modules: { toolbar: TOOLBAR },
    placeholder: 'Protocol content (EN)…',
  });

  var initRu = document.getElementById('init-content-ru');
  var initEn = document.getElementById('init-content-en');
  if (initRu && initRu.textContent.trim()) {
    quillRu.clipboard.dangerouslyPasteHTML(initRu.textContent.trim());
  }
  if (initEn && initEn.textContent.trim()) {
    quillEn.clipboard.dangerouslyPasteHTML(initEn.textContent.trim());
  }

  document.querySelectorAll('.editor-tab-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var target = btn.dataset.tab;
      document.querySelectorAll('.editor-tab-btn').forEach(function (b) {
        b.classList.toggle('is-active', b.dataset.tab === target);
      });
      document.querySelectorAll('.editor-pane').forEach(function (p) {
        p.style.display = p.dataset.pane === target ? '' : 'none';
      });
    });
  });

  var form = document.getElementById('protocol-form');
  if (form) {
    form.addEventListener('submit', function () {
      document.getElementById('input-content-ru').value = quillRu.root.innerHTML;
      document.getElementById('input-content-en').value = quillEn.root.innerHTML;
    });
  }
}());
