/* Inkslide deck helper: injected verbatim into a sandboxed Marp HTML deck.
 * Talks to the host with postMessage (protocol: src/deck/messages.ts).
 * Plain ES2020, no imports. */
(function () {
  'use strict';
  var TAG = 'inkslide-deck';
  var SLIDES = 'svg[data-marpit-svg]';
  // Static markup marks fragments data-marpit-fragment; bespoke sets
  // data-bespoke-marp-fragment (active|inactive) at runtime.
  var FRAG = '[data-marpit-fragment], [data-bespoke-marp-fragment]';

  function slides() { return Array.prototype.slice.call(document.querySelectorAll(SLIDES)); }
  function post(msg) { window.parent.postMessage(Object.assign({ tag: TAG }, msg), '*'); }

  function fragmentsOf(svg) { return svg.querySelectorAll(FRAG).length; }

  function current() {
    var list = slides();
    var i = -1;
    for (var k = 0; k < list.length; k++) {
      if (list[k].classList.contains('bespoke-marp-active')) { i = k; break; }
    }
    if (i < 0) return null;
    var shown = list[i].querySelectorAll('[data-bespoke-marp-fragment="active"]').length;
    return { slide: i + 1, fragment: shown };
  }

  function key(k) {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: k, code: k, bubbles: true, cancelable: true }));
  }

  function stepToFragment(target) {
    var cur = current();
    if (!cur) return;
    var diff = target - cur.fragment;
    for (var n = Math.abs(diff); n > 0; n--) key(diff > 0 ? 'ArrowRight' : 'ArrowLeft');
  }

  var pending = null;
  function cancelPending() { if (pending) { pending(); pending = null; } }

  function go(slide, fragment) {
    cancelPending();
    var list = slides();
    if (slide < 1 || slide > list.length) return;
    var count = fragmentsOf(list[slide - 1]);
    var target = fragment === 'last' ? count : Math.max(0, Math.min(fragment, count));
    var hash = '#' + slide;
    var timer = 0;
    var started = Date.now();
    var cancel = function () {
      clearTimeout(timer);
      window.removeEventListener('hashchange', attempt);
      if (pending === cancel) pending = null;
    };
    // bespoke handles the hash change asynchronously: wait (bounded) until it
    // is on the target slide, then step to the fragment.
    var attempt = function () {
      clearTimeout(timer);
      var c = current();
      if (c && c.slide === slide) { cancel(); if (target > 0) stepToFragment(target); return; }
      if (Date.now() - started > 1000) { cancel(); return; }
      timer = setTimeout(attempt, 25);
    };
    pending = cancel;
    window.addEventListener('hashchange', attempt);
    if (location.hash !== hash) location.hash = hash;
    attempt();
  }

  function init() {
    var list = slides();
    if (list.length === 0) return;

    var style = document.createElement('style');
    style.textContent = '.bespoke-marp-osc, [class^="ann-"], [class*=" ann-"] { display: none !important; }';
    (document.head || document.documentElement).appendChild(style);

    var vb = list[0].viewBox && list[0].viewBox.baseVal;
    var size = vb && vb.width > 0 && vb.height > 0 ? [vb.width, vb.height] : null;
    if (!size) {
      var p = (list[0].getAttribute('viewBox') || '').split(/[\s,]+/).map(Number);
      size = p.length === 4 && p[2] > 0 && p[3] > 0 ? [p[2], p[3]] : [1280, 720];
    }
    post({
      type: 'ready',
      slides: list.length,
      size: size,
      title: document.title || '',
      fragments: list.map(fragmentsOf),
    });

    var last = '';
    var report = function () {
      var c = current();
      if (!c) return;
      var s = c.slide + ':' + c.fragment;
      if (s === last) return;
      last = s;
      post({ type: 'at', slide: c.slide, fragment: c.fragment });
    };
    new MutationObserver(report).observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'data-bespoke-marp-fragment'],
    });
    report();
  }

  window.addEventListener('message', function (e) {
    if (e.source !== window.parent) return;
    var d = e.data;
    if (!d || d.tag !== TAG) return;
    if (d.type === 'go' && Number.isInteger(d.slide)) {
      go(d.slide, d.fragment === 'last' ? 'last' : Math.max(0, Number(d.fragment) | 0));
    } else if (d.type === 'step') {
      cancelPending();
      key(d.dir === -1 ? 'ArrowLeft' : 'ArrowRight');
    } else if (d.type === 'pause') {
      document.querySelectorAll('video, audio').forEach(function (m) { m.pause(); });
    }
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
