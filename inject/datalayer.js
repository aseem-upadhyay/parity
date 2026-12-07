/* Runs in the page before any app code. Reports every call made to a vendor's
 * data layer or queue (dataLayer.push, fbq(...), Moengage.track_event(...)).
 * __PARITY_HOOKS__ is prepended by the harness: [{vendor, global, kind, methods}] */
(function () {
  if (window.top !== window || window.__parityTap) return;
  window.__parityTap = true;

  function emit(payload) {
    try {
      if (window.__parityEmit) window.__parityEmit(payload);
    } catch (e) {}
  }

  function ser(v, depth, seen) {
    if (v === null || v === undefined) return null;
    var t = typeof v;
    if (t === 'string' || t === 'boolean') return v;
    if (t === 'number') return isFinite(v) ? v : String(v);
    if (t === 'bigint') return String(v);
    if (t === 'function') return '[function]';
    if (t === 'symbol') return '[symbol]';
    if (depth > 10) return '[too deep]';
    if (v instanceof Date) return v.toISOString();
    if (typeof Node !== 'undefined' && v instanceof Node) return '[element ' + String(v.nodeName || '').toLowerCase() + ']';
    if (v === window) return '[window]';
    if (seen.indexOf(v) >= 0) return '[circular]';
    seen.push(v);
    var out, i;
    var tag = Object.prototype.toString.call(v);
    if (Array.isArray(v) || tag === '[object Arguments]') {
      out = [];
      for (i = 0; i < v.length; i++) out.push(ser(v[i], depth + 1, seen));
    } else {
      out = {};
      var keys;
      try {
        keys = Object.keys(v);
      } catch (e) {
        keys = [];
      }
      for (i = 0; i < keys.length; i++) {
        var val;
        try {
          val = v[keys[i]];
        } catch (e) {
          val = '[unreadable]';
        }
        if (val !== undefined) out[keys[i]] = ser(val, depth + 1, seen);
      }
    }
    seen.pop();
    return out;
  }

  function origin() {
    var stack = String(new Error().stack || '').split('\n');
    for (var i = 1; i < stack.length; i++) {
      var m = /(https?:\/\/[^\s)]+)/.exec(stack[i]);
      if (m) return m[1];
    }
    return undefined;
  }

  function record(hook, method, args) {
    emit({
      kind: 'datalayer',
      vendor: hook.vendor,
      global: hook.global,
      hookKind: hook.kind,
      method: method,
      args: ser(Array.prototype.slice.call(args), 0, []),
      ts: Date.now(),
      origin: origin(),
    });
  }

  function sameArgs(a, b) {
    if (!a || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  // Wrap .push on a queue. Libraries such as GTM later replace .push with their own
  // function that calls the one they found, so the wrapper has to stay outermost
  // without logging the same call twice.
  function wrapPush(hook, target) {
    if (!target || (typeof target !== 'object' && typeof target !== 'function')) return target;
    if (target.__parityWrapped || typeof target.push !== 'function') return target;
    var raw = target.push;
    var assigned = null;
    var active = [];
    // Some tags decide whether they have already taken a queue over by looking at its push:
    // the built-in one has no "prototype", a replacement written as a function does (RTB House
    // tests exactly that). The wrapper therefore looks like the built-in push until the tag
    // assigns its own, and like that one afterwards. Without this the tag sees a queue it thinks
    // it already owns and never sends anything.
    var outer = {
      push() {
        var args = Array.prototype.slice.call(arguments);
        if (active.length && sameArgs(active[active.length - 1], args)) return raw.apply(this, arguments);
        record(hook, 'push', arguments);
        if (!assigned) return raw.apply(this, arguments);
        active.push(args);
        try {
          return assigned.apply(this, arguments);
        } finally {
          active.pop();
        }
      },
    }.push;
    try {
      Object.defineProperty(outer, 'prototype', {
        configurable: true,
        get: function () {
          return assigned ? assigned.prototype : undefined;
        },
      });
    } catch (e) {}
    try {
      Object.defineProperty(target, '__parityWrapped', { value: true, enumerable: false });
      Object.defineProperty(target, 'push', {
        configurable: true,
        enumerable: false,
        get: function () {
          return outer;
        },
        set: function (fn) {
          if (typeof fn === 'function' && fn !== outer) assigned = fn;
        },
      });
    } catch (e) {}
    if (Array.isArray(target) && target.length) {
      for (var i = 0; i < target.length; i++) record(hook, 'push', [target[i]]);
    }
    return target;
  }

  function wrapFunction(hook, fn) {
    if (typeof fn !== 'function' || fn.__parityProxy) return fn;
    return new Proxy(fn, {
      apply: function (t, thisArg, args) {
        record(hook, 'call', args);
        return Reflect.apply(t, thisArg, args);
      },
      get: function (t, k) {
        if (k === '__parityProxy') return true;
        return Reflect.get(t, k);
      },
    });
  }

  function wrapObject(hook, obj) {
    if (!obj || (typeof obj !== 'object' && typeof obj !== 'function') || obj.__parityProxy) return obj;
    var methods = hook.methods || [];
    var cache = {};
    return new Proxy(obj, {
      get: function (t, k) {
        if (k === '__parityProxy') return true;
        var v = Reflect.get(t, k);
        if (typeof v !== 'function' || methods.indexOf(k) < 0) return v;
        if (!cache[k] || cache[k].src !== v) {
          cache[k] = {
            src: v,
            fn: function () {
              record(hook, String(k), arguments);
              return v.apply(t, arguments);
            },
          };
        }
        return cache[k].fn;
      },
    });
  }

  function wrap(hook, v) {
    if (hook.kind === 'array') return wrapPush(hook, v);
    if (hook.kind === 'function') return wrapFunction(hook, v);
    return wrapObject(hook, v);
  }

  var hooks = typeof __PARITY_HOOKS__ !== 'undefined' ? __PARITY_HOOKS__ : [];
  hooks.forEach(function (hook) {
    var current = wrap(hook, window[hook.global]);
    try {
      Object.defineProperty(window, hook.global, {
        configurable: true,
        enumerable: true,
        get: function () {
          return current;
        },
        set: function (v) {
          current = wrap(hook, v);
        },
      });
    } catch (e) {}
  });
})();
