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

  const fileInputs = {
    stock: document.getElementById('csv-stock'),
    bond: document.getElementById('csv-bond'),
    inflation: document.getElementById('csv-inflation'),
  };
  const fileLabels = {
    stock: document.getElementById('label-stock'),
    bond: document.getElementById('label-bond'),
    inflation: document.getElementById('label-inflation'),
  };
  const statusCards = {
    stock: document.getElementById('status-stock'),
    bond: document.getElementById('status-bond'),
    inflation: document.getElementById('status-inflation'),
  };
  const statusNames = {
    stock: document.getElementById('status-stock-name'),
    bond: document.getElementById('status-bond-name'),
    inflation: document.getElementById('status-inflation-name'),
  };
  const statusRanges = {
    stock: document.getElementById('status-stock-range'),
    bond: document.getElementById('status-bond-range'),
    inflation: document.getElementById('status-inflation-range'),
  };

  const commonRangeEl = document.getElementById('common-range');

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
  const incomeAmountInput = document.getElementById('income-amount');
  const incomeStartInput = document.getElementById('income-start');
  const incomeAdjustedInput = document.getElementById('income-adjusted');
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

  function drawChartHover(cycle, m, locked) {
    const ctx = restoreBaseChart();

    const { margin, innerWidth, innerHeight, mapper, monthCount } = lastChartGeometry;
    const xForMonth = (mm) => margin.left + (mm / (monthCount - 1)) * innerWidth;
    const yForValue = (v) => margin.top + innerHeight - mapper.toUnit(v) * innerHeight;
    const color = cycle.failed ? '#ffa9af' : '#90e58c';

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
      <div class="tooltip-year">Year ${yearsIn} of retirement${cycle.failed ? ' · failed' : ''}</div>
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

  function loadSeries(key, file) {
    const reader = new FileReader();
    reader.onload = (event) => {
      const parsed = parseCSV(event.target.result);
      if (!parsed.length) {
        alert('No valid date/value rows found in that CSV.');
        return;
      }

      if (key === 'stock') stock = { fileName: file.name, data: parsed };
      if (key === 'bond') bond = { fileName: file.name, data: parsed };
      if (key === 'inflation') inflation = { fileName: file.name, data: parsed };

      fileLabels[key].classList.add('loaded');
      statusCards[key].classList.remove('hidden');
      statusNames[key].textContent = file.name;
      statusRanges[key].textContent = formatSeriesRange(parsed);

      lastRunTimelineRaw = null; // new data: the shown results can't be rerun live
      refreshDerivedState();
    };
    reader.readAsText(file);
  }

  Object.keys(fileInputs).forEach((key) => {
    fileInputs[key].addEventListener('change', (event) => {
      const file = event.target.files[0];
      if (!file) return;
      loadSeries(key, file);
    });
  });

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
  [incomeAmountInput, incomeStartInput].forEach((input) => input.addEventListener('input', refreshDerivedState));
  incomeAdjustedInput.addEventListener('change', refreshDerivedState);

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
    updateCommonRangeDisplay();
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

  function updateCommonRangeDisplay() {
    const range = commonRange();
    if (!range) {
      commonRangeEl.classList.add('hidden');
      return;
    }
    commonRangeEl.classList.remove('hidden');
    if (range.invalid) {
      commonRangeEl.classList.add('invalid');
      commonRangeEl.textContent = 'The uploaded series don’t share any overlapping dates — a backtest isn’t possible with this data.';
      return;
    }
    commonRangeEl.classList.remove('invalid');
    const years = (range.end - range.start) / MS_PER_YEAR;
    commonRangeEl.textContent =
      `Common backtest range: ${formatFullDate(range.start)} – ${formatFullDate(range.end)} (${years.toFixed(1)} years of overlapping data)`;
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

    const incomeAmount = incomeAmountInput.value;
    if (incomeAmount !== '' && !(Number(incomeAmount) >= 0)) return 'Additional income must be $0 or more.';
    if (Number(incomeAmount) > 0) {
      const start = incomeStartInput.value;
      if (start === '' || !(Number(start) >= 0)) return 'Enter how many years into retirement the additional income starts (0 = right away).';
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

  function parseCSV(text) {
    const lines = text.split(/\r\n|\n|\r/).map((line) => line.trim()).filter(Boolean);
    const rows = lines.map(splitCSVLine);

    let startIndex = 0;
    if (rows.length) {
      const [firstDate, firstValue] = rows[0];
      if (isNaN(Date.parse(firstDate)) || isNaN(parseNumber(firstValue))) {
        startIndex = 1;
      }
    }

    const parsed = [];
    for (let i = startIndex; i < rows.length; i++) {
      const [rawDate, rawValue] = rows[i];
      if (rawDate === undefined || rawValue === undefined) continue;
      const date = parseFlexibleDate(rawDate);
      const price = parseNumber(rawValue);
      if (isNaN(date.getTime()) || isNaN(price)) continue;
      parsed.push({ date, price });
    }

    parsed.sort((a, b) => a.date - b.date);
    return parsed;
  }

  function splitCSVLine(line) {
    return line.split(',').map((cell) => cell.trim().replace(/^"|"$/g, ''));
  }

  function parseNumber(value) {
    if (value === undefined) return NaN;
    return parseFloat(String(value).replace(/[$,]/g, ''));
  }

  // Bare "YYYY-MM-DD" strings are parsed by `new Date()` as UTC midnight,
  // which can shift to the previous day once rendered in a timezone behind
  // UTC. Parse date-only strings as local dates instead to avoid that.
  function parseFlexibleDate(value) {
    const isoDateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value).trim());
    if (isoDateOnly) {
      const [, year, month, day] = isoDateOnly;
      return new Date(Number(year), Number(month) - 1, Number(day));
    }
    return new Date(value);
  }

  function formatSeriesRange(data) {
    const start = data[0].date;
    const end = data[data.length - 1].date;
    return `${formatFullDate(start)} – ${formatFullDate(end)} (${data.length} points)`;
  }

  function formatFullDate(date) {
    return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: '2-digit' });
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
  // let the mix drift by design. income is null when none is entered.
  function readConfig() {
    const rule = withdrawalRule();
    const incomeAnnual = Number(incomeAmountInput.value) || 0;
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
      income: incomeAnnual > 0
        ? {
          annual: incomeAnnual,
          startYears: Number(incomeStartInput.value) || 0,
          startMonth: Math.round((Number(incomeStartInput.value) || 0) * 12),
          inflationAdjusted: incomeAdjustedInput.checked,
        }
        : null,
    };
  }

  // Reduces each series to one price per calendar month (the last data
  // point seen in that month, so daily/weekly data downsamples cleanly),
  // keyed "YYYY-MM" so differing day-of-month between series doesn't
  // prevent a match.
  function toMonthlyMap(data) {
    const map = new Map();
    for (const d of data) {
      const key = `${d.date.getFullYear()}-${String(d.date.getMonth() + 1).padStart(2, '0')}`;
      map.set(key, d.price);
    }
    return map;
  }

  // Builds one shared monthly timeline from the three uploads: the
  // calendar months present in all three, sorted chronologically, each
  // paired with that month's stock/bond/inflation price and — derived
  // right here, on this same monthly grid — the synthetic inflation-
  // adjusted bond price (inflation compounded forward one extra month at
  // the user's real-yield APY each step: a fixed (1+realYield)^(1/12)
  // per month, duration-less like an I-bond). Returns { gap: true, keys,
  // atIndex } instead if the matched months aren't contiguous (a missing
  // month would otherwise silently get treated as a single one-month
  // return spanning a longer gap).
  function buildMonthlyTimeline() {
    const stockMap = toMonthlyMap(stock.data);
    const bondMap = toMonthlyMap(bond.data);
    const inflMap = toMonthlyMap(inflation.data);
    const keys = [...stockMap.keys()].filter((k) => bondMap.has(k) && inflMap.has(k)).sort();

    for (let i = 1; i < keys.length; i++) {
      const [py, pm] = keys[i - 1].split('-').map(Number);
      const [cy, cm] = keys[i].split('-').map(Number);
      if (py * 12 + pm + 1 !== cy * 12 + cm) {
        return { gap: true, keys, atIndex: i };
      }
    }

    const stockPrices = keys.map((k) => stockMap.get(k));
    const bondPrices = keys.map((k) => bondMap.get(k));
    const inflPrices = keys.map((k) => inflMap.get(k));

    const n = keys.length - 1; // number of one-month steps between points
    const stockReturns = new Array(n);
    const bondReturns = new Array(n);
    const inflGrowth = new Array(n); // inflation's own month-over-month growth factor
    for (let i = 0; i < n; i++) {
      stockReturns[i] = stockPrices[i + 1] / stockPrices[i] - 1;
      bondReturns[i] = bondPrices[i + 1] / bondPrices[i] - 1;
      inflGrowth[i] = inflPrices[i + 1] / inflPrices[i];
    }

    return { keys, stockPrices, bondPrices, inflPrices, stockReturns, bondReturns, inflGrowth };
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
    const inc = config.income
      ? { rate: config.income.annual, startMonth: config.income.startMonth, adjusted: config.income.inflationAdjusted }
      : null;

    let spending = config.annualSpending / 12;
    let infl = 1;
    const b = [
      (config.initialPortfolio * config.allocStock) / 100,
      (config.initialPortfolio * config.allocBond) / 100,
      (config.initialPortfolio * config.allocInflation) / 100,
    ];

    let failed = false;
    let failedAtMonth = null;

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
        b[0] *= 1 + stockReturns[si];
        b[1] *= 1 + bondReturns[si];
        b[2] *= 1 + synthReturns[si];
        spending *= inflGrowth[si];
        infl *= inflGrowth[si];
      }

      const income = Core.incomeAt(inc, m, infl);
      Core.withdraw(b, spending - income, rule);

      const totalAfterWithdrawal = b[0] + b[1] + b[2];
      trajectory[m + 1] = totalAfterWithdrawal;
      if (totalAfterWithdrawal > balPeak) balPeak = totalAfterWithdrawal;
      else balMaxDD = Math.max(balMaxDD, Math.min(1, 1 - totalAfterWithdrawal / balPeak));
      if (totalAfterWithdrawal <= 0 && !failed) {
        failed = true;
        failedAtMonth = m; // first month it happened — matches timeline index startIdx + m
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
          spending,
          income,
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
    return { trajectory, endingBalance: trajectory[cycleMonths], failed, failedAtMonth, risk, balMaxDD };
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
      const failedKey = result.failedAtMonth !== null ? timeline.keys[s + result.failedAtMonth] : null;
      cycles.push({ startIdx: s, startKey: timeline.keys[s], failedKey, ...result });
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
      <div class="headline">This backtest found ${numCycles} possible ${config.years}-year period${numCycles === 1 ? '' : 's'} in the available data, starting with a portfolio of ${formatDollars(config.initialPortfolio)} and spending ${formatDollars(config.annualSpending)}/year thereafter (adjusted for inflation).</div>
      <div>${describeSpendingSetup(config)}</div>
      <div>The lowest and highest portfolio balance at the end of your retirement was ${formatDollars(min)} to ${formatDollars(max)}, with an average at the end of ${formatDollars(avg)}.</div>
      <div>Failure means the portfolio was depleted (hit $0 or below) at any point before the end of the ${config.years} years. ${numFailed} of ${numCycles} cycles failed, for a success rate of
        <span class="success-rate ${successRate >= 80 ? 'good' : successRate < 50 ? 'bad' : ''}">${successRate.toFixed(1)}%</span>.
      </div>
    `;

    const failedCycles = cycles.filter((c) => c.failed);
    if (failedCycles.length) {
      failureListTitleEl.textContent = `Failed cycles (${failedCycles.length}) — start date → date it went to $0 or below`;
      failureListEl.innerHTML = failedCycles
        .map((c) => `<div class="failure-list-item" data-start-idx="${c.startIdx}" title="Show month-by-month detail">${formatMonthKey(c.startKey)}<span class="arrow">→</span>${formatMonthKey(c.failedKey)}</div>`)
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
    showChartStats(cycles, successRate, { min, max, avg });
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
    selectedReturnBin = null; // a new run means new bins
    drawReturnHistograms(run.timeline);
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
  const liveIncome = document.getElementById('live-income');
  const liveIncomeValue = document.getElementById('live-income-value');
  const liveIncomeStart = document.getElementById('live-income-start');
  const liveIncomeStartValue = document.getElementById('live-income-start-value');
  const liveIncomeAdjusted = document.getElementById('live-income-adjusted');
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
  function showChartStats(cycles, rate, { min, max, avg }) {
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
    chartStatsEl.innerHTML = `
      <div class="cs-group">
        ${tile('Success rate', `<strong class="${cls}">${rate.toFixed(1)}%</strong>`, 'Share of starting months whose money lasted the whole retirement.', 'cs-big')}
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
      </div>`;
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
    const income = config.income ? config.income.annual : 0;
    liveIncome.max = Math.max(100000, Math.ceil((config.initialPortfolio * 0.1) / 1000) * 1000, Math.ceil(income / 1000) * 1000);
    set(liveIncome, income);
    liveIncomeValue.textContent = income ? `${formatDollars(income)}/yr` : 'none';
    const start = Number(incomeStartInput.value) || 0;
    liveIncomeStart.max = config.years;
    set(liveIncomeStart, start);
    liveIncomeStartValue.textContent = `${start} year${start === 1 ? '' : 's'}`;
    liveIncomeStart.disabled = !income;
    liveIncomeAdjusted.checked = incomeAdjustedInput.checked;
    liveIncomeAdjusted.disabled = !income;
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
  toForm(liveIncome, 'input', () => {
    incomeAmountInput.value = Number(liveIncome.value) || ''; // 0 = none, as a blank box is
  });
  toForm(liveIncomeStart, 'input', () => { incomeStartInput.value = liveIncomeStart.value; });
  toForm(liveIncomeAdjusted, 'change', () => { incomeAdjustedInput.checked = liveIncomeAdjusted.checked; });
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

  const dragSliders = [livePortfolio, spendSlider, ...allocSliders, liveYears, liveYield, liveIncome, liveIncomeStart];
  dragSliders.forEach((slider) => slider.addEventListener('pointerdown', () => {
    if (lastRunCycles && !resultsSection.classList.contains('hidden')) dragExtents = trajectoryExtents(lastRunCycles);
    allocAtDragStart = currentAlloc();
  }));
  const endDrag = () => {
    allocAtDragStart = null;
    if (!dragExtents) return;
    dragExtents = null;
    if (liveFrame) cancelAnimationFrame(liveFrame);
    flushLive(); // final values, axis refit
  };
  dragSliders.forEach((slider) => slider.addEventListener('change', endDrag));
  window.addEventListener('pointerup', endDrag);

  // One sentence on the spending rule and any extra income, shared with
  // the optimizer's summary.
  function describeSpendingSetup(config) {
    const ruleText = {
      prorata: `Spending was taken from all three assets in proportion to their size, ${config.rebalanceEveryMonths ? 'with rebalancing' : 'with no rebalancing'}.`,
      'infl-first': 'Spending was taken from inflation-adjusted bonds first, then bonds, then stocks, with no rebalancing.',
      'bond-first': 'Spending was taken from bonds first, then inflation-adjusted bonds, then stocks, with no rebalancing.',
      'bonds-even': 'Spending was taken from bonds and inflation-adjusted bonds equally (either one covers the other once it runs out), then stocks, with no rebalancing.',
    }[config.withdrawalRule];
    if (!config.income) return ruleText;
    const inc = config.income;
    const when = inc.startMonth === 0 ? 'from the start' : `starting ${inc.startYears} year${inc.startYears === 1 ? '' : 's'} in`;
    const how = inc.inflationAdjusted ? 'in today’s dollars, raised with inflation' : 'a fixed amount, not raised with inflation';
    return `${ruleText} Additional income of ${formatDollars(inc.annual)}/year (${how}) is received ${when}; only spending above it comes out of the portfolio, and any surplus is added to it.`;
  }

  // ---------------------------------------------------------------------
  // Real return histograms
  // ---------------------------------------------------------------------

  // Every rolling window of the chosen holding period over the full common
  // monthly timeline (not just the retirement-length cycles), so the
  // distributions describe the loaded data itself. Real = the asset's growth
  // divided by inflation's growth over the same window. One period is shown
  // at a time, picked with a slider (1–11 months in monthly steps, then 1–60
  // years in yearly steps); by default the return axis stays put as the
  // slider moves, so the shapes can be compared directly.
  const PERIOD_STOPS = d3.range(1, 12).concat(d3.range(1, 61).map((y) => y * 12));
  const periodLabel = (m) => (m < 12 ? `${m} month${m === 1 ? '' : 's'}` : `${m / 12} year${m === 12 ? '' : 's'}`);

  const returnsGridEl = document.getElementById('returns-grid');
  const returnsSubtitleEl = document.getElementById('returns-subtitle');
  const returnsTooltip = document.getElementById('returns-tooltip');
  const returnsAnnualizeToggle = document.getElementById('returns-annualize');
  const returnsYearsInput = document.getElementById('returns-years');
  const returnsYearsValue = document.getElementById('returns-years-value');
  const returnsXmin = document.getElementById('returns-xmin');
  const returnsXmax = document.getElementById('returns-xmax');
  const returnsXreset = document.getElementById('returns-xreset');
  const returnsRangeEl = document.getElementById('returns-range');
  const returnsLoSlider = document.getElementById('returns-lo');
  const returnsHiSlider = document.getElementById('returns-hi');
  const returnsRangeFill = document.getElementById('returns-range-fill');
  const returnsYfixed = document.getElementById('returns-yfixed');

  // The bar whose periods are listed under the chart, kept as plain values
  // ({ months, seriesName, binIndex }) so a resize redraw can reopen it.
  // Bins change with the period, axis and annualize setting, so changing
  // any of those clears it.
  let selectedReturnBin = null;
  // Rolling returns for every period, per run and annualize setting.
  let returnsCache = null;
  // A range the user set (fractions), or null for the default.
  let returnsCustomRange = null;

  function redrawReturns({ keepSelection = false } = {}) {
    if (!keepSelection) selectedReturnBin = null;
    if (lastRunTimeline) drawReturnHistograms(lastRunTimeline);
  }

  returnsAnnualizeToggle.addEventListener('change', () => {
    returnsCustomRange = null; // total and annualized returns need very different ranges
    redrawReturns();
  });
  returnsYearsInput.addEventListener('input', () => redrawReturns());
  document.querySelectorAll('input[name="returns-xmode"]').forEach((el) => el.addEventListener('change', () => redrawReturns()));
  returnsYfixed.addEventListener('change', () => redrawReturns());
  // Two-thumb range slider for the axis; the thumbs can't cross.
  [returnsLoSlider, returnsHiSlider].forEach((el) => el.addEventListener('input', () => {
    let lo = +returnsLoSlider.value, hi = +returnsHiSlider.value;
    const gap = 2;
    if (hi - lo < gap) {
      if (el === returnsLoSlider) lo = hi - gap; else hi = lo + gap;
      returnsLoSlider.value = lo;
      returnsHiSlider.value = hi;
    }
    returnsCustomRange = [lo / 100, hi / 100];
    redrawReturns();
  }));
  [returnsXmin, returnsXmax].forEach((el) => el.addEventListener('change', () => {
    const lo = parseFloat(returnsXmin.value);
    const hi = parseFloat(returnsXmax.value);
    if (Number.isFinite(lo) && Number.isFinite(hi) && hi > lo) returnsCustomRange = [lo / 100, hi / 100];
    redrawReturns();
  }));
  returnsXreset.addEventListener('click', () => {
    returnsCustomRange = null;
    redrawReturns();
  });

  function rollingRealReturns(prices, inflPrices, months, annualize) {
    const out = [];
    for (let i = 0; i + months < prices.length; i++) {
      const growth = (prices[i + months] / prices[i]) / (inflPrices[i + months] / inflPrices[i]);
      out.push(annualize ? Math.pow(growth, 12 / months) - 1 : growth - 1);
    }
    return out;
  }

  function formatReturnPct(r, digits = 1) {
    const v = r * 100;
    return `${v > 0 ? '+' : ''}${v.toFixed(digits)}%`;
  }

  function returnsFor(timeline, annualize) {
    if (returnsCache && returnsCache.timeline === timeline && returnsCache.annualize === annualize) return returnsCache;
    const { stockPrices, bondPrices, inflPrices } = timeline;
    // Keep at least 12 windows in the longest period offered.
    const stops = PERIOD_STOPS.filter((m) => m <= stockPrices.length - 13);
    if (!stops.length) stops.push(1);
    const byMonths = {};
    for (const m of stops) {
      byMonths[m] = {
        stock: rollingRealReturns(stockPrices, inflPrices, m, annualize),
        bond: rollingRealReturns(bondPrices, inflPrices, m, annualize),
      };
    }
    // Default axis: the middle 98% of 1-year returns (or of every period's
    // total returns when not annualized), rounded out to 10 points. That's
    // tight enough to see long periods' shapes; the rare extremes beyond it
    // are counted in the end bars. The slider can widen it to every value.
    const pool = annualize
      ? (byMonths[12] || byMonths[stops[stops.length - 1]]).stock.concat((byMonths[12] || byMonths[stops[stops.length - 1]]).bond)
      : stops.flatMap((m) => byMonths[m].stock.concat(byMonths[m].bond));
    const sorted = Float64Array.from(pool).sort();
    const r10 = (v, f) => f(v * 10) / 10;
    const defaultRange = [Math.min(0, r10(d3.quantileSorted(sorted, 0.01), Math.floor)), Math.max(0.1, r10(d3.quantileSorted(sorted, 0.99), Math.ceil))];
    let lo = 0, hi = 0;
    // The range slider spans the 1-year extremes (annualized monthly returns
    // reach well over +1,000%, which would make the slider too coarse to use);
    // wider ranges can still be typed in.
    for (const v of pool) { if (v < lo) lo = v; if (v > hi) hi = v; }
    const fullRange = [r10(lo, Math.floor), r10(hi, Math.ceil)];
    returnsCache = { timeline, annualize, stops, byMonths, defaultRange, fullRange };
    return returnsCache;
  }

  // One bar width for every holding period, so shapes compare directly as the
  // slider moves: about 80 bars across the axis, snapped to a round width.
  // It changes only when the axis range does.
  const BIN_STEPS = [0.0025, 0.005, 0.01, 0.02, 0.025, 0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10];
  function binStep([lo, hi]) {
    const raw = (hi - lo) / 80;
    return BIN_STEPS.find((st) => st >= raw) || BIN_STEPS[BIN_STEPS.length - 1];
  }

  // Bins by window index rather than value, so a clicked bar can name the
  // exact start and end months of every window in it. Values beyond a fixed
  // axis are counted in the end bars rather than dropped.
  function binReturns(vals, domain, step) {
    const [lo, hi] = domain;
    const thresholds = [];
    for (let k = Math.floor(lo / step) + 1; k * step < hi - 1e-9; k++) thresholds.push(+(k * step).toFixed(6));
    return d3.bin().value((i) => Math.min(hi, Math.max(lo, vals[i]))).domain(domain).thresholds(thresholds)(d3.range(vals.length));
  }

  function drawReturnHistograms(timeline) {
    const { keys } = timeline;
    const annualize = returnsAnnualizeToggle.checked;
    const data = returnsFor(timeline, annualize);
    const last = data.stops.length - 1;
    returnsYearsInput.max = last;
    const idx = Math.min(last, Math.max(0, Math.round(+returnsYearsInput.value) || 0));
    returnsYearsInput.value = idx;
    const months = data.stops[idx];
    const h = { months, label: periodLabel(months) };
    returnsYearsValue.textContent = h.label;
    // Tick labels placed at their slider positions (the thumb travels the
    // track minus its own width, hence the side margins in the CSS).
    const ticks = [1, 6, 12].concat(d3.range(60, 721, 60)).filter((m) => data.stops.includes(m));
    if (ticks[ticks.length - 1] !== data.stops[last]) ticks.push(data.stops[last]);
    const tickText = (m) => (m < 12 ? `${m} mo` : m === 12 ? '1 yr' : m === data.stops[last] ? `${m / 12} yrs` : `${m / 12}`);
    document.getElementById('returns-years-ticks').innerHTML = ticks
      .map((m) => `<span style="left:${last ? (data.stops.indexOf(m) / last) * 100 : 0}%">${tickText(m)}</span>`).join('');
    const fixedX = document.querySelector('input[name="returns-xmode"]:checked').value === 'fixed';
    const kind = annualize ? 'annualized' : 'total';

    returnsSubtitleEl.textContent =
      `Every rolling window from ${formatMonthKey(keys[0])} to ${formatMonthKey(keys[keys.length - 1])}, after inflation. ` +
      (annualize
        ? 'Every period shows its annualized return per year (short periods swing widely once annualized).'
        : 'Each window shows its total return over the whole period.') +
      ' Drag the slider to change the holding period. Dashed line = median, solid line = 0%. Windows overlap, so neighboring ones share most of their months.';
    returnsTooltip.classList.add('hidden');
    // Hold the current height while rebuilding: the charts measure their width
    // midway, and that layout would otherwise briefly shorten the page, which
    // makes Safari pull the scroll position (and the slider) around.
    returnsGridEl.style.minHeight = `${returnsGridEl.offsetHeight}px`;
    returnsGridEl.innerHTML = '';

    const { stock: stockVals, bond: bondVals } = data.byMonths[months];

    let domain;
    if (fixedX) {
      domain = returnsCustomRange || data.defaultRange;
    } else {
      const x = d3.scaleLinear().domain(d3.extent(stockVals.concat(bondVals))).nice(8);
      domain = x.domain();
    }
    returnsRangeEl.classList.toggle('disabled', !fixedX);
    returnsXmin.disabled = returnsXmax.disabled = returnsLoSlider.disabled = returnsHiSlider.disabled = !fixedX;
    // Range slider spans every value of every period (and the current axis).
    const sMin = Math.round(Math.min(data.fullRange[0], domain[0]) * 100);
    const sMax = Math.round(Math.max(data.fullRange[1], domain[1]) * 100);
    for (const el of [returnsLoSlider, returnsHiSlider]) { el.min = sMin; el.max = sMax; }
    returnsLoSlider.value = Math.round(domain[0] * 100);
    returnsHiSlider.value = Math.round(domain[1] * 100);
    const pct = (v) => ((v - sMin) / (sMax - sMin)) * 100;
    returnsRangeFill.style.left = `${pct(+returnsLoSlider.value)}%`;
    returnsRangeFill.style.right = `${100 - pct(+returnsHiSlider.value)}%`;
    returnsXreset.disabled = !fixedX || !returnsCustomRange;
    // Show the axis in use (when fitting, the fitted range, for reference).
    if (document.activeElement !== returnsXmin) returnsXmin.value = +(domain[0] * 100).toFixed(1);
    if (document.activeElement !== returnsXmax) returnsXmax.value = +(domain[1] * 100).toFixed(1);
    const x = d3.scaleLinear().domain(domain);

    const step = binStep(domain);
    const stockBins = binReturns(stockVals, domain, step);
    const bondBins = binReturns(bondVals, domain, step);
    // Bar height is the share of windows in the bar, so periods with
    // different window counts compare fairly. Optionally the top of the
    // scale is the tallest bar of any period, so it doesn't move either.
    const fixedY = fixedX && returnsYfixed.checked;
    const barH = (b, n) => b.length / n;
    let yMax = 0;
    if (fixedY) {
      for (const m of data.stops) {
        const d = data.byMonths[m];
        for (const vals of [d.stock, d.bond]) {
          const mx = d3.max(binReturns(vals, domain, step), (b) => b.length) / vals.length;
          if (mx > yMax) yMax = mx;
        }
      }
    } else {
      yMax = Math.max(d3.max(stockBins, (b) => b.length) / stockVals.length, d3.max(bondBins, (b) => b.length) / bondVals.length);
    }
    returnsYfixed.disabled = !fixedX;
    const heightText = `bar height = share of windows · bars ${+(step * 100).toFixed(2)}% wide`;

    const row = document.createElement('div');
    row.className = 'returns-row';
    const heading = document.createElement('div');
    heading.className = 'returns-row-title';
    heading.innerHTML = `<strong>${h.label}</strong><span>${stockVals.length.toLocaleString()} windows · ${kind} real return · ${heightText}</span>`;
    row.appendChild(heading);
    const pair = document.createElement('div');
    pair.className = 'returns-pair';
    row.appendChild(pair);
    const detail = document.createElement('div');
    detail.className = 'returns-detail hidden';
    row.appendChild(detail);
    returnsGridEl.appendChild(row);

    [
      { name: 'Stocks', cls: 'data-stock', color: 'var(--series-stock)', vals: stockVals, bins: stockBins },
      { name: 'Bonds', cls: 'data-bond', color: 'var(--series-bond)', vals: bondVals, bins: bondBins },
    ].forEach((s) => {
      const card = document.createElement('div');
      card.className = 'returns-card';
      const sorted = s.vals.slice().sort((a, b) => a - b);
      const median = d3.quantileSorted(sorted, 0.5);
      const negShare = sorted.filter((v) => v < 0).length / sorted.length;
      const outside = sorted.filter((v) => v < domain[0] || v > domain[1]).length;
      card.innerHTML = `
        <div class="returns-card-header">
          <span class="data-swatch ${s.cls}"></span><span class="returns-card-name">${s.name}</span>
          <span class="returns-card-stats">median ${formatReturnPct(median)} · ${negShare > 0 && negShare < 0.01 ? (negShare * 100).toFixed(1) : (negShare * 100).toFixed(0)}% below 0 · range ${formatReturnPct(sorted[0], 0)} to ${formatReturnPct(sorted[sorted.length - 1], 0)}${outside ? ` · <span class="returns-outside" title="Windows beyond the return axis are counted in the first or last bar">${outside.toLocaleString()} off-axis, in end bars</span>` : ''}</span>
        </div>`;
      pair.appendChild(card);
      drawHistogram(card, s, x, yMax, median, h, { keys, kind, detail, x, barH, fixedY });
    });
    returnsGridEl.style.minHeight = '';
  }

  // End bars also hold any windows beyond the axis.
  function binLabel(b, x) {
    const [lo, hi] = x.domain();
    if (b.x0 <= lo) return `${formatReturnPct(b.x1)} or less`;
    if (b.x1 >= hi) return `${formatReturnPct(b.x0)} or more`;
    return `${formatReturnPct(b.x0)} to ${formatReturnPct(b.x1)}`;
  }

  function drawHistogram(card, series, xBase, yMax, median, horizon, ctx) {
    const horizonLabel = horizon.label;
    const width = Math.max(240, card.clientWidth - 16);
    const height = 170;
    const margin = { top: 8, right: 10, bottom: 24, left: 40 };
    const innerW = width - margin.left - margin.right;
    const innerH = height - margin.top - margin.bottom;
    const x = xBase.copy().range([margin.left, margin.left + innerW]);
    const y = d3.scaleLinear().domain([0, yMax]).nice(4).range([margin.top + innerH, margin.top]);
    const share = (b) => ctx.barH(b, series.vals.length);
    const total = series.vals.length;

    const svg = d3.select(card).append('svg')
      .attr('class', 'returns-svg')
      .attr('width', width)
      .attr('height', height)
      .attr('role', 'img')
      .attr('aria-label', `${series.name} real returns over ${horizonLabel}: median ${formatReturnPct(median)}`);

    svg.append('g')
      .attr('class', 'returns-grid-lines')
      .selectAll('line')
      .data(y.ticks(4))
      .join('line')
      .attr('x1', margin.left).attr('x2', margin.left + innerW)
      .attr('y1', (d) => y(d)).attr('y2', (d) => y(d));

    svg.append('g')
      .attr('class', 'returns-axis')
      .attr('transform', `translate(${margin.left},0)`)
      .call(d3.axisLeft(y).ticks(4).tickSize(0).tickPadding(6).tickFormat(d3.format(yMax < 0.04 ? '.1%' : '.0%')))
      .call((g) => g.select('.domain').remove());

    svg.append('g')
      .attr('class', 'returns-axis')
      .attr('transform', `translate(0,${margin.top + innerH})`)
      .call(d3.axisBottom(x).ticks(Math.max(3, Math.floor(innerW / 60))).tickSizeOuter(0).tickFormat((d) => formatReturnPct(d, 0)));

    // Thin bars (a long period on a wide fixed axis) touch, so gaps don't hide them.
    const b0 = series.bins.find((b) => b.x1 > b.x0 && b.x0 > x.domain()[0]);
    const barGap = b0 && x(b0.x1) - x(b0.x0) < 5 ? 0 : 1;
    svg.append('g')
      .selectAll('rect')
      .data(series.bins.filter((b) => b.length))
      .join('rect')
      .attr('x', (b) => x(b.x0) + barGap / 2)
      .attr('width', (b) => Math.max(1, x(b.x1) - x(b.x0) - barGap))
      .attr('y', (b) => y(Math.min(yMax, share(b))))
      .attr('height', (b) => y(0) - y(Math.min(yMax, share(b))))
      .attr('rx', 1)
      .attr('fill', series.color);

    const zeroX = x(0);
    if (zeroX >= margin.left && zeroX <= margin.left + innerW) {
      svg.append('line').attr('class', 'returns-zero')
        .attr('x1', zeroX).attr('x2', zeroX).attr('y1', margin.top).attr('y2', margin.top + innerH);
    }
    if (median >= x.domain()[0] && median <= x.domain()[1]) svg.append('line').attr('class', 'returns-median')
      .attr('x1', x(median)).attr('x2', x(median)).attr('y1', margin.top).attr('y2', margin.top + innerH);

    // Full-height hit targets per bin, so even a 1-count bar is easy to hover.
    const hover = svg.append('rect').attr('class', 'returns-hover').attr('y', margin.top).attr('height', innerH);
    const selected = svg.append('rect').attr('class', 'returns-selected').attr('y', margin.top).attr('height', innerH);
    if (selectedReturnBin && selectedReturnBin.months === horizon.months && selectedReturnBin.seriesName === series.name) {
      const b = series.bins[selectedReturnBin.binIndex];
      if (b && b.length) {
        selected.attr('x', x(b.x0)).attr('width', Math.max(1, x(b.x1) - x(b.x0))).classed('visible', true);
        showReturnPeriods(series, b, horizon, ctx);
      }
    }
    svg.append('g')
      .selectAll('rect')
      .data(series.bins)
      .join('rect')
      .attr('x', (b) => x(b.x0))
      .attr('width', (b) => Math.max(1, x(b.x1) - x(b.x0)))
      .attr('y', margin.top)
      .attr('height', innerH)
      .attr('fill', 'transparent')
      .style('cursor', (b) => (b.length ? 'pointer' : null))
      .on('click', (event, b) => {
        if (!b.length) return;
        selectedReturnBin = { months: horizon.months, seriesName: series.name, binIndex: series.bins.indexOf(b) };
        document.querySelectorAll('#returns-grid .returns-selected').forEach((el) => el.classList.remove('visible'));
        document.querySelectorAll('#returns-grid .returns-detail').forEach((el) => el.classList.add('hidden'));
        selected.attr('x', x(b.x0)).attr('width', Math.max(1, x(b.x1) - x(b.x0))).classed('visible', true);
        showReturnPeriods(series, b, horizon, ctx);
      })
      .on('mousemove', (event, b) => {
        hover.attr('x', x(b.x0)).attr('width', Math.max(1, x(b.x1) - x(b.x0))).classed('visible', true);
        returnsTooltip.innerHTML = `
          <div class="tooltip-start">${series.name} · ${horizonLabel}</div>
          <div class="tooltip-value">${binLabel(b, x)}</div>
          <div class="tooltip-year">${b.length.toLocaleString()} window${b.length === 1 ? '' : 's'} (${((b.length / total) * 100).toFixed(1)}%)</div>
          ${b.length ? '<div class="tooltip-hint">Click to list these periods</div>' : ''}`;
        returnsTooltip.classList.remove('hidden');
        const host = returnsTooltip.parentElement.getBoundingClientRect();
        let left = event.clientX - host.left + 12;
        if (left + 180 > host.width) left = event.clientX - host.left - 192;
        returnsTooltip.style.left = left + 'px';
        returnsTooltip.style.top = (event.clientY - host.top - 12) + 'px';
      })
      .on('mouseleave', () => {
        hover.classed('visible', false);
        returnsTooltip.classList.add('hidden');
      });
  }

  // Lists every window in a clicked bar under its row. Overlapping windows
  // that start in consecutive months land in the same bar in runs, so
  // they're grouped into stretches (one line each, expandable to the
  // individual windows) — a bar with 300 windows usually reads as a
  // dozen or so stretches.
  function showReturnPeriods(series, b, horizon, { keys, kind, detail, x: ctxX }) {
    const ctx = { x: ctxX };
    const periods = b.slice().sort((p, q) => p - q).map((i) => ({
      start: keys[i],
      end: keys[i + horizon.months],
      r: series.vals[i],
    }));

    const stretches = [];
    b.slice().sort((p, q) => p - q).forEach((i, n) => {
      const last = stretches[stretches.length - 1];
      if (last && last.endIdx === i - 1) {
        last.endIdx = i;
        last.periods.push(periods[n]);
      } else {
        stretches.push({ endIdx: i, periods: [periods[n]] });
      }
    });

    const plural = (count, word) => `${count.toLocaleString()} ${word}${count === 1 ? '' : /(s|ch)$/.test(word) ? 'es' : 's'}`;
    const periodLine = (p) => `${formatMonthKey(p.start)} → ${formatMonthKey(p.end)}`;
    const stretchRows = stretches.map((st) => {
      const first = st.periods[0];
      const lastP = st.periods[st.periods.length - 1];
      const rs = st.periods.map((p) => p.r);
      const range = rs.length === 1
        ? formatReturnPct(rs[0], 2)
        : `${formatReturnPct(d3.min(rs), 2)} to ${formatReturnPct(d3.max(rs), 2)}`;
      if (st.periods.length === 1) {
        return `<div class="returns-stretch single"><span class="stretch-dates">${periodLine(first)}</span><span class="stretch-count">1 period</span><span class="stretch-range">${range}</span></div>`;
      }
      return `
        <details class="returns-stretch">
          <summary>
            <span class="stretch-dates">Starting ${formatMonthKey(first.start)} – ${formatMonthKey(lastP.start)}<span class="stretch-ends">ending ${formatMonthKey(first.end)} – ${formatMonthKey(lastP.end)}</span></span>
            <span class="stretch-count">${plural(st.periods.length, 'period')}</span>
            <span class="stretch-range">${range}</span>
          </summary>
          <div class="stretch-periods">
            ${st.periods.map((p) => `<div><span>${periodLine(p)}</span><span>${formatReturnPct(p.r, 2)}</span></div>`).join('')}
          </div>
        </details>`;
    }).join('');

    detail.innerHTML = `
      <div class="returns-detail-header">
        <div>
          <div class="returns-detail-title"><span class="data-swatch ${series.cls}"></span>${series.name} · ${horizon.label} · ${binLabel(b, ctx.x)} ${kind} real return</div>
          <div class="returns-detail-summary">${plural(periods.length, 'period')}, in ${plural(stretches.length, 'stretch')} of back-to-back start months. Expand a stretch to see each period.</div>
        </div>
        <div class="cycle-detail-actions">
          <button type="button" class="detail-button primary" data-action="download">Download CSV</button>
          <button type="button" class="detail-button" data-action="close">Close</button>
        </div>
      </div>
      <div class="returns-detail-strip"></div>
      <div class="returns-detail-list">${stretchRows}</div>`;
    detail.classList.remove('hidden');
    drawPeriodStrip(detail.querySelector('.returns-detail-strip'), b, keys, horizon.months, series.color);

    detail.querySelector('[data-action="close"]').addEventListener('click', () => {
      selectedReturnBin = null;
      detail.classList.add('hidden');
      detail.parentElement.querySelectorAll('.returns-selected').forEach((el) => el.classList.remove('visible'));
    });
    detail.querySelector('[data-action="download"]').addEventListener('click', () => {
      const lines = [`Start,End,${kind === 'annualized' ? 'Annualized' : 'Total'} real return (%)`];
      periods.forEach((p) => lines.push(`${p.start},${p.end},${(p.r * 100).toFixed(4)}`));
      const url = URL.createObjectURL(new Blob([lines.join('\n') + '\n'], { type: 'text/csv' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `real-returns-${series.name.toLowerCase()}-${horizon.months}mo-${(b.x0 * 100).toFixed(1)}-to-${(b.x1 * 100).toFixed(1)}pct.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    });
  }

  // A timeline of the whole data range with a tick at each start month in
  // the bar, so clusters (and empty eras) show at a glance before reading
  // the list.
  function drawPeriodStrip(el, startIndices, keys, months, color) {
    const width = Math.max(240, el.clientWidth - 24); // minus the side padding
    const height = 44;
    const margin = { left: 12, right: 12, top: 6 };
    const lastStart = keys.length - 1 - months; // final possible start month
    const x = d3.scaleLinear().domain([0, Math.max(1, lastStart)]).range([margin.left, width - margin.right]);
    const svg = d3.select(el).append('svg').attr('class', 'returns-svg').attr('width', width).attr('height', height)
      .attr('role', 'img').attr('aria-label', 'Where in history these periods started');
    svg.append('rect').attr('x', margin.left).attr('y', margin.top).attr('width', width - margin.left - margin.right).attr('height', 14).attr('class', 'strip-track');
    svg.append('g').selectAll('rect').data(startIndices).join('rect')
      .attr('x', (i) => x(i) - 0.5).attr('y', margin.top).attr('width', Math.max(1, x(1) - x(0))).attr('height', 14)
      .attr('fill', color);
    const years = d3.ticks(Number(keys[0].slice(0, 4)), Number(keys[lastStart].slice(0, 4)), Math.max(3, Math.floor(width / 90)));
    const idxForYear = (y) => (y - Number(keys[0].slice(0, 4))) * 12 - (Number(keys[0].slice(5)) - 1);
    svg.append('g').attr('class', 'returns-axis').selectAll('text').data(years.filter((y) => idxForYear(y) >= 0 && idxForYear(y) <= lastStart)).join('text')
      .attr('x', (y) => x(idxForYear(y))).attr('y', margin.top + 30).attr('text-anchor', 'middle').text((y) => y);
  }

  // ---------------------------------------------------------------------
  // Month-by-month detail for one pinned cycle
  // ---------------------------------------------------------------------

  // Dollar amounts are as of the end of that month: after growth, the
  // withdrawal, and any rebalance. `csv` is the plain value written to the
  // download; `cell` is how it reads in the on-page table.
  const DETAIL_COLUMNS = [
    { label: 'Month', hint: 'Month number within this retirement', csv: (r) => r.month, cell: (r) => r.month },
    { label: 'Date', hint: 'Calendar month of the historical data used', csv: (r) => r.key, cell: (r) => formatMonthKey(r.key) },
    { label: 'Stock price', hint: 'From your stock CSV', csv: (r) => r.stockPrice, cell: (r) => formatPrice(r.stockPrice) },
    { label: 'Bond price', hint: 'From your bond CSV', csv: (r) => r.bondPrice, cell: (r) => formatPrice(r.bondPrice) },
    { label: 'Infl-adj bond price', hint: 'Synthetic: the inflation index compounded at your real yield', csv: (r) => r.synthPrice.toFixed(4), cell: (r) => formatPrice(r.synthPrice) },
    { label: 'Inflation index', hint: 'From your inflation CSV', csv: (r) => r.inflPrice, cell: (r) => formatPrice(r.inflPrice) },
    { label: 'Spending', hint: 'Spent this month (annual spending / 12, inflated)', csv: (r) => r.spending.toFixed(2), cell: (r) => formatDollars(r.spending) },
    { label: 'Income', hint: 'Additional retirement income received this month; only the rest of spending comes out of the portfolio', csv: (r) => r.income.toFixed(2), cell: (r) => (r.income ? formatDollars(r.income) : '') },
    { label: 'Stock balance', hint: 'Held in stocks at month end', csv: (r) => r.stockBalance.toFixed(2), cell: (r) => formatDollars(r.stockBalance) },
    { label: 'Bond balance', hint: 'Held in bonds at month end', csv: (r) => r.bondBalance.toFixed(2), cell: (r) => formatDollars(r.bondBalance) },
    { label: 'Infl-adj bond balance', hint: 'Held in inflation-adjusted bonds at month end', csv: (r) => r.synthBalance.toFixed(2), cell: (r) => formatDollars(r.synthBalance) },
    { label: 'Portfolio value', hint: 'Total after this month’s withdrawal', csv: (r) => r.total.toFixed(2), cell: (r) => formatDollars(r.total) },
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
      (cycle.failed ? ` — ran out in ${formatMonthKey(cycle.failedKey)}.` : '.');

    const head = DETAIL_COLUMNS.map((c) => `<th title="${c.hint}">${c.label}</th>`).join('');
    const body = pinnedRows
      .map((r) => `<tr class="${r.total <= 0 ? 'depleted' : ''}">${DETAIL_COLUMNS.map((c) => `<td>${c.cell(r)}</td>`).join('')}</tr>`)
      .join('');
    cycleDetailTableEl.innerHTML = `<thead><tr>${head}</tr></thead><tbody>${body}</tbody>`;
    cycleDetailTableEl.parentElement.scrollTop = 0;

    cycleDetailSection.classList.remove('hidden');
    setCollapsed(cycleDetailSection, false); // a newly picked cycle should never open minimized
    if (lastChartSnapshot) restoreBaseChart();
  }

  function unpinCycle() {
    pinnedCycle = null;
    pinnedRows = null;
    cycleDetailSection.classList.add('hidden');
    if (lastChartSnapshot) restoreBaseChart();
  }

  function downloadPinnedCsv() {
    if (!pinnedRows) return;
    const lines = [DETAIL_COLUMNS.map((c) => c.label).join(',')];
    pinnedRows.forEach((r) => lines.push(DETAIL_COLUMNS.map((c) => c.csv(r)).join(',')));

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
  // survived vs failed cycles) and paints each bin's own color — a blend
  // of green/red by its survived/failed mix, at an intensity reflecting
  // how crowded that bin is relative to the *other bins in the same
  // month* (not the whole grid): month 0 is identical for every cycle by
  // construction, so a single global peak would make every later, more
  // spread-out month look faint by comparison. Per-month normalization
  // keeps each point in time independently readable.
  function drawCycleDensity(ctx, cycles, margin, innerWidth, innerHeight, mapper) {
    const monthCount = cycles[0].trajectory.length;
    const yBins = Math.max(20, Math.min(220, Math.round(innerHeight / 3)));
    const survivedCounts = new Uint32Array(monthCount * yBins);
    const failedCounts = new Uint32Array(monthCount * yBins);

    cycles.forEach((c) => {
      const counts = c.failed ? failedCounts : survivedCounts;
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
    const GREEN = [144, 229, 140];
    const RED = [255, 169, 175];

    for (let m = 0; m < monthCount; m++) {
      let colMax = 0;
      for (let b = 0; b < yBins; b++) {
        const total = survivedCounts[m * yBins + b] + failedCounts[m * yBins + b];
        if (total > colMax) colMax = total;
      }
      if (colMax === 0) continue;

      for (let b = 0; b < yBins; b++) {
        const s = survivedCounts[m * yBins + b];
        const f = failedCounts[m * yBins + b];
        const total = s + f;
        if (total === 0) continue;

        const failedRatio = f / total;
        const r = Math.round(GREEN[0] + (RED[0] - GREEN[0]) * failedRatio);
        const g = Math.round(GREEN[1] + (RED[1] - GREEN[1]) * failedRatio);
        const bl = Math.round(GREEN[2] + (RED[2] - GREEN[2]) * failedRatio);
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
      drawReturnHistograms(lastRunTimeline);
    }
  });

  // Initial paint: allocation inputs already have default values (70/15/15)
  // and nothing's loaded yet, so this just shows the correct starting
  // total and the "load data" prompt.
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
