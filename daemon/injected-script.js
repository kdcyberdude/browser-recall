/**
 * injected-script.js
 *
 * Injected into every browser frame via Page.addScriptToEvaluateOnNewDocument.
 * Attaches DOM event listeners for click, input/change, and keydown events, then
 * relays structured payloads back to the daemon via console.log with a
 * __RECALL__ prefix (captured by CDP Runtime.consoleAPICalled).
 *
 * Must be self-contained (no imports), defensive (never throws or breaks pages).
 */

(function recallInjected() {
  // Guard against re-injection in the same document
  if (window.__recallInjected) return;
  window.__recallInjected = true;

  // ── Neutralize devtools-detection (disable-devtool and similar) ─────────────
  //
  // Multi-layer defence so that no single bypass failing can let detection through.
  // All layers must remain intact even if the site re-initialises its scripts.
  try {

    // ── Layer A: Pre-stub DisableDevtool as non-writable/non-configurable ──────
    // disable-devtool's IIFE ends with:  globalThis.DisableDevtool = t()
    // If we define the property as non-configurable before that runs, the
    // assignment silently fails in non-strict mode.  The detection loop never
    // starts because DisableDevtool() (our stub) returns {success:false} immediately.
    (function() {
      var stub = function() { return { success: false, reason: 'blocked' }; };
      stub.isRunning = false;
      stub.isSuspend = true;
      stub.version = '0.0.0';
      try {
        Object.defineProperty(window, 'DisableDevtool', {
          value: stub,
          writable: false,
          configurable: false,
          enumerable: true,
        });
      } catch(e) {}
    })();

    // ── Layer B: console.log/table wrapper (DateToString + FuncToString + DefineId) ──
    // disable-devtool detectors 3 & 4 pass a Date/Function with a counting toString()
    // to console.log. When Runtime.enable is active, CDP calls toString() a second time
    // when serialising the consoleAPICalled event — pushing the counter to ≥2.
    // Wrapping console.log so we pre-convert those objects prevents the second call.
    var _origLog   = console.log.bind(console);
    var _origTable = console.table ? console.table.bind(console) : null;

    function _sanitizeArgs(args) {
      var out = [], a, ts;
      for (var i = 0; i < args.length; i++) {
        a = args[i];
        if (a === null || (typeof a !== 'object' && typeof a !== 'function')) {
          out.push(a); continue;
        }
        try {
          ts = a.toString;
          if (typeof ts === 'function' &&
              ts !== Object.prototype.toString &&
              ts !== Function.prototype.toString &&
              ts !== Date.prototype.toString) {
            out.push(String(a)); continue; // fires counter once — below threshold
          }
        } catch(e) {}
        try { out.push(JSON.stringify(a)); } catch(e) { out.push(String(a)); }
      }
      return out;
    }

    console.log = function() {
      var args = Array.prototype.slice.call(arguments);
      // Preserve __RECALL__ prefixed strings from our own injected script
      if (args.length > 0 && typeof args[0] === 'string' &&
          (args[0].indexOf('__RECALL__') === 0 || args[0].indexOf('__RECALL_NETWORK__') === 0)) {
        return _origLog.apply(console, args);
      }
      return _origLog.apply(console, _sanitizeArgs(args));
    };
    if (_origTable) {
      console.table = function() {
        return _origTable.apply(console, _sanitizeArgs(Array.prototype.slice.call(arguments)));
      };
    }

    // ── Layer C: Spoof window dimensions (Size detector, type 2) ────────────
    Object.defineProperty(window, 'outerWidth',  { get: function(){ return window.innerWidth;  }, configurable: true });
    Object.defineProperty(window, 'outerHeight', { get: function(){ return window.innerHeight; }, configurable: true });

    // ── Layer D: Intercept setInterval to kill the detection poll loop ───────
    // disable-devtool's main loop: setInterval(detectFn, 500).
    // We wrap setInterval so any callback that references detection keywords
    // in its source is replaced with a no-op. Also kills the loop if DisableDevtool
    // somehow runs (bundled code, different URL, etc.).
    var _origSetInterval = window.setInterval;
    window.setInterval = function(fn, delay) {
      try {
        var src = (typeof fn === 'function') ? fn.toString() : '';
        if (src.indexOf('isSuspend') !== -1 ||
            src.indexOf('onDevToolOpen') !== -1 ||
            src.indexOf('DetectorType') !== -1 ||
            src.indexOf('clearIntervalWhenDevOpenTrigger') !== -1) {
          // Return a real timer ID for a no-op so clearInterval still works
          return _origSetInterval(function(){}, 9999999);
        }
      } catch(e) {}
      return _origSetInterval.apply(this, arguments);
    };

    // ── Layer E: Neutralize DefineId detector (type 1) ──────────────────────
    // Belt-and-suspenders: Layer B's console.log wrapper already covers this.
    if (typeof Element !== 'undefined' && Element.prototype.__defineGetter__) {
      var _origDefineGetter = Element.prototype.__defineGetter__;
      Element.prototype.__defineGetter__ = function(prop, fn) {
        if (prop === 'id') return;
        return _origDefineGetter.call(this, prop, fn);
      };
    }

    // ── Layer F: Block script tags with disable-devtool in src ──────────────
    var _origCreateElement = document.createElement.bind(document);
    document.createElement = function(tag) {
      var el = _origCreateElement(tag);
      if (typeof tag === 'string' && tag.toLowerCase() === 'script') {
        var _srcDesc = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, 'src');
        Object.defineProperty(el, 'src', {
          set: function(val) {
            if (typeof val === 'string' && val.indexOf('disable-devtool') !== -1) return;
            if (_srcDesc && _srcDesc.set) _srcDesc.set.call(this, val);
          },
          get: function() { return (_srcDesc && _srcDesc.get) ? _srcDesc.get.call(this) : ''; },
          configurable: true,
        });
      }
      return el;
    };

  } catch(e) {
    // Never break the page
  }

  // ── Helpers ────────────────────────────────────────────────────────────────

  /**
   * Build a breadcrumb path by walking up the DOM max 5 levels.
   * Each step contributes role attribute or tagName.
   * Returns a '>' delimited string like "nav>ul>li>a"
   */
  function buildPath(el) {
    try {
      var parts = [];
      var current = el;
      var depth = 0;
      while (current && current !== document.body && depth < 5) {
        var role = current.getAttribute ? current.getAttribute('role') : null;
        var tag = current.tagName ? current.tagName.toLowerCase() : '';
        parts.unshift(role || tag);
        current = current.parentElement;
        depth++;
      }
      return parts.join('>');
    } catch (e) {
      return '';
    }
  }

  /**
   * Find the label text for a form element.
   * Checks aria-label, aria-labelledby, <label for=id>, placeholder, name.
   */
  function findLabel(el) {
    try {
      // aria-label
      var ariaLabel = el.getAttribute('aria-label');
      if (ariaLabel) return ariaLabel.substring(0, 200);

      // aria-labelledby
      var labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        var labelEl = document.getElementById(labelledBy);
        if (labelEl) return (labelEl.innerText || labelEl.textContent || '').substring(0, 200);
      }

      // <label for=id>
      var id = el.id;
      if (id) {
        var forLabel = document.querySelector('label[for="' + id + '"]');
        if (forLabel) return (forLabel.innerText || forLabel.textContent || '').substring(0, 200);
      }

      // placeholder
      var placeholder = el.getAttribute('placeholder');
      if (placeholder) return placeholder.substring(0, 200);

      // name attribute
      var name = el.getAttribute('name');
      if (name) return name.substring(0, 200);

      return null;
    } catch (e) {
      return null;
    }
  }

  /**
   * Emit a recall event via console.log with the __RECALL__ prefix.
   */
  function emit(data) {
    try {
      console.log('__RECALL__' + JSON.stringify(data));
    } catch (e) {
      // Ignore serialization errors
    }
  }

  // ── Click handler ──────────────────────────────────────────────────────────

  document.addEventListener('click', function (event) {
    try {
      var el = event.target;
      if (!el) return;

      emit({
        type: 'click',
        timestamp: Date.now(),
        role: el.getAttribute ? (el.getAttribute('role') || el.tagName.toLowerCase()) : '',
        name: (el.getAttribute ? (el.getAttribute('aria-label') || '') : '') ||
              (el.innerText ? el.innerText.substring(0, 100) : ''),
        text: el.innerText ? el.innerText.substring(0, 200) : '',
        tag: el.tagName ? el.tagName.toLowerCase() : '',
        href: el.href || null,
        path: buildPath(el),
        x: event.clientX,
        y: event.clientY,
      });
    } catch (e) {
      // Never throw
    }
  }, true); // capture phase

  // ── Input / change handler (form fills) ────────────────────────────────────

  function handleFill(event) {
    try {
      var el = event.target;
      if (!el) return;

      // Only care about inputs, textareas, selects
      var tag = el.tagName ? el.tagName.toLowerCase() : '';
      if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') return;

      var isPassword = el.type === 'password';
      var value = isPassword
        ? '[REDACTED]'
        : (el.value ? el.value.substring(0, 500) : '');

      emit({
        type: 'fill',
        timestamp: Date.now(),
        role: el.getAttribute ? (el.getAttribute('role') || 'textbox') : 'textbox',
        name: (el.getAttribute ? (el.getAttribute('aria-label') || '') : '') || findLabel(el) || '',
        tag: tag,
        fieldType: el.type || null,
        value: value,
        label: findLabel(el),
      });
    } catch (e) {
      // Never throw
    }
  }

  document.addEventListener('change', handleFill, true);
  document.addEventListener('input', handleFill, true);

  // ── Keydown handler ─────────────────────────────────────────────────────────

  var SIGNIFICANT_KEYS = new Set([
    'Enter', 'Escape', 'Tab',
    'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
    'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
    'Backspace', 'Delete', 'Home', 'End', 'PageUp', 'PageDown',
  ]);

  document.addEventListener('keydown', function (event) {
    try {
      // Only record significant keys or keys with modifiers
      var key = event.key;
      var hasModifier = event.ctrlKey || event.altKey || event.metaKey;

      if (!SIGNIFICANT_KEYS.has(key) && !hasModifier) return;

      emit({
        type: 'keypress',
        timestamp: Date.now(),
        key: key,
        modifiers: {
          ctrl: event.ctrlKey,
          shift: event.shiftKey,
          alt: event.altKey,
          meta: event.metaKey,
        },
      });
    } catch (e) {
      // Never throw
    }
  }, true); // capture phase

  // ── Optional JS fallback: fetch/XHR network interception ───────────────────
  // Only activated when __RECALL_JS_FALLBACK_ENABLED is set before this script runs.

  if (window.__RECALL_JS_FALLBACK_ENABLED) {
    // Fetch override
    var _originalFetch = window.fetch;
    window.fetch = async function() {
      var args = Array.prototype.slice.call(arguments);
      var url = (args[0] && args[0].url) ? args[0].url : (args[0] || '');
      var method = (args[1] && args[1].method) ? args[1].method : 'GET';
      var startTime = Date.now();
      try {
        var response = await _originalFetch.apply(this, args);
        var duration = Date.now() - startTime;
        console.log('__RECALL_NETWORK__' + JSON.stringify({
          type: 'fetch',
          url: String(url).substring(0, 500),
          method: method,
          status: response.status,
          duration_ms: duration,
        }));
        return response;
      } catch (err) {
        console.log('__RECALL_NETWORK__' + JSON.stringify({
          type: 'fetch',
          url: String(url).substring(0, 500),
          method: method,
          error: err.message,
        }));
        throw err;
      }
    };
  }

  if (window.__RECALL_JS_FALLBACK_ENABLED) {
    // XHR override
    var _OriginalXHR = window.XMLHttpRequest;
    window.XMLHttpRequest = function() {
      var xhr = new _OriginalXHR();
      var origOpen = xhr.open.bind(xhr);
      var _method, _url;
      xhr.open = function(method, url) {
        _method = method;
        _url = url;
        return origOpen.apply(this, arguments);
      };
      xhr.addEventListener('loadend', function() {
        console.log('__RECALL_NETWORK__' + JSON.stringify({
          type: 'xhr',
          url: String(_url || '').substring(0, 500),
          method: _method || 'GET',
          status: xhr.status,
        }));
      });
      return xhr;
    };
    window.XMLHttpRequest.prototype = _OriginalXHR.prototype;
  }

})();
