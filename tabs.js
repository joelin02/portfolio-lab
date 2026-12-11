(function () {
  // Each tab owns one view; the URL hash (#/chart, #/sequence-risk) picks
  // which is shown, so links and the back button land on the right tool.
  // The hashes start with "/" so the browser never treats them as an anchor
  // and scrolls to an element (the chart's <svg> has id="chart").
  // Until the data is loaded (data/data.js) only the load screen shows and
  // the tabs are greyed out.
  const TABS = [
    { hash: '#/chart', tab: 'tab-chart', view: 'view-chart', title: 'Stock chart' },
    { hash: '#/sequence-risk', tab: 'tab-seq', view: 'view-seq', title: 'Sequence risk' },
  ];
  const dataView = document.getElementById('view-data');
  let shown = null;

  function show() {
    const open = window.LabData.open;
    const active = open ? TABS.find((t) => t.hash === location.hash) || TABS[0] : null;
    window.LabData.placePanel();
    dataView.hidden = open;
    TABS.forEach((t) => {
      const selected = t === active;
      const tab = document.getElementById(t.tab);
      tab.setAttribute('aria-selected', String(selected));
      tab.classList.toggle('locked', !open);
      if (open) tab.removeAttribute('aria-disabled'); else tab.setAttribute('aria-disabled', 'true');
      tab.title = open ? '' : 'Load the data first';
      document.getElementById(t.view).hidden = !selected;
    });
    document.title = (active ? active.title : 'Load data') + ' · Portfolio Lab';
    const now = active ? active.view : 'view-data';
    if (now !== shown) window.scrollTo(0, 0);
    shown = now;
    // Both tools size their charts from their container's width and redraw
    // on window resize. A hidden view has no width, so prompt a redraw now
    // that this one is visible again.
    window.dispatchEvent(new Event('resize'));
  }

  // Greyed-out tabs stay put.
  TABS.forEach((t) => document.getElementById(t.tab).addEventListener('click', (e) => {
    if (!window.LabData.open) e.preventDefault();
  }));
  window.addEventListener('hashchange', show);
  window.LabData.onChange(show);
  show();
})();
