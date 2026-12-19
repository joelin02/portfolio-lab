(function () {
  const MS_PER_YEAR = 365.25 * 24 * 60 * 60 * 1000;
  const ALLOC_TOLERANCE = 0.01;

  // Each of the three required uploads is { fileName, data } once loaded,
  // where data is a sorted [{date, price}] array — same shape as the chart
  // app, parsed by the same flexible CSV reader below.
  let stock = null;
  let bond = null;
  let inflation = null;

  // Kept so a window resize can redraw the results canvas at its new size
  // without re-running the backtest.
  let lastRunCycles = null;
  let lastRunYears = null;
  // Also kept from the last run so one cycle's month-by-month detail can be
  // recomputed on demand (see buildCycleRows) instead of storing a full
  // row-per-month breakdown for every cycle up front.
  let lastRunTimeline = null;
  let lastRunConfig = null;
  // The aligned monthly data the last backtest ran on, before the synthetic
  // bond is added: what a live rerun starts from.
  let lastRunTimelineRaw = null;


  const initialPortfolioInput = document.getElementById('initial-portfolio');
  const yearsInput = document.getElementById('years-retirement');
  const spendingInput = document.getElementById('annual-spending');
  const realYieldInput = document.getElementById('real-yield');
  const allocStockInput = document.getElementById('alloc-stock');
  const allocBondInput = document.getElementById('alloc-bond');
  const allocInflationInput = document.getElementById('alloc-inflation');
  const allocTotalEl = document.getElementById('alloc-total');
  const rebalanceFreqInput = document.getElementById('rebalance-freq');
  const rebalanceNoteEl = document.getElementById('rebalance-note');
  // Additional incomes and planned spending changes, the one record of them
  // (readConfig reads both): { more (changes only), amount (dollars/yr),
  // startYear (1 = first year), years (0 = through the end), adjusted,
  // extra (changes only: % a year above or below inflation, while
  // adjusted), note, slot }. slot is the item's color in its chart (1-7, 0 = "other"),
  // kept for its whole life so removing one never repaints the rest.
  const newIncome = (slot = 2) => ({ more: true, amount: 0, startYear: 1, years: 0, adjusted: true, note: '', slot });
  const incomes = [newIncome()];
  const spendChanges = [];
  // Spending strategy, the one record of it (readConfig reads it): fixed
  // (inflation-adjusted every month) or Guyton-Klinger guardrails with
  // their settings as fractions, noCutYears in years and floor as a share
  // of the starting spending in today's dollars (0 = none). Defaults are the original paper's.
  const GK_DEFAULTS = { upper: 0.2, lower: 0.2, cut: 0.1, raise: 0.1, freeze: true, noCutYears: 15, floor: 0 };
  const strategy = { kind: 'fixed', ...GK_DEFAULTS };
  const runButton = document.getElementById('run-backtest');
  const runStatusEl = document.getElementById('run-status');
  const resultsSection = document.getElementById('results-section');
  const resultsStatsEl = document.getElementById('results-stats');
  const resultsCanvas = document.getElementById('results-canvas');
  const chartLogToggle = document.getElementById('chart-log-toggle');
  const logScaleNoteEl = document.getElementById('log-scale-note');
  const failureListSection = document.getElementById('failure-list-section');
  const failureListTitleEl = document.getElementById('failure-list-title');
  const failureListEl = document.getElementById('failure-list');
  const chartTooltip = document.getElementById('chart-tooltip');
  const cycleDetailSection = document.getElementById('cycle-detail-section');
  const cycleDetailTitleEl = document.getElementById('cycle-detail-title');
  const cycleDetailSummaryEl = document.getElementById('cycle-detail-summary');
  const cycleDetailTableEl = document.getElementById('cycle-detail-table');
  const cycleDownloadButton = document.getElementById('cycle-download');
  const cycleClearButton = document.getElementById('cycle-clear');

  // Set at the end of every drawResultsChart() call: a pristine pixel
  // snapshot of the base chart (axes + density, no highlight) and the
  // geometry/data needed to hit-test the cursor against it. Hovering
  // restores the snapshot (cheap — no re-binning) and draws just the
  // highlighted line and dot on top.
  let lastChartSnapshot = null;
  let lastChartGeometry = null;

  // While Shift is held, the cycle picked at the moment it was first held
  // down stays selected regardless of where the cursor moves afterward —
  // only which month is highlighted keeps tracking the cursor's X. That's
  // what lets you scrub left/right across one line's entire 30-year
  // history instead of it jumping to whichever line is nearest on every
  // move. Releasing Shift (or leaving the chart) clears it.
  let lockedCycle = null;

  // The cycle whose month-by-month detail table is open below the chart.
  // Unlike the Shift lock it's set by a click and sticks until another
  // cycle is clicked, it's cleared, or the backtest is re-run — so the
  // cursor is free to leave the chart and reach the table and its
  // download button. Its line stays drawn on the chart the whole time.
  let pinnedCycle = null;
  let pinnedRows = null;

  chartLogToggle.addEventListener('change', () => {
    logScaleNoteEl.classList.toggle('hidden', !chartLogToggle.checked);
    if (lastRunCycles) drawResultsChart(lastRunCycles, lastRunYears);
  });

  resultsCanvas.addEventListener('mousemove', (e) => handleChartHover(e.clientX, e.clientY, e.shiftKey));
  resultsCanvas.addEventListener('mouseleave', () => {
    lockedCycle = null;
    hideChartHover();
  });
  resultsCanvas.addEventListener('touchmove', (e) => {
    if (e.touches.length !== 1) return;
    handleChartHover(e.touches[0].clientX, e.touches[0].clientY, e.touches[0].shiftKey);
  }, { passive: true });
  resultsCanvas.addEventListener('touchend', () => {
    lockedCycle = null;
    hideChartHover();
  });
  // Click pins whichever line is highlighted right then — the Shift-locked
  // one if Shift is down, otherwise the nearest — and opens its detail.
  resultsCanvas.addEventListener('click', (e) => {
    const hit = pickCycleAt(e.clientX, e.clientY, e.shiftKey);
    if (hit) pinCycle(hit.cycle);
  });

  // Hit-tests a cursor position against the chart: which month column it's
  // over and which cycle's line is nearest there (or the Shift-locked
  // cycle, if there is one). Null outside the plot area.
  function pickCycleAt(clientX, clientY, shiftKey) {
    if (!lastChartGeometry || !lastChartSnapshot) return null;
    if (!shiftKey) lockedCycle = null; // Shift released (or never held) — always track the nearest line

    const rect = resultsCanvas.getBoundingClientRect();
    const mouseX = clientX - rect.left;
    const mouseY = clientY - rect.top;
    const { margin, innerWidth, innerHeight, mapper, monthCount, cycles } = lastChartGeometry;

    if (mouseX < margin.left || mouseX > margin.left + innerWidth || mouseY < margin.top || mouseY > margin.top + innerHeight) {
      return null;
    }

    const monthFraction = ((mouseX - margin.left) / innerWidth) * (monthCount - 1);
    const m = Math.round(Math.min(Math.max(monthFraction, 0), monthCount - 1));

    let best = lockedCycle;
    if (!best) {
      // Nearest cycle by on-screen (unit-space) distance at this month —
      // unit-space rather than raw dollars so "nearest" means the same
      // thing visually in both linear and log mode, where a given pixel
      // gap represents very different dollar gaps depending on the value.
      const unitY = (margin.top + innerHeight - mouseY) / innerHeight;
      let bestDist = Infinity;
      cycles.forEach((c) => {
        const d = Math.abs(mapper.toUnit(c.trajectory[m]) - unitY);
        if (d < bestDist) {
          bestDist = d;
          best = c;
        }
      });
      if (shiftKey) lockedCycle = best; // lock onto whichever line we just landed on
    }

    return best ? { cycle: best, m } : null;
  }

  function handleChartHover(clientX, clientY, shiftKey) {
    const hit = pickCycleAt(clientX, clientY, shiftKey);
    if (hit) drawChartHover(hit.cycle, hit.m, !!lockedCycle);
    else hideChartHover();
  }

  function hideChartHover() {
    if (!lastChartSnapshot) return;
    restoreBaseChart();
    chartTooltip.classList.add('hidden');
  }

  // Puts the canvas back to the un-hovered chart — the snapshot plus the
  // pinned cycle's line, if one is pinned — and returns the context with
  // its transform restored, ready for hover overlays.
  function restoreBaseChart() {
    const ctx = resultsCanvas.getContext('2d');
    ctx.putImageData(lastChartSnapshot, 0, 0);
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); // putImageData ignores the transform — restore it for the draws below

    if (pinnedCycle) {
      const { margin, innerWidth, innerHeight, mapper, monthCount } = lastChartGeometry;
      ctx.strokeStyle = '#8ab4f8'; // --accent
      ctx.lineWidth = 2;
      ctx.beginPath();
      pinnedCycle.trajectory.forEach((v, i) => {
        const x = margin.left + (i / (monthCount - 1)) * innerWidth;
        const y = margin.top + innerHeight - mapper.toUnit(v) * innerHeight;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
    }
    return ctx;
  }

  // How a cycle ended: lasted, only fell below the guardrails' spending
  // floor (the money itself lasted), or ran out of money.
  const OUTCOME_RGB = { ok: [144, 229, 140], floor: [245, 190, 90], out: [255, 150, 158] };
  const outcome = (c) => (c.ranOutKey ? 'out' : c.floorKey ? 'floor' : 'ok');
  const cycleColor = (c) => `rgb(${OUTCOME_RGB[outcome(c)].join(',')})`;
  function failureText(c) {
    const parts = [];
    if (c.floorKey) parts.push(`spending fell below your floor in ${formatMonthKey(c.floorKey)}`);
    if (c.ranOutKey) parts.push(`ran out of money in ${formatMonthKey(c.ranOutKey)}`);
    const t = parts.join(', then ');
    return t.charAt(0).toUpperCase() + t.slice(1);
  }

  function drawChartHover(cycle, m, locked) {
    const ctx = restoreBaseChart();

    const { margin, innerWidth, innerHeight, mapper, monthCount } = lastChartGeometry;
    const xForMonth = (mm) => margin.left + (mm / (monthCount - 1)) * innerWidth;
    const yForValue = (v) => margin.top + innerHeight - mapper.toUnit(v) * innerHeight;
    const color = cycleColor(cycle);

    ctx.strokeStyle = color;
    ctx.lineWidth = locked ? 3 : 2.5;
    ctx.shadowColor = locked ? 'rgba(138,180,248,0.8)' : 'rgba(0,0,0,0.6)';
    ctx.shadowBlur = locked ? 6 : 4;
    ctx.beginPath();
    cycle.trajectory.forEach((v, i) => {
      const x = xForMonth(i);
      const y = yForValue(v);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.shadowBlur = 0;

    const hoverX = xForMonth(m);
    const hoverY = yForValue(cycle.trajectory[m]);

    ctx.strokeStyle = locked ? 'rgba(138,180,248,0.6)' : 'rgba(255,255,255,0.4)';
    ctx.setLineDash([2, 2]);
    ctx.beginPath();
    ctx.moveTo(hoverX, margin.top);
    ctx.lineTo(hoverX, margin.top + innerHeight);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(hoverX, hoverY, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#17191f';
    ctx.stroke();

    const yearsIn = (m / 12).toFixed(1);
    chartTooltip.innerHTML = `
      <div class="tooltip-start">Start: ${formatMonthKey(cycle.startKey)}</div>
      <div class="tooltip-value">${formatDollars(cycle.trajectory[m])}</div>
      <div class="tooltip-year">Year ${yearsIn} of retirement</div>
      ${cycle.failed ? `<div class="tooltip-year" style="color:${color}">${failureText(cycle)}</div>` : ''}
      ${locked ? '<div class="tooltip-locked">🔒 Locked — release Shift to browse</div>' : ''}
      <div class="tooltip-hint">${cycle === pinnedCycle ? 'Detail shown below' : 'Click for month-by-month detail'}</div>
    `;
    chartTooltip.classList.remove('hidden');

    // Positioned relative to .results-canvas-card (the nearest positioned
    // ancestor) via the canvas's own offset within it, so the chart
    // controls row above the canvas is accounted for automatically.
    let left = resultsCanvas.offsetLeft + hoverX + 12;
    const top = resultsCanvas.offsetTop + hoverY - 12;
    if (left + 160 > resultsCanvas.offsetLeft + margin.left + innerWidth) {
      left = resultsCanvas.offsetLeft + hoverX - 172;
    }
    chartTooltip.style.left = left + 'px';
    chartTooltip.style.top = Math.max(0, top) + 'px';
  }


  // The files are loaded once, for both tabs, by data/data.js.
  window.addEventListener('labdata', () => {
    ({ stock, bond, inflation } = window.LabData);
    lastRunTimelineRaw = null; // new data: the shown results can't be rerun live
    refreshDerivedState();
  });
  // The aligned monthly timeline of the three series (built in data.js).
  const buildMonthlyTimeline = () => window.LabData.monthlyTimelineRaw();

  // On the optimizer's map the allocation only moves the "yours" marker,
  // so a finished map stays put instead of being cleared.
  function onAllocInput() {
    if (runMode() === 'optimize' && window.SeqRiskOptimizer && window.SeqRiskOptimizer.hasResults()) {
      updateAllocTotal();
      updateRunStatus();
      syncControls();
      window.SeqRiskOptimizer.setYours(currentAlloc());
      return;
    }
    refreshDerivedState();
  }
  [allocStockInput, allocBondInput, allocInflationInput].forEach((input) => input.addEventListener('input', onAllocInput));

  function currentAlloc() {
    return [Number(allocStockInput.value) || 0, Number(allocBondInput.value) || 0, Number(allocInflationInput.value) || 0];
  }
  [initialPortfolioInput, yearsInput, spendingInput].forEach((input) => {
    input.addEventListener('input', refreshDerivedState);
  });
  realYieldInput.addEventListener('input', refreshDerivedState);
  rebalanceFreqInput.addEventListener('change', refreshDerivedState);

  // Spending rule: pro-rata across every asset (rebalancing allowed), or
  // from the bonds first (rebalancing off, so the mix drifts).
  const ruleInputs = document.querySelectorAll('input[name="withdrawal-rule"]');
  function withdrawalRule() {
    return document.querySelector('input[name="withdrawal-rule"]:checked').value;
  }
  function applyRule() {
    const proRata = withdrawalRule() === 'prorata';
    rebalanceFreqInput.disabled = !proRata;
    rebalanceNoteEl.classList.toggle('hidden', proRata);
  }
  ruleInputs.forEach((input) => input.addEventListener('change', () => {
    applyRule();
    refreshDerivedState();
  }));
  applyRule();

  // "Backtest my allocation" runs the existing backtest; "Find the best
  // allocation" hands the same inputs to the optimizer (optimizer-ui.js),
  // where the allocation fields become the point it's compared against.
  const modeInputs = document.querySelectorAll('input[name="run-mode"]');
  const allocLegendEl = document.getElementById('alloc-legend');
  const optimizeSection = document.getElementById('optimize-section');
  function runMode() {
    return document.querySelector('input[name="run-mode"]:checked').value;
  }
  function applyMode() {
    const optimize = runMode() === 'optimize';
    runButton.textContent = optimize ? 'Find Best Allocation' : 'Run Backtest';
    runButton.parentElement.classList.toggle('auto', !optimize);
    allocLegendEl.textContent = optimize
      ? 'Your allocation (marked on the map for comparison)'
      : 'Portfolio allocation';
  }
  modeInputs.forEach((input) => input.addEventListener('change', () => {
    applyMode();
    refreshDerivedState();
  }));
  applyMode();

  // Recomputes everything that depends on loaded data or form state: the
  // common date range display, the allocation total, and whether the
  // backtest button reads as ready. Cheap enough to just rerun in full on
  // any change rather than track fine-grained dependencies. The synthetic
  // inflation-adjusted bond series itself is built fresh inside
  // buildMonthlyTimeline() each time a backtest actually runs (see below) —
  // it needs the monthly-aligned grid, not the raw uploaded dates, to
  // compound correctly.
  function refreshDerivedState() {
    updateAllocTotal();
    updateRunStatus();
    syncControls();
    if (runMode() === 'backtest') {
      const ready = !readinessBlocker();
      const showing = lastRunTimelineRaw && !resultsSection.classList.contains('hidden');
      if (ready && showing) { scheduleLive(); return; } // rerun on the loaded data
      if (ready) { runNow(); return; } // first run once everything's in, or back from the optimizer
      if (showing) return; // keep the last results up while something's missing
    }
    resultsSection.classList.add('hidden'); // stale results no longer match the current inputs
    optimizeSection.classList.add('hidden');
    if (window.SeqRiskOptimizer) window.SeqRiskOptimizer.cancel();
  }

  // The backtest can only run over dates where all three uploads overlap —
  // the latest of the three start dates through the earliest of the three
  // end dates.
  function commonRange() {
    if (!stock || !bond || !inflation) return null;
    const starts = [stock.data[0].date, bond.data[0].date, inflation.data[0].date];
    const ends = [
      stock.data[stock.data.length - 1].date,
      bond.data[bond.data.length - 1].date,
      inflation.data[inflation.data.length - 1].date,
    ];
    const start = new Date(Math.max(...starts.map((d) => d.getTime())));
    const end = new Date(Math.min(...ends.map((d) => d.getTime())));
    return { start, end, invalid: start >= end };
  }


  function updateAllocTotal() {
    const total = allocTotal();
    const valid = Math.abs(total - 100) <= ALLOC_TOLERANCE;
    allocTotalEl.textContent = valid ? 'Total: 100%' : `Total: ${formatPct(total)} (must equal 100%)`;
    allocTotalEl.classList.toggle('invalid', !valid);
    return valid;
  }

  function allocTotal() {
    return (Number(allocStockInput.value) || 0) + (Number(allocBondInput.value) || 0) + (Number(allocInflationInput.value) || 0);
  }

  function updateRunStatus() {
    const reason = readinessBlocker();
    runButton.disabled = !!reason;
    runStatusEl.classList.remove('error');
    if (reason) {
      runStatusEl.textContent = reason;
      runStatusEl.classList.remove('ready');
    } else {
      // A backtest runs by itself; only the optimizer waits for its button.
      runStatusEl.textContent = runMode() === 'optimize' ? '✓ Ready to run.' : '';
      runStatusEl.classList.add('ready');
    }
  }

  // Returns a human-readable reason the form isn't ready yet, or null if
  // everything required is present and valid.
  function readinessBlocker() {
    if (!stock || !bond || !inflation) return 'Load all three datasets to continue.';
    const range = commonRange();
    if (range.invalid) return 'The uploaded series don’t share any overlapping dates.';

    const portfolio = Number(initialPortfolioInput.value);
    if (!(portfolio > 0)) return 'Enter an initial portfolio size greater than $0.';

    const years = Number(yearsInput.value);
    if (!(years > 0) || !Number.isFinite(years)) return 'Enter a number of years in retirement.';
    const spanYears = (range.end - range.start) / MS_PER_YEAR;
    if (years > spanYears) {
      return `Not enough historical data for a ${years}-year backtest — only ${spanYears.toFixed(1)} years are available.`;
    }

    const spending = spendingInput.value;
    if (spending === '' || !(Number(spending) >= 0)) return 'Enter an annual spending amount.';

    if (realYieldInput.value === '' || !Number.isFinite(Number(realYieldInput.value))) {
      return 'Enter a real yield for inflation-adjusted bonds (0 is fine).';
    }

    const allocStock = Number(allocStockInput.value);
    const allocBond = Number(allocBondInput.value);
    const allocInflation = Number(allocInflationInput.value);
    if ([allocStock, allocBond, allocInflation].some((v) => !Number.isFinite(v) || v < 0)) {
      return 'Portfolio allocation percentages must be 0 or more.';
    }
    if (Math.abs(allocStock + allocBond + allocInflation - 100) > ALLOC_TOLERANCE) {
      return 'Portfolio allocation must total 100%.';
    }

    return null;
  }







  function formatPct(value) {
    return `${value % 1 === 0 ? value : value.toFixed(1)}%`;
  }

  // ---------------------------------------------------------------------
  // Backtest engine
  // ---------------------------------------------------------------------

  runButton.addEventListener('click', () => runNow());
  function runNow() {
    const blocker = readinessBlocker();
    if (blocker) return; // button should already be disabled in this case

    const timeline = buildMonthlyTimeline();
    if (timeline.gap) {
      runStatusEl.textContent =
        `The uploaded series aren't on a clean monthly cadence — found a gap between ${timeline.keys[timeline.atIndex - 1]} and ${timeline.keys[timeline.atIndex]} once matched to a shared set of months. A backtest needs one data point per calendar month with no missing months in the overlapping range.`;
      runStatusEl.classList.add('error');
      runStatusEl.classList.remove('ready');
      resultsSection.classList.add('hidden');
      return;
    }

    const config = readConfig();
    if (runMode() === 'optimize') {
      resultsSection.classList.add('hidden');
      window.SeqRiskOptimizer.run(withSynth(timeline, config.realYieldApyPct), config);
      return;
    }

    const run = runAllCycles(timeline, config);
    if (run.error) {
      runStatusEl.textContent = run.error;
      runStatusEl.classList.add('error');
      runStatusEl.classList.remove('ready');
      resultsSection.classList.add('hidden');
      return;
    }

    renderResults(run, config);
  }

  // Everything the backtest and the optimizer need from the form.
  // Rebalancing only applies to the pro-rata rule; the bonds-first rules
  // let the mix drift by design. income is null when none is entered;
  // spendingChanges lists the planned changes with an amount (see
  // spendChanges below), each signed (+ spend more, - spend less) with its
  // months [startMonth, endMonth).
  function readFlows(list) {
    return list
      .filter((c) => c.amount > 0)
      .map((c) => {
        const startYear = Math.max(1, Math.round(c.startYear) || 1);
        const years = Math.round(c.years) || 0; // 0 = through the end
        return {
          annual: c.more ? c.amount : -c.amount,
          startYear,
          years,
          startMonth: (startYear - 1) * 12,
          endMonth: years > 0 ? (startYear - 1 + years) * 12 : Infinity,
          inflationAdjusted: c.adjusted,
          extraGrowth: c.adjusted ? (c.extra || 0) / 100 : 0, // a year, on top of inflation
          note: (c.note || '').trim(),
          slot: c.slot,
        };
      });
  }

  function readConfig() {
    const rule = withdrawalRule();
    return {
      initialPortfolio: Number(initialPortfolioInput.value),
      years: Number(yearsInput.value),
      annualSpending: Number(spendingInput.value),
      realYieldApyPct: Number(realYieldInput.value),
      allocStock: Number(allocStockInput.value),
      allocBond: Number(allocBondInput.value),
      allocInflation: Number(allocInflationInput.value),
      withdrawalRule: rule,
      rebalanceEveryMonths: rule === 'prorata' ? Number(rebalanceFreqInput.value) : 0, // 0 = never
      rebalanceSettingMonths: Number(rebalanceFreqInput.value), // the dropdown, even when the rule turns it off
      incomes: readFlows(incomes),
      strategy: { ...strategy },
      spendingChanges: readFlows(spendChanges),
    };
  }



  // Simulates one rolling cycle starting at monthly-grid index `startIdx`,
  // following the month-by-month recipe: withdraw first (month 0, no
  // growth yet — the lump sum you're retiring with), then every month
  // after that: grow each bucket by its own asset's return, inflate the
  // spending amount, take out spending minus any retirement income under
  // the chosen spending rule (OptimizerCore.withdraw: pro-rata, or bonds
  // first), and — for the pro-rata rule only — rebalance back to the
  // target split if this month lands on the chosen interval. Keeps
  // computing through $0 (buckets can go negative) so a failed cycle's
  // full trajectory — and how deep it went — still shows. Pass a `rows`
  // array to also get one record per month of everything that went into
  // that month's number (see buildCycleRows).
  function simulateCycle(startIdx, cycleMonths, timeline, config, rows) {
    const { stockReturns, bondReturns, synthReturns, inflGrowth } = timeline;
    const Core = window.OptimizerCore;
    const trajectory = new Array(cycleMonths + 1);
    trajectory[0] = config.initialPortfolio;
    const rule = config.withdrawalRule;
    const rebalanceEvery = rule === 'prorata' ? config.rebalanceEveryMonths : 0;
    // Income and spending changes, in dollars, kept apart only so the
    // month-by-month table can show each; the withdrawal uses both.
    const incomeFlows = Core.cashFlows({ incomes: config.incomes }, 1);
    const changeFlows = Core.cashFlows({ spendingChanges: config.spendingChanges }, 1);

    let spending = config.annualSpending / 12;
    let infl = 1;
    // Guardrails: base spending set once a year (see OptimizerCore), its
    // year-start value in start-of-retirement dollars kept per year.
    const gk = Core.guardrails(config, 1);
    const wr0 = config.annualSpending / config.initialPortfolio;
    let gkAnnual = config.annualSpending;
    let gkGrowth = 1;
    let gkInflYear = 1;
    const spendReal = new Float64Array(Math.ceil(cycleMonths / 12));
    spendReal[0] = config.annualSpending;
    let gkCuts = 0;
    let gkRaises = 0;
    const b = [
      (config.initialPortfolio * config.allocStock) / 100,
      (config.initialPortfolio * config.allocBond) / 100,
      (config.initialPortfolio * config.allocInflation) / 100,
    ];

    let failed = false;
    let failedAtMonth = null;
    let ranOutAtMonth = null;
    let floorAtMonth = null; // guardrails with a floor: spending fell below it
    // What the guardrails did at the latest yearly check, for the table.
    const floorReal = gk && gk.floor ? gk.floor * config.annualSpending : 0;
    let floorNow = floorReal; // the floor in the dollars of the latest check
    let belowFloor = false;

    // Risk stats of the investment mix itself: time-weighted monthly
    // returns after inflation, so withdrawals don't count as losses. Once
    // the money is gone the target mix stands in for the weights.
    const target = [config.allocStock / 100, config.allocBond / 100, config.allocInflation / 100];
    let rSum = 0, rSq = 0, rDownSq = 0, rN = 0;
    let idx = 1, idxPeak = 1, mixMaxDD = 0;
    // Deepest fall of the balance itself (withdrawals included) from its
    // highest point so far: 100% for a period that ran out of money.
    let balPeak = config.initialPortfolio, balMaxDD = 0;

    for (let m = 0; m < cycleMonths; m++) {
      let gkEvent = '';
      if (m > 0) {
        const si = startIdx + m - 1;
        const tot = b[0] + b[1] + b[2];
        const w = tot > 0 && b[0] >= 0 && b[1] >= 0 && b[2] >= 0 ? [b[0] / tot, b[1] / tot, b[2] / tot] : target;
        const r = w[0] * stockReturns[si] + w[1] * bondReturns[si] + w[2] * synthReturns[si];
        const real = (1 + r) / inflGrowth[si] - 1;
        rSum += real; rSq += real * real; rN++;
        if (real < 0) rDownSq += real * real;
        idx *= 1 + real;
        if (idx > idxPeak) idxPeak = idx;
        else if (1 - idx / idxPeak > mixMaxDD) mixMaxDD = 1 - idx / idxPeak;
        const before = b[0] + b[1] + b[2];
        b[0] *= 1 + stockReturns[si];
        b[1] *= 1 + bondReturns[si];
        b[2] *= 1 + synthReturns[si];
        spending *= inflGrowth[si];
        infl *= inflGrowth[si];
        if (gk) {
          gkInflYear *= inflGrowth[si];
          if (before > 0) gkGrowth *= (b[0] + b[1] + b[2]) / before;
          if (m % 12 === 0) {
            const prev = gkAnnual;
            const total = b[0] + b[1] + b[2];
            if (total > 0) gkAnnual = Core.guardrailStep(gk, gkAnnual, total, gkGrowth, gkInflYear, cycleMonths - m, wr0);
            else gkAnnual *= gkInflYear; // already ran out: just keep pace
            const kept = gk.freeze && gkGrowth < 1 ? prev : prev * gkInflYear;
            if (gkAnnual < kept * 0.9999) { gkCuts++; gkEvent = 'cut'; }
            else if (gkAnnual > kept * 1.0001) { gkRaises++; gkEvent = 'raise'; }
            else if (total > 0 && gk.freeze && gkGrowth < 1 && gkInflYear > 1) gkEvent = 'freeze';
            spendReal[m / 12] = gkAnnual / infl;
            floorNow = floorReal * infl;
            belowFloor = gkAnnual < floorNow * (1 - 1e-12);
            if (belowFloor && total > 0 && floorAtMonth === null) {
              floorAtMonth = m;
              if (!failed) {
                failed = true;
                failedAtMonth = m;
              }
            }
            gkGrowth = 1;
            gkInflYear = 1;
          }
        } else if (m % 12 === 0) {
          spendReal[m / 12] = config.annualSpending;
        }
      }
      if (gk) spending = gkAnnual / 12;

      const income = Core.flowAt(incomeFlows, m, infl);
      const change = -Core.flowAt(changeFlows, m, infl); // + spend more
      Core.withdraw(b, spending + change - income, rule);

      const totalAfterWithdrawal = b[0] + b[1] + b[2];
      trajectory[m + 1] = totalAfterWithdrawal;
      if (totalAfterWithdrawal > balPeak) balPeak = totalAfterWithdrawal;
      else balMaxDD = Math.max(balMaxDD, Math.min(1, 1 - totalAfterWithdrawal / balPeak));
      if (totalAfterWithdrawal <= 0 && ranOutAtMonth === null) {
        ranOutAtMonth = m; // first month it happened — matches timeline index startIdx + m
        if (!failed) {
          failed = true;
          failedAtMonth = m;
        }
      }

      let rebalanced = false;
      if (rebalanceEvery && (m + 1) % rebalanceEvery === 0) {
        b[0] = (totalAfterWithdrawal * config.allocStock) / 100;
        b[1] = (totalAfterWithdrawal * config.allocBond) / 100;
        b[2] = (totalAfterWithdrawal * config.allocInflation) / 100;
        rebalanced = true;
      }

      if (rows) {
        const ti = startIdx + m;
        rows.push({
          month: m + 1,
          key: timeline.keys[ti],
          stockPrice: timeline.stockPrices[ti],
          bondPrice: timeline.bondPrices[ti],
          synthPrice: timeline.synthPrices[ti],
          inflPrice: timeline.inflPrices[ti],
          spending: spending + change,
          base: spending,
          change,
          income,
          gkEvent,
          floor: floorNow / 12,
          belowFloor,
          stockBalance: b[0],
          bondBalance: b[1],
          synthBalance: b[2],
          total: totalAfterWithdrawal,
          rebalanced,
        });
      }
    }

    let risk = null;
    if (rN > 1) {
      const mean = rSum / rN;
      const sd = Math.sqrt(Math.max(0, rSq / rN - mean * mean));
      const down = Math.sqrt(rDownSq / rN);
      const cagr = Math.pow(idx, 12 / rN) - 1;
      risk = {
        cagr,
        sharpe: sd > 0 ? (mean * 12) / (sd * Math.sqrt(12)) : null,
        sortino: down > 0 ? (mean * 12) / (down * Math.sqrt(12)) : null,
        mar: mixMaxDD > 0 ? cagr / mixMaxDD : null,
        maxDD: mixMaxDD,
      };
    }
    let minSpend = Infinity;
    let sumSpend = 0;
    for (const v of spendReal) { if (v < minSpend) minSpend = v; sumSpend += v; }
    return {
      trajectory, endingBalance: trajectory[cycleMonths], failed, failedAtMonth, ranOutAtMonth, floorAtMonth, risk, balMaxDD,
      spendReal, minSpend, avgSpend: sumSpend / spendReal.length, gkCuts, gkRaises,
    };
  }

  // Rolls the cycle start forward one month at a time — exactly the
  // "repeat starting with the second month, and on and on" instruction —
  // stopping once a full cycleMonths-long window no longer fits before the
  // end of the shared monthly timeline. Mirrors FIRECalc's "N possible
  // year periods in the available data" framing.
  function runAllCycles(timeline, config) {
    const fullTimeline = withSynth(timeline, config.realYieldApyPct);
    const cycleMonths = config.years * 12;
    const monthlyPoints = timeline.keys.length;
    const numCycles = monthlyPoints - cycleMonths;
    if (numCycles < 1) {
      return { error: `Not enough monthly data for a ${config.years}-year backtest (need ${cycleMonths + 1} consecutive months, have ${monthlyPoints}).` };
    }

    const cycles = [];
    for (let s = 0; s < numCycles; s++) {
      const result = simulateCycle(s, cycleMonths, fullTimeline, config);
      // currentPriceIndex at loop iteration m is startIdx + m (see
      // simulateCycle: growth for iteration m uses the return ending at
      // that index, or — for m=0 — the start date itself), so the failure
      // month's own calendar date is just that index into the timeline.
      const keyAt = (m) => (m !== null ? timeline.keys[s + m] : null);
      cycles.push({ startIdx: s, startKey: timeline.keys[s], ranOutKey: keyAt(result.ranOutAtMonth), floorKey: keyAt(result.floorAtMonth), ...result });
    }

    return { cycles, cycleMonths, numCycles, timeline: fullTimeline, rawTimeline: timeline };
  }

  // Adds the synthetic inflation-adjusted bond to a timeline: inflation
  // compounded at the real-yield APY. Shared by the backtest and the
  // optimizer so both use the identical series.
  function withSynth(timeline, realYieldApyPct) {
    const synthReturns = new Array(timeline.stockReturns.length);
    const realMonthlyGrowth = Math.pow(1 + realYieldApyPct / 100, 1 / 12);
    for (let i = 0; i < synthReturns.length; i++) {
      synthReturns[i] = timeline.inflGrowth[i] * realMonthlyGrowth - 1;
    }
    // The synthetic bond has no uploaded price of its own, so give it one
    // for the detail table: start it level with the inflation index and
    // compound its monthly returns from there.
    const synthPrices = new Array(timeline.keys.length);
    synthPrices[0] = timeline.inflPrices[0];
    for (let i = 0; i < synthReturns.length; i++) {
      synthPrices[i + 1] = synthPrices[i] * (1 + synthReturns[i]);
    }
    return { ...timeline, synthReturns, synthPrices };
  }

  // live: a spending-slider rerun. It keeps the open month-by-month table
  // (refilled for the same start date) and skips the return histograms,
  // which don't depend on spending.
  function renderResults(run, config, { live = false } = {}) {
    const { cycles, numCycles } = run;
    const endingBalances = cycles.map((c) => c.endingBalance);
    const numFailed = cycles.filter((c) => c.failed).length;
    const successRate = ((numCycles - numFailed) / numCycles) * 100;
    const min = Math.min(...endingBalances);
    const max = Math.max(...endingBalances);
    const avg = endingBalances.reduce((a, b) => a + b, 0) / endingBalances.length;

    resultsStatsEl.innerHTML = `
      <div class="headline">This backtest found ${numCycles} possible ${config.years}-year period${numCycles === 1 ? '' : 's'} in the available data, starting with a portfolio of ${formatDollars(config.initialPortfolio)} and spending ${formatDollars(config.annualSpending)}/year ${config.strategy.kind === 'gk' ? 'to start, then adjusted once a year by the Guyton-Klinger guardrails' : 'thereafter (adjusted for inflation)'}.</div>
      <div>${describeSpendingSetup(config)}</div>
      <div>The lowest and highest portfolio balance at the end of your retirement was ${formatDollars(min)} to ${formatDollars(max)}, with an average at the end of ${formatDollars(avg)}.</div>
      <div>Failure means the portfolio was depleted (hit $0 or below)${config.strategy.kind === 'gk' && config.strategy.floor > 0 ? ` or the guardrails cut spending below your floor of ${+(config.strategy.floor * 100).toFixed(1)}% of the starting amount (${formatDollars(config.strategy.floor * config.annualSpending)}/year in today's dollars)` : ''} at any point before the end of the ${config.years} years. ${numFailed} of ${numCycles} cycles failed, for a success rate of
        <span class="success-rate ${successRate >= 80 ? 'good' : successRate < 50 ? 'bad' : ''}">${successRate.toFixed(1)}%</span>.
      </div>
    `;

    const failedCycles = cycles.filter((c) => c.failed);
    if (failedCycles.length) {
      const anyFloor = failedCycles.some((c) => c.floorKey);
      failureListTitleEl.textContent = `Failed cycles (${failedCycles.length}) — start date → ${anyFloor ? 'date spending fell below the floor (▾, amber) or the money ran out (red)' : 'date it went to $0 or below'}`;
      failureListEl.innerHTML = failedCycles
        .map((c) => `<div class="failure-list-item" data-start-idx="${c.startIdx}" title="Show month-by-month detail">${formatMonthKey(c.startKey)}${c.floorKey ? `<span class="arrow floor">→</span>${formatMonthKey(c.floorKey)} ▾` : ''}${c.ranOutKey ? `<span class="arrow">→</span>${formatMonthKey(c.ranOutKey)}` : ''}</div>`)
        .join('');
      failureListSection.classList.remove('hidden');
    } else {
      failureListSection.classList.add('hidden');
    }

    resultsSection.classList.remove('hidden');
    lastRunCycles = cycles;
    lastRunYears = config.years;
    lastRunTimeline = run.timeline;
    lastRunConfig = config;
    lastRunTimelineRaw = run.rawTimeline;
    syncControls();
    showChartStats(cycles, successRate, { min, max, avg }, config);
    if (live) {
      if (pinnedCycle) {
        const collapsed = cycleDetailSection.classList.contains('collapsed');
        const pinnedStartIdx = pinnedCycle.startIdx;
        pinnedCycle = null; // so the redraw below doesn't paint the old line
        drawResultsChart(cycles, config.years);
        if (cycles[pinnedStartIdx]) {
          pinCycle(cycles[pinnedStartIdx]);
          if (collapsed) setCollapsed(cycleDetailSection, true);
        } else {
          unpinCycle(); // a longer retirement leaves fewer start dates
        }
      } else {
        drawResultsChart(cycles, config.years);
      }
      return;
    }
    unpinCycle();
    drawResultsChart(cycles, config.years);
  }

  // ---------------------------------------------------------------------
  // Live settings panel
  // ---------------------------------------------------------------------

  // Every setting is a control in this panel. Each one writes its (hidden)
  // form field and calls refreshDerivedState, which reruns the backtest
  // from the form, so the form stays the one record of the settings (the
  // optimizer reads it too). A rerun re-simulates every rolling period, a
  // few milliseconds even on the 1790+ data, so nothing is precomputed;
  // changes made between two frames run once.
  const livePortfolio = document.getElementById('live-portfolio');
  const livePortfolioValue = document.getElementById('live-portfolio-value');
  const spendSlider = document.getElementById('spend-slider');
  const spendSliderMax = document.getElementById('spend-slider-max');
  const spendDollarsEl = document.getElementById('spend-slider-dollars');
  const spendRateEl = document.getElementById('spend-slider-rate');
  const chartStatsEl = document.getElementById('chart-stats');
  const liveYears = document.getElementById('live-years');
  const liveYearsValue = document.getElementById('live-years-value');
  const liveYield = document.getElementById('live-yield');
  const liveYieldValue = document.getElementById('live-yield-value');
  const liveRule = document.getElementById('live-rule');
  const liveRebalance = document.getElementById('live-rebalance');
  const ALLOC_KEYS = ['allocStock', 'allocBond', 'allocInflation'];
  const allocSliders = ['stock', 'bond', 'inflation'].map((k) => document.getElementById(`alloc-slider-${k}`));
  const allocSliderValues = ['stock', 'bond', 'inflation'].map((k) => document.getElementById(`alloc-slider-${k}-value`));

  let liveFrame = 0;
  // While a pointer drags a slider: the axis range so far, which only ever
  // grows, so the lines visibly move instead of the axis refitting under
  // them. Cleared (and the chart refit) on release.
  let dragExtents = null;
  // The mix when an allocation drag began (see the allocation sliders).
  let allocAtDragStart = null;

  function chartExtents(cycles) {
    const e = trajectoryExtents(cycles);
    if (!dragExtents) return e;
    dragExtents = {
      yMin: Math.min(dragExtents.yMin, e.yMin),
      yMax: Math.max(dragExtents.yMax, e.yMax),
      floor: Math.min(dragExtents.floor, e.floor),
    };
    return dragExtents;
  }

  function scheduleLive() {
    if (!liveFrame) liveFrame = requestAnimationFrame(flushLive);
  }

  function flushLive() {
    liveFrame = 0;
    if (!lastRunTimelineRaw || runMode() !== 'backtest' || readinessBlocker()) return;
    const config = readConfig();
    const run = runAllCycles(lastRunTimelineRaw, config);
    if (!run.error) renderResults(run, config, { live: true });
    if (window.SeqRiskOptimizer) window.SeqRiskOptimizer.setYours(currentAlloc());
  }

  // Starting portfolio: a log scale from $10k to $20M, so every size gets
  // the same room, snapped to two significant digits ($1.0M, $1.1M, $250k).
  const PORT_LOG_MIN = 4;
  const PORT_LOG_SPAN = Math.log10(2e7) - PORT_LOG_MIN;
  const portToPos = (p) => Math.round(((Math.log10(Math.max(1e4, Math.min(2e7, p))) - PORT_LOG_MIN) / PORT_LOG_SPAN) * 1000);
  function posToPort(pos) {
    const raw = Math.pow(10, PORT_LOG_MIN + (pos / 1000) * PORT_LOG_SPAN);
    const unit = Math.pow(10, Math.floor(Math.log10(raw)) - 1);
    return Math.round(raw / unit) * unit;
  }

  function showAlloc(alloc) {
    alloc.forEach((v, i) => {
      allocSliders[i].value = v;
      allocSliderValues[i].textContent = `${v}%`;
    });
  }

  // The figures that sit on top of the chart. Each risk ratio is worked
  // out per period, then the median period's value is shown.
  function showChartStats(cycles, rate, { min, max, avg }, config) {
    const med = (vals) => {
      const v = vals.filter((x) => x !== null && Number.isFinite(x)).sort(d3.ascending);
      return v.length ? d3.quantileSorted(v, 0.5) : null;
    };
    const ends = cycles.map((c) => c.endingBalance);
    const risks = cycles.map((c) => c.risk).filter(Boolean);
    const pick = (k) => med(risks.map((r) => r[k]));
    const pct = (v) => (v === null ? '–' : `${(v * 100).toFixed(1)}%`);
    const ratio = (v) => (v === null ? '–' : v.toFixed(2));
    const balDD = cycles.map((c) => c.balMaxDD).sort(d3.ascending);
    const cls = rate >= 80 ? 'good' : rate < 50 ? 'bad' : '';
    const tile = (label, value, tip, extra = '') =>
      `<div class="cs-tile ${extra}" title="${tip}"><span class="cs-label">${label}</span><span class="cs-value">${value}</span></div>`;
    // Guardrails: what the spending itself did, in today's dollars.
    let spendGroup = '';
    if (config && config.strategy.kind === 'gk') {
      const mins = cycles.map((c) => c.minSpend).sort(d3.ascending);
      const avgs = cycles.map((c) => c.avgSpend).sort(d3.ascending);
      const cutShare = cycles.filter((c) => c.gkCuts > 0).length / cycles.length;
      spendGroup = `
      <div class="cs-group">
        <span class="cs-group-title" title="Base spending each year (before income and spending changes), in today's dollars">Spending · today's $</span>
        <div class="cs-tiles">
        ${tile('Lowest', formatDollarsCompact(mins[0]), 'The lowest yearly spending the guardrails led to, in any period.')}
        ${tile('Median low', formatDollarsCompact(d3.quantileSorted(mins, 0.5)), 'Each period\'s lowest year of spending; half the periods went lower than this.')}
        ${tile('Median avg', formatDollarsCompact(d3.quantileSorted(avgs, 0.5)), 'Each period\'s average yearly spending; the median period.')}
        ${tile('Had a cut', `${(cutShare * 100).toFixed(0)}%`, 'Share of periods in which the guardrails cut spending at least once.')}
        </div>
      </div>`;
    }
    // With a floor there are two ways to fail, so show each on its own.
    const hasFloor = config && config.strategy.kind === 'gk' && config.strategy.floor > 0;
    const share = (fn) => `${((cycles.filter(fn).length / cycles.length) * 100).toFixed(1)}%`;
    const splitTiles = hasFloor ? `<div class="cs-tiles">
        ${tile('Money lasted', share((c) => !c.ranOutKey), 'Share of periods that never ran out of money, whatever happened to spending.')}
        ${tile('Kept above floor', share((c) => !c.floorKey), 'Share of periods in which the guardrails never took spending below your floor.')}
        </div>` : '';
    document.getElementById('chart-legend').innerHTML = [['ok', 'Succeeded'], ...(hasFloor ? [['floor', 'Money lasted, but spending fell below your floor']] : []), ['out', 'Ran out of money']]
      .map(([k, t]) => `<span><i style="background:rgb(${OUTCOME_RGB[k].join(',')})"></i>${t}</span>`).join('');
    chartStatsEl.innerHTML = `
      <div class="cs-group">
        ${tile('Success rate', `<strong class="${cls}">${rate.toFixed(1)}%</strong>`, hasFloor ? 'Share of starting months whose money lasted the whole retirement and whose spending never fell below your floor.' : 'Share of starting months whose money lasted the whole retirement.', 'cs-big')}${splitTiles}
      </div>
      <div class="cs-group">
        <span class="cs-group-title">Ending balance</span>
        <div class="cs-tiles">
        ${tile('Min', formatDollarsCompact(min), 'Lowest balance at the end of retirement, in dollars of that day.')}
        ${tile('Median', formatDollarsCompact(med(ends)), 'Half the periods ended above this, half below.')}
        ${tile('Average', formatDollarsCompact(avg), 'Mean ending balance across all periods.')}
        ${tile('Max', formatDollarsCompact(max), 'Highest balance at the end of retirement.')}
        </div>
      </div>
      <div class="cs-group">
        <span class="cs-group-title">Balance drop from peak</span>
        <div class="cs-tiles">
        ${tile('Median', pct(d3.quantileSorted(balDD, 0.5)), 'Deepest fall of the balance from its high point, spending included. Median period.')}
        ${tile('Worst', pct(balDD[balDD.length - 1]), 'Deepest fall of the balance in any period (100% = ran out).')}
        </div>
      </div>
      <div class="cs-group">
        <span class="cs-group-title" title="Worked out for each period, then the median period is shown">Mix after inflation · median</span>
        <div class="cs-tiles">
        ${tile('Return', pct(pick('cagr')), 'Yearly return of the mix after inflation (time-weighted, so spending does not count as a loss).')}
        ${tile('Sharpe', ratio(pick('sharpe')), 'Yearly real return ÷ yearly volatility. Inflation stands in for the risk-free rate.')}
        ${tile('Sortino', ratio(pick('sortino')), 'Like Sharpe, but only months that lost money count as risk.')}
        ${tile('MAR', ratio(pick('mar')), 'Yearly real return ÷ the mix\'s deepest fall from a peak.')}
        </div>
      </div>${spendGroup}`;
  }

  // Puts every control in step with the form. The control being dragged is
  // left alone, so the browser's own value isn't fought with mid-drag.
  function syncControls() {
    const config = readConfig();
    if (!(config.initialPortfolio > 0)) return;
    const active = document.activeElement;
    const set = (el, v) => { if (el !== active) el.value = v; };

    set(livePortfolio, portToPos(config.initialPortfolio));
    showAmount(livePortfolioValue, config.initialPortfolio, active);

    const rate = (config.annualSpending / config.initialPortfolio) * 100;
    const max = Math.max(Number(spendSliderMax.value) || 10, Math.ceil(rate));
    spendSliderMax.value = max;
    spendSlider.max = max;
    set(spendSlider, rate);
    showAmount(spendDollarsEl, config.annualSpending, active);
    spendRateEl.textContent = `(${rate.toFixed(2)}% of the starting portfolio)`;

    if (!allocSliders.includes(active)) showAlloc(currentAlloc());

    let yearsMax = 100;
    if (stock && bond && inflation) {
      const range = commonRange();
      if (!range.invalid) yearsMax = Math.min(100, Math.floor((range.end - range.start) / MS_PER_YEAR));
    }
    liveYears.max = Math.max(1, yearsMax);
    set(liveYears, config.years);
    liveYearsValue.textContent = `${config.years} years`;
    set(liveYield, config.realYieldApyPct);
    liveYieldValue.textContent = `${config.realYieldApyPct > 0 ? '+' : ''}${config.realYieldApyPct.toFixed(1)}%`;
    set(liveRule, config.withdrawalRule);
    set(liveRebalance, String(config.rebalanceSettingMonths));
    liveRebalance.disabled = config.withdrawalRule !== 'prorata';
    renderSpendingChart(config);
    saveSettings();
    const floorDollars = document.getElementById('gk-floor-dollars');
    if (floorDollars) floorDollars.textContent = config.strategy.floor > 0 ? `= ${formatDollars(config.strategy.floor * config.annualSpending)}/yr today` : '';
    // The income and spending-change sliders follow the years and portfolio.
    document.querySelectorAll('#income-list .spend-change, #spend-change-list .spend-change').forEach((r) => r.refresh());
  }

  // The two dollar amounts can also be typed. The box shows the formatted
  // amount, sized to fit, except while you're typing in it.
  function showAmount(el, value, active) {
    if (el === active) return;
    el.value = formatDollars(value);
    el.style.width = `${el.value.length + 0.5}ch`;
  }
  // "1,500,000", "$1.5m", "750k" -> dollars. For spending, "3.5%" is a rate
  // of the starting portfolio. Anything else is NaN.
  function parseAmount(text, percentOf) {
    const t = text.trim().toLowerCase().replace(/[$,\s]/g, '').replace(/\/yr$|\/year$/, '');
    const m = t.match(/^(\d*\.?\d+)(k|m|mm|%)?$/);
    if (!m) return NaN;
    const n = Number(m[1]);
    if (m[2] === '%') return percentOf ? (n / 100) * percentOf : NaN;
    return n * ({ k: 1e3, m: 1e6, mm: 1e6 }[m[2]] || 1);
  }
  function typedAmount(el, apply) {
    let cancelled = false;
    el.addEventListener('focus', () => {
      cancelled = false;
      el.value = el.value.replace(/[$,]/g, '');
      el.style.width = '12ch';
      el.select();
    });
    el.addEventListener('input', () => { el.style.width = `${Math.max(12, el.value.length + 1)}ch`; });
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); el.blur(); }
      if (e.key === 'Escape') { cancelled = true; el.blur(); }
    });
    // Enter (or clicking away) uses the amount; Escape or an amount that
    // can't be read puts the old one back.
    el.addEventListener('blur', () => {
      if (!cancelled) {
        const v = apply(el.value);
        if (v) { refreshDerivedState(); }
      }
      syncControls();
    });
    // Submitting the hidden form on Enter would rerun from scratch.
    el.addEventListener('keypress', (e) => { if (e.key === 'Enter') e.preventDefault(); });
  }
  typedAmount(livePortfolioValue, (text) => {
    const v = Math.round(parseAmount(text));
    if (!(v > 0)) return false;
    initialPortfolioInput.value = v;
    return true;
  });
  typedAmount(spendDollarsEl, (text) => {
    const v = Math.round(parseAmount(text, Number(initialPortfolioInput.value)));
    if (!(v >= 0)) return false;
    spendingInput.value = v;
    return true;
  });

  const toForm = (control, event, write) => control.addEventListener(event, () => {
    write();
    refreshDerivedState();
  });
  // Spending is set as a withdrawal rate and kept in dollars, so moving the
  // starting portfolio leaves your spending as it is (its rate changes).
  toForm(livePortfolio, 'input', () => { initialPortfolioInput.value = posToPort(Number(livePortfolio.value)); });
  toForm(spendSlider, 'input', () => {
    spendingInput.value = Math.round((Number(spendSlider.value) / 100) * Number(initialPortfolioInput.value));
  });
  toForm(liveYears, 'input', () => { yearsInput.value = liveYears.value; });
  toForm(liveYield, 'input', () => { realYieldInput.value = liveYield.value; });
  toForm(liveRebalance, 'change', () => { rebalanceFreqInput.value = liveRebalance.value; });
  toForm(liveRule, 'change', () => {
    document.querySelector(`input[name="withdrawal-rule"][value="${liveRule.value}"]`).checked = true;
    applyRule();
  });
  spendSliderMax.addEventListener('change', () => {
    const max = Math.min(100, Math.max(1, Number(spendSliderMax.value) || 10));
    spendSliderMax.value = max;
    spendSlider.max = max;
    if (Number(spendSlider.value) > max) {
      spendSlider.value = max;
      spendingInput.value = Math.round((max / 100) * Number(initialPortfolioInput.value));
      refreshDerivedState();
    }
  });

  // Allocation sliders. Moving one splits the rest between the other two
  // in the proportion they had when the drag began (evenly if both were
  // 0), so dragging one to 100% and back restores the original mix.
  allocSliders.forEach((slider, i) => {
    slider.addEventListener('input', () => {
      const base = allocAtDragStart || currentAlloc();
      const v = Math.round(Number(slider.value));
      const [j, k] = [0, 1, 2].filter((x) => x !== i);
      const rest = 100 - v;
      const others = base[j] + base[k];
      const a = others > 0 ? Math.round((rest * base[j]) / others) : Math.round(rest / 2);
      const alloc = [];
      alloc[i] = v;
      alloc[j] = a;
      alloc[k] = rest - a;
      showAlloc(alloc);
      [allocStockInput.value, allocBondInput.value, allocInflationInput.value] = alloc;
      onAllocInput();
    });
  });

  const startDrag = () => {
    if (lastRunCycles && !resultsSection.classList.contains('hidden')) dragExtents = trajectoryExtents(lastRunCycles);
    allocAtDragStart = currentAlloc();
  };
  const endDrag = () => {
    allocAtDragStart = null;
    if (!dragExtents) return;
    dragExtents = null;
    if (liveFrame) cancelAnimationFrame(liveFrame);
    flushLive(); // final values, axis refit
  };
  const dragSlider = (slider) => {
    slider.addEventListener('pointerdown', startDrag);
    slider.addEventListener('change', endDrag);
  };
  [livePortfolio, spendSlider, ...allocSliders, liveYears, liveYield].forEach(dragSlider);
  window.addEventListener('pointerup', endDrag);

  // ---------------------------------------------------------------------
  // Additional income and spending changes: two lists of cards, each with a
  // note, an amount, a first year and either an end or none. Every slider
  // reruns the backtest as it moves, like any other live control.
  // ---------------------------------------------------------------------
  const incomeList = document.getElementById('income-list');
  const changeList = document.getElementById('spend-change-list');

  function renderFlows() {
    clearHighlights(); // a removed card never gets its pointerleave
    incomeList.replaceChildren(...incomes.map((c) => flowCard(c, incomes, 'income')));
    changeList.replaceChildren(...spendChanges.map((c) => flowCard(c, spendChanges, 'change')));
  }

  // Ties the settings to the two bar charts: pointing at a setting picks out
  // its bars, pointing at a legend entry picks out its setting.
  function clearHighlights() {
    if (window.SpendingChart) ['income', 'spend'].forEach((k) => window.SpendingChart.highlight(k, null));
  }
  function linkHover(el, kind, slot) {
    el.addEventListener('pointerenter', () => window.SpendingChart?.highlight(kind, slot));
    el.addEventListener('pointerleave', clearHighlights);
  }
  [spendSlider, spendSlider.closest('.spend-slider-row').querySelector('.spend-slider-head-2')].forEach((el) => linkHover(el, 'spend', 'base'));
  document.addEventListener('flowlink', (e) => {
    const { kind, type, slot } = e.detail;
    document.querySelectorAll('.flow-hot').forEach((el) => el.classList.remove('flow-hot'));
    if (slot === null) return;
    const target = slot === 'base'
      ? document.querySelector('.spend-slider-head-2')
      : (kind === 'income' ? incomeList : changeList).querySelector(`[data-slot="${slot}"]`);
    if (!target) return;
    target.classList.add('flow-hot');
    if (type === 'go') target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });
  document.querySelectorAll('[data-goto]').forEach((b) => b.addEventListener('click', () => {
    document.getElementById(b.dataset.goto).scrollIntoView({ behavior: 'smooth', block: 'center' });
  }));

  // "% above or below inflation" of a spending change.
  const EXTRA_LIMIT = 20;
  const signedPct = (v) => (v ? `${v > 0 ? '+' : '−'}${Math.abs(v)}` : '0');
  function parseExtra(text) {
    const t = text.replace(/[−–]/g, '-').replace(/[%\s]/g, '');
    if (t === '') return 0;
    const v = Number(t);
    return Number.isFinite(v) ? Math.min(EXTRA_LIMIT, Math.max(-EXTRA_LIMIT, Math.round(v * 100) / 100)) : null;
  }
  // What the extra growth does to the amount, in today's dollars.
  function extraText(c, total) {
    if (!c.extra) return 'Rises exactly with inflation';
    const rises = `Rises ${Math.abs(c.extra)}% a year ${c.extra > 0 ? 'faster' : 'slower'} than inflation`;
    const last = c.years ? Math.min(total, c.startYear + c.years - 1) : total;
    if (!(c.amount > 0) || c.startYear > total) return rises;
    const at = (year) => `${formatDollars(c.amount * window.OptimizerCore.yearGrowth(c.extra / 100, year - 1))} in year ${year}`;
    return `${rises}. In today's dollars: ${at(c.startYear)}${last > c.startYear ? `, ${at(last)}` : ''}`;
  }

  function flowCard(c, list, kind) {
    const isIncome = kind === 'income';
    const what = isIncome ? 'income' : 'change';
    const row = document.createElement('div');
    row.className = 'spend-change';
    row.dataset.slot = c.slot;
    linkHover(row, isIncome ? 'income' : 'spend', c.slot);
    row.innerHTML = `
      <div class="spend-change-line">
        <span class="sc-swatch" aria-hidden="true"></span>
        <input type="text" class="sc-note" maxlength="40" placeholder="Note (e.g. ${isIncome ? 'Social Security, pension' : 'travel, mortgage'})" aria-label="Note for this ${what}">
        <button type="button" class="sc-remove" aria-label="Remove this ${what}" title="Remove">×</button>
      </div>
      <div class="spend-change-line">
        ${isIncome ? '<span>Amount</span>' : `<select class="sc-dir" aria-label="Spend more or less">
          <option value="more">Spend more</option>
          <option value="less">Spend less</option>
        </select>`}
        <input type="text" class="amount-input sc-amount" inputmode="decimal" autocomplete="off" spellcheck="false" aria-label="Amount per year" placeholder="$0" title="Type an amount (e.g. 20000 or 20k) and press Enter"><span class="amount-unit">/yr</span>
      </div>
      <input type="range" class="sc-range-input sc-amount-slider" min="0" step="1000" aria-label="Amount per year">
      <label class="sc-field"><span>${isIncome ? 'Starts after' : 'Starts in'} <strong class="sc-start-value"></strong></span>
        <input type="range" class="sc-range-input sc-start" min="1" step="1"></label>
      <label class="sc-check"><input type="checkbox" class="sc-forever"><span>Doesn't end</span></label>
      <label class="sc-field sc-years-field"><span>Lasts <strong class="sc-years-value"></strong></span>
        <input type="range" class="sc-range-input sc-years" min="1" step="1"></label>
      <label class="sc-check" title="On: the amount is in today’s dollars and rises with inflation. Off: the same fixed dollar amount every year."><input type="checkbox" class="sc-adj"><span>Raise with inflation</span></label>
      ${isIncome ? '' : `<div class="sc-field sc-extra-field">
        <span class="sc-extra-line"><span>Inflation plus or minus</span> <span><input type="text" class="amount-input sc-extra" inputmode="text" autocomplete="off" spellcheck="false" aria-label="Percent a year above or below inflation" title="Type a percent (e.g. 2 or -1.5) and press Enter"><span class="amount-unit">%/yr</span></span></span>
        <input type="range" class="sc-range-input sc-extra-slider" min="-5" max="10" step="0.25" aria-label="Percent a year above or below inflation">
        <span class="sc-extra-text"></span></div>`}
      <div class="sc-when"></div>`;
    const el = (cls) => row.querySelector(`.${cls}`);
    const note = el('sc-note');
    const dir = el('sc-dir');
    const amount = el('sc-amount');
    const amountSlider = el('sc-amount-slider');
    const start = el('sc-start');
    const years = el('sc-years');
    const forever = el('sc-forever');
    const adj = el('sc-adj');
    const extra = el('sc-extra'); // these two: spending changes only
    const extraSlider = el('sc-extra-slider');
    el('sc-swatch').style.background = changeColor(c.slot);
    note.value = c.note || '';
    let lastYears = c.years || 10; // what unticking "Doesn't end" goes back to

    // Puts the card in step with its record, the retirement's length and
    // the portfolio's size. A control in use is left alone.
    row.refresh = () => {
      const active = document.activeElement;
      const set = (input, v) => { if (input !== active) input.value = v; };
      const total = Math.max(1, Math.round(Number(yearsInput.value)) || 1);
      if (dir) dir.value = c.more ? 'more' : 'less';
      if (amount !== active) amount.value = c.amount ? formatDollars(c.amount) : '';
      amountSlider.max = Math.max(100000, Math.ceil(((Number(initialPortfolioInput.value) || 0) * 0.1) / 1000) * 1000, Math.ceil(c.amount / 1000) * 1000);
      set(amountSlider, c.amount);
      start.max = Math.max(total, c.startYear);
      set(start, c.startYear);
      const after = c.startYear - 1;
      el('sc-start-value').textContent = isIncome ? (after ? `${after} year${after === 1 ? '' : 's'}` : '0 years (right away)') : `year ${c.startYear}`;
      forever.checked = !c.years;
      el('sc-years-field').hidden = !c.years;
      if (c.years) {
        years.max = Math.max(1, total - c.startYear + 1, c.years);
        set(years, c.years);
        el('sc-years-value').textContent = `${c.years} year${c.years === 1 ? '' : 's'}`;
      }
      adj.checked = c.adjusted;
      if (extra) {
        el('sc-extra-field').hidden = !c.adjusted;
        if (extra !== active) extra.value = signedPct(c.extra);
        extraSlider.min = Math.min(-5, Math.floor(c.extra));
        extraSlider.max = Math.max(10, Math.ceil(c.extra));
        set(extraSlider, c.extra);
        el('sc-extra-text').textContent = extraText(c, total);
      }
      const past = c.startYear > total ? ': starts after the retirement ends, so it has no effect' : '';
      el('sc-when').textContent = c.amount > 0
        ? `${isIncome ? '' : c.more ? '+' : '−'}${formatDollars(c.amount)}/yr ${describeChangeYears(c)}${past}`
        : 'Move the slider or type an amount';
    };
    const on = (input, event, write) => input.addEventListener(event, () => {
      write();
      row.refresh();
      refreshDerivedState();
    });
    on(note, 'input', () => { c.note = note.value; });
    if (dir) on(dir, 'change', () => { c.more = dir.value === 'more'; });
    on(amountSlider, 'input', () => { c.amount = Number(amountSlider.value); });
    on(amount, 'input', () => {
      const v = Math.round(parseAmount(amount.value));
      c.amount = v >= 0 ? v : 0;
    });
    on(start, 'input', () => { c.startYear = Number(start.value); });
    on(years, 'input', () => { c.years = lastYears = Number(years.value); });
    on(forever, 'change', () => {
      const total = Math.round(Number(yearsInput.value)) || 1;
      c.years = forever.checked ? 0 : Math.min(lastYears, Math.max(1, total - c.startYear + 1));
    });
    on(adj, 'change', () => { c.adjusted = adj.checked; });
    if (extra) {
      on(extraSlider, 'input', () => { c.extra = Number(extraSlider.value); });
      on(extra, 'input', () => {
        const v = parseExtra(extra.value);
        if (v !== null) c.extra = v; // half-typed ("-"): keep the last one
      });
      extra.addEventListener('focus', () => extra.select());
      extra.addEventListener('blur', () => { extra.value = signedPct(c.extra); });
      dragSlider(extraSlider);
    }
    [amountSlider, start, years].forEach(dragSlider);
    amount.addEventListener('focus', () => { amount.value = amount.value.replace(/[$,]/g, ''); amount.select(); });
    amount.addEventListener('blur', () => { amount.value = c.amount ? formatDollars(c.amount) : ''; });
    // Enter would submit the form and rerun from scratch.
    [note, amount, extra].filter(Boolean).forEach((input) => input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } }));
    el('sc-remove').addEventListener('click', () => {
      list.splice(list.indexOf(c), 1);
      renderFlows();
      refreshDerivedState();
    });
    row.refresh();
    return row;
  }

  // The first color not in use. Incomes start from another color than
  // spending changes, so the two charts don't look alike.
  function freeSlot(list, order) {
    const used = new Set(list.map((c) => c.slot));
    return order.find((k) => !used.has(k)) || 0;
  }
  function addFlow(list, item, listEl) {
    list.push(item);
    renderFlows();
    listEl.lastElementChild.querySelector('.sc-note').focus();
    saveSettings();
  }
  document.getElementById('income-add').addEventListener('click', () => {
    addFlow(incomes, newIncome(freeSlot(incomes, [2, 3, 4, 5, 6, 7, 1])), incomeList);
  });
  document.getElementById('spend-change-add').addEventListener('click', () => {
    const total = Math.round(Number(yearsInput.value)) || 1;
    addFlow(spendChanges, { more: true, amount: 0, startYear: 1, years: Math.min(10, total), adjusted: true, extra: 0, note: '', slot: freeSlot(spendChanges, [1, 2, 3, 4, 5, 6, 7]) }, changeList);
  });

  // The spending chart shows today's dollars, or, while a period is pinned
  // (a line clicked on the backtest chart), that period's actual dollars
  // with its own inflation.
  function renderSpendingChart(config = readConfig()) {
    if (!window.SpendingChart) return;
    let actual = null;
    if (pinnedCycle && pinnedRows && runMode() === 'backtest' && !resultsSection.classList.contains('hidden')) {
      const i0 = pinnedRows[0].inflPrice;
      actual = {
        from: formatMonthKey(pinnedRows[0].key),
        to: formatMonthKey(pinnedRows[pinnedRows.length - 1].key),
        infl: pinnedRows.map((r) => r.inflPrice / i0), // index at month m, 1 at the start
        yearLabels: pinnedRows.filter((_, m) => m % 12 === 0).map((r) => String(r.key).slice(0, 4)),
        // Base spending as it actually ran (guardrails move it), per year.
        base: Array.from({ length: Math.ceil(pinnedRows.length / 12) }, (_, k) => pinnedRows.slice(k * 12, k * 12 + 12).reduce((a, r) => a + r.base, 0)),
        cut: pinnedRows.filter((_, m) => m % 12 === 0).map((r) => r.gkEvent === 'cut'),
        below: pinnedRows.filter((_, m) => m % 12 === 0).map((r) => r.belowFloor),
        floor: Array.from({ length: Math.ceil(pinnedRows.length / 12) }, (_, k) => pinnedRows[k * 12].floor * 12),
      };
    }
    // Guardrails: the base spending differs by period, so show the median
    // period's path with the 10th-90th percentile range across periods.
    let band = null;
    if (config.strategy.kind === 'gk' && lastRunCycles && lastRunCycles.length && lastRunCycles[0].spendReal.length === Math.ceil(config.years) && !resultsSection.classList.contains('hidden')) {
      const n = lastRunCycles[0].spendReal.length;
      band = { median: [], p10: [], p90: [] };
      for (let k = 0; k < n; k++) {
        const v = lastRunCycles.map((c) => c.spendReal[k]).sort(d3.ascending);
        band.median.push(d3.quantileSorted(v, 0.5));
        band.p10.push(d3.quantileSorted(v, 0.1));
        band.p90.push(d3.quantileSorted(v, 0.9));
      }
    }
    window.SpendingChart.render(config, averageInflation(), actual, band);
  }
  ['spend-chart-section', 'income-chart-section'].forEach((id) => document.getElementById(id).addEventListener('click', (e) => {
    if (e.target.closest('[data-action="show-real"]')) unpinCycle();
  }));

  // ---------------------------------------------------------------------
  // Spending strategy: fixed, or Guyton-Klinger guardrails and their
  // settings (percent boxes hold whole percents; the record keeps fractions).
  // ---------------------------------------------------------------------
  const strategyKind = document.getElementById('strategy-kind');
  const gkParams = document.getElementById('gk-params');
  const gkPct = { upper: 'gk-upper', cut: 'gk-cut', lower: 'gk-lower', raise: 'gk-raise', floor: 'gk-floor' };
  const gkFloorDollars = document.getElementById('gk-floor-dollars');
  const gkNoCut = document.getElementById('gk-nocut');
  const gkFloor = document.getElementById('gk-floor');
  const gkFreeze = document.getElementById('gk-freeze');

  function syncStrategyControls() {
    strategyKind.value = strategy.kind;
    gkParams.hidden = strategy.kind !== 'gk';
    document.getElementById('spend-infl-note').textContent = strategy.kind === 'gk'
      ? "Enter it in today's dollars. It's adjusted for inflation automatically, once a year, within the guardrails set below."
      : "Enter it in today's dollars. It's adjusted for inflation automatically, so it buys the same every year.";
    const active = document.activeElement;
    for (const [k, id] of Object.entries(gkPct)) {
      const el = document.getElementById(id);
      if (el !== active) el.value = +(strategy[k] * 100).toFixed(2);
    }
    if (gkNoCut !== active) gkNoCut.value = strategy.noCutYears;
    if (gkFloor !== active) gkFloor.value = strategy.floor > 0 ? +(strategy.floor * 100).toFixed(2) : '';
    const spend = Number(spendingInput.value) || 0;
    gkFloorDollars.textContent = strategy.floor > 0 ? `= ${formatDollars(strategy.floor * spend)}/yr today` : '';
    gkFreeze.checked = strategy.freeze;
  }

  strategyKind.addEventListener('change', () => {
    strategy.kind = strategyKind.value === 'gk' ? 'gk' : 'fixed';
    syncStrategyControls();
    refreshDerivedState();
  });
  const PCT_LIMITS = { upper: [0.01, 2], cut: [0.01, 0.9], lower: [0.01, 0.99], raise: [0.01, 2], floor: [0, 1] };
  for (const [k, id] of Object.entries(gkPct)) {
    document.getElementById(id).addEventListener('input', (e) => {
      if (k === 'floor' && e.target.value.trim() === '') { // blank = no floor
        strategy.floor = 0;
        refreshDerivedState();
        return;
      }
      const v = Number(e.target.value) / 100;
      if (!(v > 0)) return; // keep the last good value while the box is mid-edit
      strategy[k] = Math.min(PCT_LIMITS[k][1], Math.max(PCT_LIMITS[k][0], v));
      refreshDerivedState();
    });
  }
  gkNoCut.addEventListener('input', () => {
    const v = Number(gkNoCut.value);
    if (!(v >= 0) || gkNoCut.value === '') return;
    strategy.noCutYears = Math.round(v);
    refreshDerivedState();
  });
  gkFreeze.addEventListener('change', () => { strategy.freeze = gkFreeze.checked; refreshDerivedState(); });
  [...Object.values(gkPct).map((id) => document.getElementById(id)), gkNoCut].forEach((el) => el.addEventListener('blur', () => syncStrategyControls()));
  document.getElementById('gk-reset').addEventListener('click', () => {
    Object.assign(strategy, GK_DEFAULTS);
    syncStrategyControls();
    refreshDerivedState();
  });
  syncStrategyControls();

  // Color of a spending change in the chart and its row (see spending-chart.js).
  function changeColor(slot) {
    return window.SpendingChart ? window.SpendingChart.color(slot) : 'transparent';
  }

  // Average yearly inflation over the loaded data (geometric), used to show
  // fixed-dollar amounts in today's dollars in the spending chart. null
  // until all three files are in.
  let inflCache = null;
  function averageInflation() {
    if (!stock || !bond || !inflation) return null;
    const key = `${inflation.data.length}|${stock.data.length}|${bond.data.length}|${+inflation.data[0].date}`;
    if (inflCache && inflCache.key === key) return inflCache.value;
    const t = buildMonthlyTimeline();
    let value = null;
    if (!t.gap && t.inflGrowth && t.inflGrowth.length) {
      let logSum = 0;
      for (const g of t.inflGrowth) logSum += Math.log(g);
      value = Math.exp((logSum / t.inflGrowth.length) * 12) - 1;
    }
    inflCache = { key, value };
    return value;
  }

  // Notes are typed text, and the summary is written as HTML.
  const escapeHtml = (t) => String(t).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

  // One sentence on the spending rule and any extra income, shared with
  // the optimizer's summary.
  function describeSpendingSetup(config) {
    const ruleText = {
      prorata: `Spending was taken from all three assets in proportion to their size, ${config.rebalanceEveryMonths ? 'with rebalancing' : 'with no rebalancing'}.`,
      'infl-first': 'Spending was taken from inflation-adjusted bonds first, then bonds, then stocks, with no rebalancing.',
      'bond-first': 'Spending was taken from bonds first, then inflation-adjusted bonds, then stocks, with no rebalancing.',
      'bonds-even': 'Spending was taken from bonds and inflation-adjusted bonds equally (either one covers the other once it runs out), then stocks, with no rebalancing.',
    }[config.withdrawalRule];
    let text = ruleText;
    const st = config.strategy;
    if (st && st.kind === 'gk') {
      const p = (v) => `${+(v * 100).toFixed(1)}%`;
      text += ` Guyton-Klinger guardrails set the spending once a year: raised with inflation${st.freeze ? ' except after a year the portfolio lost money' : ''}, cut ${p(st.cut)} when the withdrawal rate is ${p(st.upper)} above the starting rate${st.noCutYears ? ` (no cuts in the last ${st.noCutYears} years)` : ''}, raised ${p(st.raise)} when it is ${p(st.lower)} below.`;
    }
    const fixed = (c) => (!c.inflationAdjusted ? ' (fixed, not raised with inflation)'
      : c.extraGrowth ? ` (rising ${+Math.abs(c.extraGrowth * 100).toFixed(2)}% a year ${c.extraGrowth > 0 ? 'faster' : 'slower'} than inflation)` : '');
    if (config.incomes.length) {
      const one = (c) => `${c.note ? `${escapeHtml(c.note)}: ` : ''}${formatDollars(c.annual)}/year ${describeChangeYears(c)}${fixed(c)}`;
      text += ` Additional income: ${config.incomes.map(one).join('; ')}. Only spending above it comes out of the portfolio, and any surplus is added to it.`;
    }
    const changes = config.spendingChanges;
    if (changes.length) {
      const one = (c) => `${c.note ? `${escapeHtml(c.note)}: ` : ''}${c.annual > 0 ? '+' : '−'}${formatDollars(Math.abs(c.annual))}/year ${describeChangeYears(c)}${fixed(c)}`;
      text += ` Spending changes: ${changes.map(one).join('; ')}.`;
    }
    return text;
  }

  function describeChangeYears(c) {
    if (!c.years) return c.startYear === 1 ? 'for the whole retirement' : `from year ${c.startYear} on`;
    if (c.years === 1) return `in year ${c.startYear}`;
    return `in years ${c.startYear}–${c.startYear + c.years - 1}`;
  }

  // ---------------------------------------------------------------------
  // Month-by-month detail for one pinned cycle
  // ---------------------------------------------------------------------

  // Dollar amounts are as of the end of that month: after growth, the
  // withdrawal, and any rebalance. `csv` is the plain value written to the
  // download; `cell` is how it reads in the on-page table.
  // `when` limits a column to runs it applies to.
  const isGk = () => lastRunConfig.strategy.kind === 'gk';
  const hasFloorSet = () => isGk() && lastRunConfig.strategy.floor > 0;
  // With spending changes on top, the guardrails' own amount gets its own
  // column: the floor is compared with that, not with the total.
  const splitSpending = () => isGk() && lastRunConfig.spendingChanges.length > 0;
  function guardrailText(r) {
    const p = (v) => `${+(v * 100).toFixed(1)}%`;
    const st = lastRunConfig.strategy;
    const did = { cut: `▼ Cut ${p(st.cut)}`, raise: `▲ Raised ${p(st.raise)}`, freeze: 'No inflation raise' }[r.gkEvent] || '';
    return [did, r.belowFloor ? (splitSpending() ? 'Base below floor' : 'Below floor') : ''].filter(Boolean).join(' · ');
  }
  const detailColumns = () => DETAIL_COLUMNS.filter((c) => !c.when || c.when());

  // Above the table: the floor, and every cut as a button that jumps to it.
  function renderCuts() {
    const el = document.getElementById('cycle-detail-cuts');
    el.hidden = !isGk();
    if (el.hidden) return;
    const i0 = pinnedRows[0].inflPrice;
    const cuts = pinnedRows.filter((r) => r.gkEvent === 'cut');
    const firstBelow = pinnedRows.find((r) => r.belowFloor);
    const floorReal = lastRunConfig.strategy.floor * lastRunConfig.annualSpending;
    el.innerHTML = `${hasFloorSet() ? `<span>Spending floor: <b>${formatDollars(floorReal)}/yr</b> in today's dollars${splitSpending() ? ', compared with base spending (before spending changes)' : ''}</span>` : '<span>No spending floor set</span>'}
      <span>${cuts.length ? `${cuts.length} cut${cuts.length === 1 ? '' : 's'}, yearly ${splitSpending() ? 'base ' : ''}spending after each in today's dollars:` : 'No cuts in this period'}</span>
      ${cuts.map((r) => `<button type="button" class="cut-chip" data-month="${r.month}" title="Show this month in the table">▼ ${formatMonthKey(r.key)} · ${formatDollars((r.base * 12 * i0) / r.inflPrice)}${r.belowFloor ? ' · below floor' : ''}</button>`).join('')}
      ${firstBelow && firstBelow.gkEvent !== 'cut' ? `<span>First below the floor without a cut (inflation raises were skipped):</span><button type="button" class="cut-chip" data-month="${firstBelow.month}" title="Show this month in the table">${formatMonthKey(firstBelow.key)} · ${formatDollars((firstBelow.base * 12 * i0) / firstBelow.inflPrice)}</button>` : ''}`;
  }
  document.getElementById('cycle-detail-cuts').addEventListener('click', (e) => {
    const chip = e.target.closest('.cut-chip');
    if (!chip) return;
    setCollapsed(cycleDetailSection, false);
    const row = cycleDetailTableEl.querySelector(`tr[data-month="${chip.dataset.month}"]`);
    const box = cycleDetailTableEl.parentElement;
    box.scrollTop += row.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientHeight / 3;
  });

  const DETAIL_COLUMNS = [
    { label: 'Month', hint: 'Month number within this retirement', csv: (r) => r.month, cell: (r) => r.month },
    { label: 'Date', hint: 'Calendar month of the historical data used', csv: (r) => r.key, cell: (r) => formatMonthKey(r.key) },
    { label: 'Stock price', hint: 'From your stock CSV', csv: (r) => r.stockPrice, cell: (r) => formatPrice(r.stockPrice) },
    { label: 'Bond price', hint: 'From your bond CSV', csv: (r) => r.bondPrice, cell: (r) => formatPrice(r.bondPrice) },
    { label: 'Infl-adj bond price', hint: 'Synthetic: the inflation index compounded at your real yield', csv: (r) => r.synthPrice.toFixed(4), cell: (r) => formatPrice(r.synthPrice) },
    { label: 'Inflation index', hint: 'From your inflation CSV', csv: (r) => r.inflPrice, cell: (r) => formatPrice(r.inflPrice) },
    { label: 'Spending', when: () => !splitSpending(), hint: 'Spent this month (annual spending / 12, inflated, plus any spending changes in effect)', csv: (r) => r.spending.toFixed(2), cell: (r) => formatDollars(r.spending), cls: (r) => (r.gkEvent === 'cut' || r.belowFloor ? 'is-cut' : '') },
    { label: 'Base spending', when: splitSpending, hint: 'Your regular spending this month, before any spending changes. This is what the guardrails set and what is compared with the floor', csv: (r) => r.base.toFixed(2), cell: (r) => formatDollars(r.base), cls: (r) => (r.gkEvent === 'cut' || r.belowFloor ? 'is-cut' : '') },
    { label: 'Guardrail', when: isGk, hint: 'What the guardrails did at this year’s check', csv: guardrailText, cell: guardrailText, cls: (r) => (r.gkEvent === 'cut' || r.belowFloor ? 'is-cut' : '') },
    { label: 'Spending floor', when: hasFloorSet, hint: 'Your floor per month in the dollars of this year’s check. It is compared with spending before any spending changes', csv: (r) => r.floor.toFixed(2), cell: (r) => formatDollars(r.floor), cls: (r) => (r.belowFloor ? 'is-cut' : '') },
    { label: 'Spending change', hint: 'Part of this month’s spending from your spending changes (+ more, − less)', csv: (r) => r.change.toFixed(2), cell: (r) => (r.change ? `${r.change > 0 ? '+' : '−'}${formatDollars(Math.abs(r.change))}` : '') },
    { label: 'Total spending', when: splitSpending, hint: 'Base spending plus the spending changes in effect this month', csv: (r) => r.spending.toFixed(2), cell: (r) => formatDollars(r.spending) },
    { label: 'Income', hint: 'Additional retirement income received this month; only the rest of spending comes out of the portfolio', csv: (r) => r.income.toFixed(2), cell: (r) => (r.income ? formatDollars(r.income) : '') },
    { label: 'Stock balance', hint: 'Held in stocks at month end', csv: (r) => r.stockBalance.toFixed(2), cell: (r) => formatDollars(r.stockBalance) },
    { label: 'Bond balance', hint: 'Held in bonds at month end', csv: (r) => r.bondBalance.toFixed(2), cell: (r) => formatDollars(r.bondBalance) },
    { label: 'Infl-adj bond balance', hint: 'Held in inflation-adjusted bonds at month end', csv: (r) => r.synthBalance.toFixed(2), cell: (r) => formatDollars(r.synthBalance) },
    { label: 'Portfolio value', hint: 'Total after this month’s withdrawal', csv: (r) => r.total.toFixed(2), cell: (r) => formatDollars(r.total), cls: () => 'c-total' },
    { label: 'Rebalanced', hint: 'Whether the portfolio was reset to its target split this month', csv: (r) => (r.rebalanced ? 'yes' : 'no'), cell: (r) => (r.rebalanced ? '✓' : '') },
  ];

  function buildCycleRows(cycle) {
    const rows = [];
    simulateCycle(cycle.startIdx, lastRunConfig.years * 12, lastRunTimeline, lastRunConfig, rows);
    return rows;
  }

  function pinCycle(cycle) {
    pinnedCycle = cycle;
    pinnedRows = buildCycleRows(cycle);

    const endKey = pinnedRows[pinnedRows.length - 1].key;
    cycleDetailTitleEl.textContent = `Month by month: ${formatMonthKey(cycle.startKey)} – ${formatMonthKey(endKey)}`;
    cycleDetailSummaryEl.textContent =
      `Started with ${formatDollars(lastRunConfig.initialPortfolio)}, ended with ${formatDollars(cycle.endingBalance)}` +
      (cycle.failed ? `. ${failureText(cycle)}.` : '.');
    renderCuts();

    const columns = detailColumns();
    const head = columns.map((c) => `<th title="${c.hint}">${c.label}</th>`).join('');
    const body = pinnedRows
      .map((r) => `<tr class="${r.total <= 0 ? 'depleted' : ''}${r.gkEvent === 'cut' ? ' gk-cut' : ''}" data-month="${r.month}">${columns.map((c) => `<td class="${c.cls ? c.cls(r) : ''}">${c.cell(r)}</td>`).join('')}</tr>`)
      .join('');
    cycleDetailTableEl.innerHTML = `<thead><tr>${head}</tr></thead><tbody>${body}</tbody>`;
    cycleDetailTableEl.parentElement.scrollTop = 0;

    cycleDetailSection.classList.remove('hidden');
    setCollapsed(cycleDetailSection, false); // a newly picked cycle should never open minimized
    if (lastChartSnapshot) restoreBaseChart();
    renderSpendingChart();
  }

  function unpinCycle() {
    pinnedCycle = null;
    pinnedRows = null;
    cycleDetailSection.classList.add('hidden');
    if (lastChartSnapshot) restoreBaseChart();
    renderSpendingChart();
  }

  function downloadPinnedCsv() {
    if (!pinnedRows) return;
    const columns = detailColumns();
    const lines = [columns.map((c) => c.label).join(',')];
    pinnedRows.forEach((r) => lines.push(columns.map((c) => c.csv(r)).join(',')));

    const url = URL.createObjectURL(new Blob([lines.join('\n') + '\n'], { type: 'text/csv' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `sequence-risk-${pinnedCycle.startKey}-${lastRunConfig.years}yr.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  // Minimize/expand for the panels under the chart: the header stays, the
  // scrolling body below it is hidden.
  function setCollapsed(panel, collapsed) {
    panel.classList.toggle('collapsed', collapsed);
    panel.querySelector('.panel-toggle').setAttribute('aria-expanded', String(!collapsed));
  }
  document.querySelectorAll('.collapsible .panel-toggle').forEach((button) => {
    button.addEventListener('click', () => {
      const panel = button.closest('.collapsible');
      setCollapsed(panel, !panel.classList.contains('collapsed'));
    });
  });

  cycleDownloadButton.addEventListener('click', downloadPinnedCsv);
  cycleClearButton.addEventListener('click', unpinCycle);
  failureListEl.addEventListener('click', (e) => {
    const item = e.target.closest('.failure-list-item');
    if (!item || !lastRunCycles) return;
    pinCycle(lastRunCycles[Number(item.dataset.startIdx)]);
    cycleDetailSection.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });

  // Index/price levels as uploaded — up to 2 decimals, no currency sign,
  // since a CPI level or a total-return index isn't a dollar amount.
  function formatPrice(value) {
    return value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  function formatMonthKey(key) {
    const [y, m] = key.split('-').map(Number);
    return `${MONTH_NAMES[m - 1]} ${y}`;
  }

  // Builds the value <-> [0,1] mapping the chart draws against, in either
  // linear or log mode — isolating the one real difference between the two
  // (how a dollar value maps to a vertical position) so drawResultsChart
  // and drawCycleDensity don't need to know which mode is active.
  // The value range every trajectory covers: lowest, highest, and lowest
  // positive balance (the log-mode floor). Kept apart from the mapper so a
  // spending-slider drag can hold the axis (see chartExtents).
  function trajectoryExtents(cycles) {
    let yMin = 0;
    let yMax = 0;
    let floor = Infinity;
    for (const c of cycles) {
      const t = c.trajectory;
      for (let i = 0; i < t.length; i++) {
        const v = t[i];
        if (v < yMin) yMin = v;
        if (v > yMax) yMax = v;
        if (v > 0 && v < floor) floor = v;
      }
    }
    return { yMin, yMax, floor };
  }

  function buildYMapper(cycles, useLog, extents = trajectoryExtents(cycles)) {
    const { yMin, yMax } = extents;

    if (!useLog) {
      const pad = (yMax - yMin) * 0.05 || 1;
      const lo = yMin - pad;
      const hi = yMax + pad;
      const range = hi - lo || 1;
      return {
        log: false,
        lo,
        hi,
        toUnit: (v) => (v - lo) / range,
        ticks: (count) => {
          const out = [];
          for (let i = 0; i <= count; i++) out.push(lo + (i / count) * range);
          return out;
        },
      };
    }

    // Log mode: $0 and negative balances have no position on a log axis.
    // They're clamped to the smallest positive balance seen anywhere in
    // the data, so a failed cycle's negative dip still shows — flattened
    // into the bottom row — instead of silently vanishing.
    let floor = extents.floor;
    if (!isFinite(floor)) floor = 1; // degenerate case: every cycle started at/below $0
    const hi = Math.max(yMax * 1.05, floor * 10);
    const logLo = Math.log10(floor);
    const logHi = Math.log10(hi);
    const range = logHi - logLo || 1;
    return {
      log: true,
      lo: floor,
      hi,
      toUnit: (v) => (Math.log10(Math.max(v, floor)) - logLo) / range,
      ticks: (count) => logTickValues(floor, hi, count),
    };
  }

  // Nice 1/2/5-per-decade log tick values (plain powers of ten alone would
  // skip straight from, say, $1M to $10M with nothing in between) —
  // coarsens to fewer steps per decade as the domain spans more of them,
  // so a wide range doesn't produce an unreadable wall of labels.
  function logTickValues(lo, hi, maxTicks) {
    if (!(lo > 0) || !(hi > lo)) return [lo, hi];
    const decades = Math.log10(hi / lo);
    const tiers = [[1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 2, 5], [1, 5], [1]];
    const startTier = decades > 4 ? 2 : decades > 1.5 ? 1 : 0;
    const startExp = Math.floor(Math.log10(lo));
    const endExp = Math.ceil(Math.log10(hi));
    for (let tier = startTier; tier < tiers.length; tier++) {
      const ticks = [];
      for (let exp = startExp; exp <= endExp; exp++) {
        for (const m of tiers[tier]) {
          const v = m * Math.pow(10, exp);
          if (v >= lo && v <= hi) ticks.push(v);
        }
      }
      if (ticks.length <= maxTicks || tier === tiers.length - 1) return ticks;
    }
    return [];
  }

  // Renders cycle density as one <canvas> raster (not per-point SVG/DOM
  // elements) so a chart with hundreds or thousands of overlapping cycles
  // stays fast and doesn't bloat the page with interactive chart machinery
  // it doesn't need here — this view is a static image, not a hoverable
  // chart.
  function drawResultsChart(cycles, years) {
    const dpr = window.devicePixelRatio || 1;
    const cssWidth = resultsCanvas.parentElement.clientWidth - 16;
    // Most of the window: the settings sit beside the chart, not above it.
    // The canvas's own top within its card (under the controls and the
    // stats strip) plus the page header and section title above the card.
    const cssHeight = Math.round(Math.max(380, Math.min(900, window.innerHeight - resultsCanvas.offsetTop - 140)));
    resultsCanvas.style.width = cssWidth + 'px';
    resultsCanvas.style.height = cssHeight + 'px';
    resultsCanvas.width = Math.round(cssWidth * dpr);
    resultsCanvas.height = Math.round(cssHeight * dpr);
    const ctx = resultsCanvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const margin = { top: 16, right: 16, bottom: 32, left: 80 };
    const innerWidth = cssWidth - margin.left - margin.right;
    const innerHeight = cssHeight - margin.top - margin.bottom;

    ctx.fillStyle = '#17191f'; // --surface
    ctx.fillRect(0, 0, cssWidth, cssHeight);
    if (innerWidth <= 0 || innerHeight <= 0) return;

    const useLog = chartLogToggle.checked;
    const mapper = buildYMapper(cycles, useLog, chartExtents(cycles));
    const xForMonth = (m) => margin.left + (m / (cycles[0].trajectory.length - 1)) * innerWidth;
    const yForValue = (v) => margin.top + innerHeight - mapper.toUnit(v) * innerHeight;

    // Gridlines + Y axis labels
    const yTickCount = Math.max(3, Math.floor(innerHeight / 50));
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.fillStyle = '#adafb8'; // --text-secondary
    ctx.font = '11px "Google Sans", Roboto, Arial, sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    mapper.ticks(yTickCount).forEach((v) => {
      const y = yForValue(v);
      ctx.beginPath();
      ctx.moveTo(margin.left, y);
      ctx.lineTo(margin.left + innerWidth, y);
      ctx.stroke();
      ctx.fillText(formatDollarsCompact(v), margin.left - 8, y);
    });

    // X axis labels (years into retirement)
    const xTickCount = Math.min(years, Math.max(2, Math.floor(innerWidth / 70)));
    const xTickStep = Math.max(1, Math.round(years / xTickCount));
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let yr = 0; yr <= years; yr += xTickStep) {
      const x = xForMonth(yr * 12);
      ctx.fillText(String(yr), x, margin.top + innerHeight + 8);
    }
    ctx.fillText('Years into retirement', margin.left + innerWidth / 2, margin.top + innerHeight + 22);

    drawCycleDensity(ctx, cycles, margin, innerWidth, innerHeight, mapper);

    // Zero reference line — the failure threshold. Only meaningful in
    // linear mode; log mode has no position for $0 (see buildYMapper),
    // so it's skipped there in favor of the note next to the toggle.
    if (!useLog) {
      ctx.strokeStyle = 'rgba(255,255,255,0.35)';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(margin.left, yForValue(0));
      ctx.lineTo(margin.left + innerWidth, yForValue(0));
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Snapshot the finished base chart (pre-hover) and remember the
    // geometry/data hover needs, so hovering is just a cheap restore +
    // overlay instead of a full re-render (or worse, re-binning density).
    lastChartSnapshot = ctx.getImageData(0, 0, resultsCanvas.width, resultsCanvas.height);
    lastChartGeometry = { margin, innerWidth, innerHeight, mapper, monthCount: cycles[0].trajectory.length, cycles };
    lockedCycle = null;
    chartTooltip.classList.add('hidden');
    if (pinnedCycle) restoreBaseChart(); // a log-toggle or resize redraw keeps the pinned line
  }

  // Plots cycle density rather than individual strokes: with hundreds or
  // thousands of overlapping cycles, stacking semi-transparent lines
  // either washes out to a flat blob wherever many lines cross the same
  // few pixels, or stays too faint to read where they don't — it doesn't
  // actually scale as a way to *see* density. This bins every trajectory
  // into a month x value-bucket grid instead (counted separately for
  // survived, below-floor and ran-out cycles) and paints each bin's own color — a blend
  // of green/amber/red by that mix, at an intensity reflecting
  // how crowded that bin is relative to the *other bins in the same
  // month* (not the whole grid): month 0 is identical for every cycle by
  // construction, so a single global peak would make every later, more
  // spread-out month look faint by comparison. Per-month normalization
  // keeps each point in time independently readable.
  function drawCycleDensity(ctx, cycles, margin, innerWidth, innerHeight, mapper) {
    const monthCount = cycles[0].trajectory.length;
    const yBins = Math.max(20, Math.min(220, Math.round(innerHeight / 3)));
    const survivedCounts = new Uint32Array(monthCount * yBins);
    const floorCounts = new Uint32Array(monthCount * yBins);
    const failedCounts = new Uint32Array(monthCount * yBins);

    cycles.forEach((c) => {
      const counts = { ok: survivedCounts, floor: floorCounts, out: failedCounts }[outcome(c)];
      c.trajectory.forEach((v, m) => {
        let bin = Math.floor(mapper.toUnit(v) * yBins);
        if (bin < 0) bin = 0;
        if (bin >= yBins) bin = yBins - 1;
        counts[m * yBins + bin]++;
      });
    });

    const colWidth = innerWidth / monthCount;
    const rowHeight = innerHeight / yBins;
    const MIN_ALPHA = 0.1; // even a lone outlier cycle stays visible, just faint
    const GAMMA = 0.5; // compresses the dynamic range so moderately-dense bins don't look empty next to the single densest one

    for (let m = 0; m < monthCount; m++) {
      let colMax = 0;
      for (let b = 0; b < yBins; b++) {
        const total = survivedCounts[m * yBins + b] + floorCounts[m * yBins + b] + failedCounts[m * yBins + b];
        if (total > colMax) colMax = total;
      }
      if (colMax === 0) continue;

      for (let b = 0; b < yBins; b++) {
        const s = survivedCounts[m * yBins + b];
        const f = failedCounts[m * yBins + b];
        const w = floorCounts[m * yBins + b];
        const total = s + w + f;
        if (total === 0) continue;

        const mix = (i) => Math.round((OUTCOME_RGB.ok[i] * s + OUTCOME_RGB.floor[i] * w + OUTCOME_RGB.out[i] * f) / total);
        const r = mix(0);
        const g = mix(1);
        const bl = mix(2);
        const alpha = MIN_ALPHA + (1 - MIN_ALPHA) * Math.pow(total / colMax, GAMMA);

        ctx.fillStyle = `rgba(${r},${g},${bl},${alpha.toFixed(3)})`;
        const x = margin.left + m * colWidth;
        const y = margin.top + innerHeight - (b + 1) * rowHeight;
        // Slight horizontal overlap (+1px) avoids sub-pixel seams between
        // adjacent month columns at non-integer scale factors.
        ctx.fillRect(x, y, colWidth + 1, rowHeight + 0.5);
      }
    }
  }

  function formatDollars(value) {
    const sign = value < 0 ? '-' : '';
    return `${sign}$${Math.round(Math.abs(value)).toLocaleString()}`;
  }

  // Abbreviated axis-label form ("$1.2M", "-$350k") — full formatDollars()
  // would crowd the Y axis at the tick density a chart this tall needs.
  function formatDollarsCompact(value) {
    const sign = value < 0 ? '-' : '';
    const abs = Math.abs(value);
    if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(abs >= 1e7 ? 0 : 1)}M`;
    if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(abs >= 1e4 ? 0 : 1)}k`;
    return `${sign}$${Math.round(abs)}`;
  }

  window.addEventListener('resize', () => {
    if (!resultsSection.classList.contains('hidden') && lastRunCycles) {
      drawResultsChart(lastRunCycles, lastRunYears);
    }
  });

  // ---------------------------------------------------------------------
  // Remembered settings: every setting, spending changes included, is kept
  // in this browser's localStorage while "Remember the files and my
  // settings on this device" is on (the same switch that keeps the data
  // files, data/data.js), and put back on the next visit.
  // ---------------------------------------------------------------------
  const SETTINGS_KEY = 'lab-seq-settings';
  const settingsSavedEl = document.getElementById('settings-saved');
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); return true; } catch { return false; } },
    del: (k) => { try { localStorage.removeItem(k); } catch { /* storage off */ } },
  };
  const remembering = () => store.get('lab-remember') !== '0';

  function collectSettings() {
    return {
      v: 1,
      initialPortfolio: initialPortfolioInput.value,
      years: yearsInput.value,
      spending: spendingInput.value,
      spendMax: spendSliderMax.value,
      realYield: realYieldInput.value,
      alloc: [allocStockInput.value, allocBondInput.value, allocInflationInput.value],
      rule: withdrawalRule(),
      rebalance: rebalanceFreqInput.value,
      incomes: incomes.map((c) => ({ ...c })),
      changes: spendChanges.map((c) => ({ ...c })),
      strategy: { ...strategy },
    };
  }

  function applySettings(o) {
    if (!o || o.v !== 1) return;
    const put = (input, v) => { if (v !== undefined && v !== null) input.value = v; };
    put(initialPortfolioInput, o.initialPortfolio);
    put(yearsInput, o.years);
    put(spendingInput, o.spending);
    put(spendSliderMax, o.spendMax);
    put(realYieldInput, o.realYield);
    if (Array.isArray(o.alloc)) [allocStockInput, allocBondInput, allocInflationInput].forEach((el, i) => put(el, o.alloc[i]));
    const rule = o.rule && document.querySelector(`input[name="withdrawal-rule"][value="${o.rule}"]`);
    if (rule) rule.checked = true;
    put(rebalanceFreqInput, o.rebalance);
    const load = (list, saved) => {
      list.length = 0;
      saved.forEach((c) => list.push({
        more: c.more !== false,
        amount: Math.max(0, Number(c.amount) || 0),
        startYear: Math.max(1, Math.round(Number(c.startYear)) || 1),
        years: Math.max(0, Math.round(Number(c.years)) || 0),
        adjusted: c.adjusted !== false,
        extra: Math.min(EXTRA_LIMIT, Math.max(-EXTRA_LIMIT, Number(c.extra) || 0)),
        note: String(c.note || '').slice(0, 40),
        slot: Number.isInteger(c.slot) ? c.slot : 0,
      }));
    };
    // Settings saved before there could be several incomes hold just one.
    const old = o.income && { ...newIncome(), amount: o.income.amount, startYear: (Number(o.income.start) || 0) + 1, adjusted: !!o.income.adjusted };
    load(incomes, Array.isArray(o.incomes) ? o.incomes : old ? [old] : [newIncome()]);
    load(spendChanges, Array.isArray(o.changes) ? o.changes : []);
    renderFlows();
    const st = o.strategy || {};
    const num = (v, lo, hi, dflt) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.min(hi, Math.max(lo, Number(v))) : dflt);
    Object.assign(strategy, {
      kind: st.kind === 'gk' ? 'gk' : 'fixed',
      upper: num(st.upper, 0.01, 2, GK_DEFAULTS.upper),
      lower: num(st.lower, 0.01, 0.99, GK_DEFAULTS.lower),
      cut: num(st.cut, 0.01, 0.9, GK_DEFAULTS.cut),
      raise: num(st.raise, 0.01, 2, GK_DEFAULTS.raise),
      freeze: st.freeze !== undefined ? !!st.freeze : GK_DEFAULTS.freeze,
      noCutYears: Math.round(num(st.noCutYears, 0, 100, GK_DEFAULTS.noCutYears)),
      floor: num(st.floor, 0, 1, 0),
    });
    syncStrategyControls();
    applyRule();
  }

  // Saved a moment after the last change, not on every slider frame.
  let saveTimer = 0;
  function saveSettings() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (!remembering()) {
        store.del(SETTINGS_KEY);
        settingsSavedEl.textContent = '';
        return;
      }
      settingsSavedEl.textContent = store.set(SETTINGS_KEY, JSON.stringify(collectSettings())) ? 'Settings remembered on this device' : '';
    }, 300);
  }

  renderFlows();
  syncStrategyControls();
  const DEFAULT_SETTINGS = collectSettings();
  document.getElementById('settings-reset').addEventListener('click', () => {
    applySettings(DEFAULT_SETTINGS);
    refreshDerivedState();
  });
  // Turning "remember" off forgets the settings too; on saves them now.
  document.getElementById('data-remember')?.addEventListener('change', saveSettings);

  if (remembering()) {
    try { applySettings(JSON.parse(store.get(SETTINGS_KEY) || 'null')); } catch { /* unreadable: keep defaults */ }
  }

  // Initial paint: shows the correct starting total and the "load data"
  // prompt (or, with remembered files, the backtest).
  refreshDerivedState();

  // What optimizer-ui.js needs from this page: shared formatters and a way
  // to backtest one allocation it found.
  window.SeqRiskApp = {
    formatMonthKey,
    formatDollars,
    formatDollarsCompact,
    describeSpendingSetup,
    showStatus(text, kind) {
      runStatusEl.textContent = text;
      runStatusEl.classList.toggle('error', kind === 'error');
      runStatusEl.classList.toggle('ready', kind === 'ready');
    },
    setRunning(running) {
      runButton.disabled = running || !!readinessBlocker();
    },
    backtestAllocation(s, b, i) {
      allocStockInput.value = s;
      allocBondInput.value = b;
      allocInflationInput.value = i;
      document.querySelector('input[name="run-mode"][value="backtest"]').checked = true;
      applyMode();
      // Not refreshDerivedState(): the map stays up above, still valid for
      // every input except which allocation is "yours".
      updateAllocTotal();
      updateRunStatus();
      if (window.SeqRiskOptimizer) window.SeqRiskOptimizer.setYours([s, b, i]);
      runButton.click();
      resultsSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
    },
  };
})();
