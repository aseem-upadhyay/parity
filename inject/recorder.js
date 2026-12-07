/* Runs in the page during "parity record" and "parity bind".
 * Draws the floating toolbar and reports what the tester does. Nothing here
 * exists during automated runs, and neither app is modified. */
(function () {
  if (window.top !== window || window.__parityRecorder) return;
  window.__parityRecorder = true;

  var state = { mode: 'off' };
  var host = null;
  var root = null;
  // Sticky headers and footers are where mobile pages keep their buttons, so the
  // toolbar starts in the middle of the screen, over content that scrolls.
  var POSITIONS = ['mid', 'top', 'bottom'];
  var pos = 'mid';
  try {
    var savedPos = sessionStorage.getItem('__parityPos');
    if (POSITIONS.indexOf(savedPos) >= 0) pos = savedPos;
  } catch (e) {}
  var formOpen = false;
  var noteOpen = false;

  function emit(payload) {
    try {
      return window.__parityEmit ? window.__parityEmit(payload) : Promise.resolve();
    } catch (e) {
      return Promise.resolve();
    }
  }

  // ---------- selectors ----------

  var TEST_ATTRS = ['data-testid', 'data-test-id', 'data-test', 'data-qa', 'data-cy'];

  function cssEscape(s) {
    return window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  function attrSel(name, value) {
    return '[' + name + '=' + JSON.stringify(String(value)) + ']';
  }

  function stableId(id) {
    return !!id && id.length < 40 && /^[A-Za-z][\w-]*$/.test(id) && !/\d{3,}/.test(id);
  }

  function unique(css) {
    try {
      return document.querySelectorAll(css).length === 1;
    } catch (e) {
      return false;
    }
  }

  function textOf(el) {
    return String(el.innerText || el.textContent || '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function cssPath(el) {
    var parts = [];
    var cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      var tag = cur.tagName.toLowerCase();
      if (stableId(cur.id) && unique('#' + cssEscape(cur.id))) {
        parts.unshift('#' + cssEscape(cur.id));
        break;
      }
      var seg = tag;
      var parent = cur.parentElement;
      if (parent) {
        var same = [];
        for (var i = 0; i < parent.children.length; i++) {
          if (parent.children[i].tagName === cur.tagName) same.push(parent.children[i]);
        }
        if (same.length > 1) seg += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')';
      }
      parts.unshift(seg);
      cur = parent;
    }
    return parts.join(' > ');
  }

  // noText: for a scrolling container, whose text is that of everything inside it.
  function selectorsFor(el, noText) {
    var out = [];
    var tag = el.tagName.toLowerCase();
    var i;
    var cur = el;
    for (var hops = 0; cur && cur.nodeType === 1 && hops < 4; hops++, cur = cur.parentElement) {
      for (i = 0; i < TEST_ATTRS.length; i++) {
        var tv = cur.getAttribute(TEST_ATTRS[i]);
        if (tv && unique(attrSel(TEST_ATTRS[i], tv))) out.push({ kind: 'testid', value: attrSel(TEST_ATTRS[i], tv) });
      }
      if (out.length) break;
    }
    if (stableId(el.id) && unique('#' + cssEscape(el.id))) out.push({ kind: 'id', value: '#' + cssEscape(el.id) });
    var attrs = ['aria-label', 'name', 'placeholder', 'title', 'alt'];
    for (i = 0; i < attrs.length; i++) {
      var av = el.getAttribute(attrs[i]);
      if (av && unique(tag + attrSel(attrs[i], av))) out.push({ kind: 'attr', value: tag + attrSel(attrs[i], av) });
    }
    var text = textOf(el);
    if (!noText && text && text.length <= 80 && tag !== 'input' && tag !== 'textarea' && tag !== 'select') {
      out.push({ kind: 'text', value: 'text=' + JSON.stringify(text) });
      out.push({ kind: 'text', value: tag + ':has-text(' + JSON.stringify(text) + ')' });
    }
    if (tag === 'a' && el.getAttribute('href')) {
      var href = el.getAttribute('href');
      if (unique('a' + attrSel('href', href))) out.push({ kind: 'href', value: 'a' + attrSel('href', href) });
    }
    out.push({ kind: 'css', value: cssPath(el) });
    return out;
  }

  function describe(el) {
    var tag = el.tagName.toLowerCase();
    var text = textOf(el).slice(0, 50);
    var name = text || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || el.id || tag;
    return '"' + name + '"';
  }

  function describeBox(el) {
    var cls = String(el.getAttribute('class') || '').trim().split(/\s+/)[0];
    return '"' + (el.getAttribute('aria-label') || el.id || el.tagName.toLowerCase() + (cls ? '.' + cls : '')) + '"';
  }

  /** The nearest element around el that scrolls its own content, or null when only the page does. */
  function scrollParent(el) {
    for (var cur = el; cur && cur.nodeType === 1 && cur !== document.documentElement; cur = cur.parentElement) {
      var cs = getComputedStyle(cur);
      var x = /auto|scroll/.test(cs.overflowX) && cur.scrollWidth > cur.clientWidth + 1;
      var y = /auto|scroll/.test(cs.overflowY) && cur.scrollHeight > cur.clientHeight + 1;
      if (x || y) return cur;
    }
    return null;
  }

  var INTERACTIVE ='a,button,input,select,textarea,label,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=radio],[onclick]';

  function actionTarget(el) {
    if (!el || el.nodeType !== 1) return null;
    return el.closest(INTERACTIVE) || el;
  }

  function inToolbar(e) {
    if (!host) return false;
    var p = e.composedPath ? e.composedPath() : [];
    return p.indexOf(host) >= 0;
  }

  // ---------- action capture ----------

  var fillEl = null;
  var lastTapAt = 0;
  var lastGestureAt = 0;
  var scrolling = [];

  function isTextField(el) {
    if (!el || el.nodeType !== 1) return false;
    var tag = el.tagName.toLowerCase();
    if (tag === 'textarea') return true;
    if (tag !== 'input') return false;
    var t = (el.getAttribute('type') || 'text').toLowerCase();
    return ['checkbox', 'radio', 'button', 'submit', 'file', 'range', 'color', 'image', 'reset'].indexOf(t) < 0;
  }

  function onClick(e) {
    if (inToolbar(e)) return;
    var el = actionTarget(e.target);
    if (!el) return;
    if (state.mode === 'bind' && state.picking) {
      e.preventDefault();
      e.stopImmediatePropagation();
      // For a scroll step the tester taps inside the scrolling area; the area itself is what is wanted.
      var box = state.pickScroll ? scrollParent(e.target) : null;
      if (box) emit({ kind: 'pick', selectors: selectorsFor(box, true), label: describeBox(box) });
      else emit({ kind: 'pick', selectors: selectorsFor(el), label: describe(el) });
      return;
    }
    if (state.mode !== 'recording') return;
    fillEl = null;
    lastTapAt = Date.now();
    emit({ kind: 'action', action: 'tap', label: 'tap ' + describe(el), selectors: selectorsFor(el), url: location.href });
  }

  function swallow(e) {
    if (state.mode === 'bind' && state.picking && !inToolbar(e)) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }

  function onInput(e) {
    if (state.mode !== 'recording' || inToolbar(e)) return;
    var el = e.target;
    if (!el || el.nodeType !== 1) return;
    var tag = el.tagName.toLowerCase();
    if (tag === 'select') return;
    if (!isTextField(el)) return;
    var secret = (el.getAttribute('type') || '').toLowerCase() === 'password';
    var value = secret ? '' : el.value;
    if (fillEl === el) {
      emit({ kind: 'action-update', value: value });
      return;
    }
    fillEl = el;
    emit({
      kind: 'action',
      action: 'fill',
      label: 'type into ' + describe(el),
      selectors: selectorsFor(el),
      value: value,
      secret: secret,
      url: location.href,
    });
  }

  function onChange(e) {
    if (state.mode !== 'recording' || inToolbar(e)) return;
    var el = e.target;
    if (!el || el.nodeType !== 1 || el.tagName.toLowerCase() !== 'select') return;
    fillEl = null;
    emit({
      kind: 'action',
      action: 'select',
      label: 'choose "' + el.value + '" in ' + describe(el),
      selectors: selectorsFor(el),
      value: el.value,
      url: location.href,
    });
  }

  function onKeyDown(e) {
    if (state.mode !== 'recording' || inToolbar(e) || e.key !== 'Enter') return;
    var el = e.target;
    if (!isTextField(el)) return;
    fillEl = null;
    emit({ kind: 'action', action: 'press', label: 'press Enter in ' + describe(el), selectors: selectorsFor(el), value: 'Enter', url: location.href });
  }

  function onGesture(e) {
    if (!inToolbar(e)) lastGestureAt = Date.now();
  }

  // One step per scroll, reported once it comes to rest. The page and each
  // scrolling container (a carousel, a list inside a sheet) are tracked apart.
  function onScroll(e) {
    if (state.mode !== 'recording' || inToolbar(e)) return;
    var t = e.target;
    var box = t && t.nodeType === 1 && t !== document.documentElement ? t : null;
    var entry = null;
    for (var i = 0; i < scrolling.length; i++) if (scrolling[i].box === box) entry = scrolling[i];
    if (!entry) {
      // Pages move their own carousels on a timer. A container counts only when the tester has just touched the screen.
      if (box && Date.now() - lastGestureAt > 1000) return;
      entry = { box: box, timer: null };
      scrolling.push(entry);
    }
    clearTimeout(entry.timer);
    entry.timer = setTimeout(function () {
      scrolling.splice(scrolling.indexOf(entry), 1);
      if (!box) {
        var top = Math.round(window.scrollY);
        emit({ kind: 'action', action: 'scroll', label: 'scroll to ' + top, value: String(top), url: location.href });
      } else if (box.isConnected) {
        var at = Math.round(box.scrollLeft) + ',' + Math.round(box.scrollTop);
        emit({ kind: 'action', action: 'scroll', label: 'scroll ' + describeBox(box) + ' to ' + at, value: at, selectors: selectorsFor(box, true), url: location.href });
      }
    }, 400);
  }

  function onPopState() {
    if (state.mode !== 'recording') return;
    // An in-app back button is already recorded as a tap.
    if (Date.now() - lastTapAt < 1000) return;
    emit({ kind: 'action', action: 'back', label: 'go back', url: location.href });
  }

  window.addEventListener('click', onClick, true);
  ['pointerdown', 'mousedown', 'mouseup', 'pointerup', 'touchstart', 'touchend'].forEach(function (t) {
    window.addEventListener(t, swallow, true);
  });
  window.addEventListener('input', onInput, true);
  window.addEventListener('change', onChange, true);
  window.addEventListener('keydown', onKeyDown, true);
  ['touchstart', 'touchmove', 'wheel', 'pointerdown', 'keydown'].forEach(function (t) {
    window.addEventListener(t, onGesture, { capture: true, passive: true });
  });
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('popstate', onPopState, true);

  // ---------- toolbar ----------

  var CSS_TEXT =
    ':host{all:initial}' +
    '.bar{position:fixed;left:8px;right:8px;z-index:2147483647;font:13px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;' +
    'background:#14171c;color:#f2f4f7;border-radius:12px;padding:8px 10px;box-shadow:0 6px 24px rgba(0,0,0,.35);display:flex;flex-wrap:wrap;gap:8px;align-items:center}' +
    '.bar.bottom{bottom:8px}.bar.top{top:8px}.bar.mid{top:50%;transform:translateY(-50%)}' +
    '.bar.compact{left:auto;right:6px;flex-direction:column;flex-wrap:nowrap;gap:6px;padding:8px 6px;opacity:.94;text-align:center}' +
    '.bar.compact .grow{flex:0 0 auto;white-space:normal;font-size:11px;line-height:1.3}.bar.compact button{padding:7px 9px}' +
    '.grow{flex:1 1 120px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
    '.wrap{white-space:normal}' +
    'button{font:inherit;border:0;border-radius:8px;padding:7px 10px;background:#2b313a;color:#f2f4f7;cursor:pointer}' +
    'button.primary{background:#e5484d;color:#fff}button.go{background:#2f9e6b;color:#fff}' +
    'input[type=text]{font:inherit;flex:1 1 100%;box-sizing:border-box;border:1px solid #3a424e;border-radius:8px;padding:7px 9px;background:#0d0f13;color:#f2f4f7}' +
    'label{display:flex;gap:6px;align-items:center;flex:1 1 100%;color:#c3c9d2}' +
    '.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#e5484d;margin-right:6px}' +
    '.muted{color:#9aa3af}';

  function el(tag, attrs, text) {
    var n = document.createElement(tag);
    for (var k in attrs || {}) {
      if (k === 'class') n.className = attrs[k];
      else n.setAttribute(k, attrs[k]);
    }
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function button(label, id, cls, onClick) {
    var b = el('button', { id: id, class: cls || '', type: 'button' }, label);
    b.addEventListener('click', onClick);
    return b;
  }

  function ensureHost() {
    if (host && host.isConnected) return;
    host = document.createElement('div');
    host.id = '__parity_toolbar';
    root = host.attachShadow({ mode: 'open' });
    (document.body || document.documentElement).appendChild(host);
  }

  function render() {
    if (state.mode === 'off') {
      if (host && host.isConnected) host.remove();
      return;
    }
    if (!document.body) return;
    ensureHost();
    root.textContent = '';
    root.appendChild(el('style', {}, CSS_TEXT));
    var compact = state.mode === 'recording' && !noteOpen;
    var bar = el('div', { class: 'bar ' + pos + (compact ? ' compact' : '') });
    var move = button('↕', 'move', '', function () {
      pos = POSITIONS[(POSITIONS.indexOf(pos) + 1) % POSITIONS.length];
      try {
        sessionStorage.setItem('__parityPos', pos);
      } catch (e) {}
      render();
    });
    move.setAttribute('title', 'Move the toolbar');

    if (state.mode === 'idle') {
      if (!formOpen) {
        bar.appendChild(el('span', { class: 'grow muted' }, state.message || 'Go to the page where the test starts.'));
        bar.appendChild(
          button('● New case', 'new', 'primary', function () {
            formOpen = true;
            render();
          }),
        );
      } else {
        var name = el('input', { id: 'name', type: 'text', placeholder: 'Test case name' });
        var lab = el('label', {});
        var chk = el('input', { id: 'state', type: 'checkbox' });
        lab.appendChild(chk);
        lab.appendChild(el('span', {}, 'Changes backend data (submits a form, saves an item, logs in)'));
        bar.appendChild(name);
        bar.appendChild(lab);
        bar.appendChild(el('span', { class: 'grow muted' }, 'The page reloads when recording starts.'));
        bar.appendChild(
          button('Cancel', 'cancel', '', function () {
            formOpen = false;
            render();
          }),
        );
        bar.appendChild(
          button('Start', 'start', 'go', function () {
            var v = name.value.trim();
            if (!v) {
              name.focus();
              return;
            }
            formOpen = false;
            emit({ kind: 'toolbar', cmd: 'start', name: v, stateChanging: chk.checked });
          }),
        );
        setTimeout(function () {
          name.focus();
        }, 0);
      }
    } else if (state.mode === 'recording') {
      if (noteOpen) {
        var note = el('input', { id: 'note', type: 'text', placeholder: 'Note for this case' });
        bar.appendChild(note);
        bar.appendChild(
          button('Cancel', 'note-cancel', '', function () {
            noteOpen = false;
            render();
          }),
        );
        bar.appendChild(
          button('Save note', 'note-save', 'go', function () {
            var v = note.value.trim();
            noteOpen = false;
            if (v) emit({ kind: 'toolbar', cmd: 'note', text: v });
            render();
          }),
        );
      } else {
        var status = el('span', { class: 'grow' });
        status.setAttribute('title', 'Recording ' + (state.caseName || ''));
        status.appendChild(el('span', { class: 'dot' }));
        status.appendChild(document.createTextNode('REC'));
        status.appendChild(el('br'));
        status.appendChild(document.createTextNode((state.steps || 0) + ' steps'));
        status.appendChild(el('br'));
        status.appendChild(document.createTextNode((state.events || 0) + ' events'));
        bar.appendChild(status);
        var stopBtn = button('■ Stop', 'stop', 'primary', function () {
          emit({ kind: 'toolbar', cmd: 'stop' });
        });
        bar.appendChild(stopBtn);
        var noteBtn = button('Note', 'note-open', '', function () {
          noteOpen = true;
          render();
        });
        bar.appendChild(noteBtn);
      }
    } else if (state.mode === 'bind') {
      bar.appendChild(el('span', { class: 'grow wrap' }, state.message || 'Replaying…'));
      if (state.picking) {
        bar.appendChild(
          button('Skip step', 'skip', '', function () {
            emit({ kind: 'pick', skip: true });
          }),
        );
      }
    } else {
      bar.appendChild(el('span', { class: 'grow wrap' }, state.message || ''));
    }
    bar.appendChild(move);
    root.appendChild(bar);
  }

  window.__parityRender = function (next) {
    var prev = state;
    state = next || { mode: 'off' };
    // Do not wipe a field the tester is typing in just because a counter changed.
    if ((noteOpen || formOpen) && prev.mode === state.mode && host && host.isConnected) return;
    render();
  };

  // Some apps replace the whole body when they start up, which removes the toolbar.
  setInterval(function () {
    if (state.mode !== 'off' && (!host || !host.isConnected)) render();
  }, 1000);

  function boot() {
    Promise.resolve(emit({ kind: 'state' })).then(function (s) {
      if (s) window.__parityRender(s);
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
