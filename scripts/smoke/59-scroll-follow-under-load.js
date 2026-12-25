#!/usr/bin/env node
// Regression (bug-7): a pane following the tail must not unpin a few lines
// above the bottom (86%, 97%, 99%) when the box is busy.
//
// Under load the stored offset lags the content: output lands between frames,
// and a Claude full repaint puts the pane in output reflow, which freezes the
// offset at the stable height. Two places judged "at bottom" by that stale
// geometry alone and turned followTail off:
//   - cacheScrollPositions() before a resize (zoom, focus cycle while zoomed)
//   - scrollPane() when scrolling down into the reflow-height clamp
//
// Pure/fast: the real Compositor methods with stubs.

const path = require('path');
const mod = require(path.join(__dirname, '..', '..', 'src', 'core', 'Compositor'));
const Compositor = mod.Compositor || mod;

let failed = 0;
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} - ${msg}`);
  if (!cond) failed++;
};

function make({ contentHeight, paneHeight, scrollY, follow, stable, reflowing }) {
  const c = Object.create(Compositor.prototype);
  const pane = { id: 'p1', agentId: 'a1', bounds: { height: paneHeight } };
  c.scrollOffsets = new Map([['p1', scrollY]]);
  c.followTail = follow === undefined ? new Map() : new Map([['p1', follow]]);
  c.scrollLocks = new Map();
  c.resizeCache = new Map();
  c.stableContentHeights = new Map(stable ? [['p1', stable]] : []);
  c.paneReflowPhases = new Map(reflowing ? [['p1', 'reflowing']] : []);
  c.layoutManager = { focusedPaneId: 'p1', findPane: () => pane, getAllPanes: () => [pane] };
  c.session = { getAgent: () => ({ getContentHeight: () => contentHeight }) };
  c.scheduleDraw = () => {};
  return c;
}

// 1. Following, but 5 lines of output arrived since the last frame; a resize
//    (zoom) runs now. Must stay pinned to the new bottom.
let c = make({ contentHeight: 1000, paneHeight: 40, scrollY: 955, follow: true });
c.cacheScrollPositions();
c.restoreScrollPositions();
ok(c.scrollOffsets.get('p1') === 960 && c.followTail.get('p1') === true,
  `lagging follower stays at the tail across a resize (${c.scrollOffsets.get('p1')}/960)`);

// 2. Default state (never touched, followTail unset) counts as following.
c = make({ contentHeight: 1000, paneHeight: 40, scrollY: 900 });
c.cacheScrollPositions();
c.restoreScrollPositions();
ok(c.followTail.get('p1') === true, 'untouched pane keeps following across a resize');

// 3. Scrolled up by the user stays where it was (no regression).
c = make({ contentHeight: 1000, paneHeight: 40, scrollY: 500, follow: false });
c.cacheScrollPositions();
c.restoreScrollPositions();
ok(c.scrollOffsets.get('p1') === 500 && c.followTail.get('p1') === false,
  'user scroll position preserved across a resize');

// 4. Scrolling down to the bottom during a reflow: the clamp uses the stable
//    height (900), live content is already 1000. Must re-follow.
c = make({ contentHeight: 1000, paneHeight: 40, scrollY: 850, follow: false, stable: 900, reflowing: true });
c.scrollPane('p1', 20);
ok(c.followTail.get('p1') === true && c.scrollLocks.get('p1') === false,
  'scrolling down into the reflow clamp re-follows');

// 5. Scrolling up during a reflow still unpins.
c = make({ contentHeight: 1000, paneHeight: 40, scrollY: 860, follow: true, stable: 900, reflowing: true });
c.scrollPane('p1', -3);
ok(c.followTail.get('p1') === false, 'scrolling up during a reflow unpins');

// 6. Scrolling down but not yet at the bottom stays unpinned.
c = make({ contentHeight: 1000, paneHeight: 40, scrollY: 500, follow: false });
c.scrollPane('p1', 10);
ok(c.followTail.get('p1') === false, 'scrolling down mid-scrollback stays unpinned');

if (failed > 0) {
  console.log(`${failed} assertion(s) failed`);
  process.exit(1);
}
console.log('scroll-follow-under-load OK');
