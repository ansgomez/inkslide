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

  // The go in progress: { slide, count, target, started, inflight, sent, timer, root }.
  // bespoke shows the slide of a hash change asynchronously (after a view
  // transition) and may drop one that comes during a transition. So one hash
  // is in flight at a time: `inflight` is the slide whose hash was set (`sent`);
  // a go that comes meanwhile retargets, and its hash is set once the slide in
  // flight is shown or after RETRY_MS. A slide that does not come is asked for
  // again every RETRY_MS (the hash set again, or a hashchange if it is right);
  // the go gives up GIVE_UP_MS after it came. A step during a go moves its
  // target fragment instead of keying the slide being left.
  var nav = null;
  var RETRY_MS = 250;
  var GIVE_UP_MS = 2000;

  function go(slide, fragment) {
    var list = slides();
    if (slide < 1 || slide > list.length) return;
    var count = fragmentsOf(list[slide - 1]);
    var target = fragment === 'last' ? count : Math.max(0, Math.min(fragment, count));
    if (!nav) nav = { inflight: 0, sent: 0, timer: 0, root: list[0] };
    nav.slide = slide;
    nav.count = count;
    nav.target = target;
    nav.started = Date.now();
    tick();
  }

  /** Ask bespoke for slide `slide`: set its hash, or announce the hash again if it is set. */
  function request(slide, now) {
    nav.inflight = slide;
    nav.sent = now;
    var hash = '#' + slide;
    if (location.hash !== hash) location.hash = hash;
    else window.dispatchEvent(new HashChangeEvent('hashchange'));
  }

  function tick() {
    if (!nav) return;
    clearTimeout(nav.timer);
    if (!nav.root.isConnected) { nav = null; return; } // the slides are gone
    var c = current();
    var now = Date.now();
    if (now - nav.started > GIVE_UP_MS) { nav = null; return; }
    if (nav.inflight && c && c.slide === nav.inflight) nav.inflight = 0;
    if (!nav.inflight) {
      if (c && c.slide === nav.slide && location.hash === '#' + nav.slide) {
        var target = nav.target;
        nav = null;
        stepToFragment(target);
        return;
      }
      request(nav.slide, now);
    } else if (now - nav.sent >= RETRY_MS) {
      request(nav.slide, now);
    }
    nav.timer = setTimeout(tick, 25);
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
      var dir = d.dir === -1 ? -1 : 1;
      if (nav) nav.target = Math.max(0, Math.min(nav.count, nav.target + dir));
      else key(dir === -1 ? 'ArrowLeft' : 'ArrowRight');
    } else if (d.type === 'pause') {
      document.querySelectorAll('video, audio').forEach(function (m) { m.pause(); });
    }
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
