(function () {
  // Each tab owns one view; the URL hash (#/chart, #/sequence-risk) picks
  // which is shown, so links and the back button land on the right tool.
  // The hashes start with "/" so the browser never treats them as an anchor
  // and scrolls to an element (the chart's <svg> has id="chart").
  const TABS = [
    { hash: '#/chart', tab: 'tab-chart', view: 'view-chart', title: 'Stock chart' },
    { hash: '#/sequence-risk', tab: 'tab-seq', view: 'view-seq', title: 'Sequence risk' },
  ];

  function show() {
    const active = TABS.find((t) => t.hash === location.hash) || TABS[0];
    TABS.forEach((t) => {
      const selected = t === active;
      document.getElementById(t.tab).setAttribute('aria-selected', String(selected));
      document.getElementById(t.view).hidden = !selected;
    });
    document.title = active.title + ' · Portfolio Lab';
    // Both tools size their charts from their container's width and redraw
    // on window resize. A hidden view has no width, so prompt a redraw now
    // that this one is visible again.
    window.dispatchEvent(new Event('resize'));
  }

  window.addEventListener('hashchange', show);
  show();
})();
