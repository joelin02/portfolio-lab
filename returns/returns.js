// Distribution of returns: every rolling window of stocks and bonds from
// the shared data (data/data.js), drawn under the stock chart. Real (after
// inflation) or nominal, following the chart's "Adjust for inflation" switch.
(function () {
  const returnsWrap = document.getElementById('returns-wrap');
  const inflationToggle = document.getElementById('inflation-adjust');
  const isReal = () => inflationToggle.checked;
  const realWord = () => (isReal() ? 'real' : 'nominal');
  const returnsTitleEl = document.getElementById('returns-title');
  const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function formatMonthKey(key) {
    const [y, m] = key.split('-').map(Number);
    return `${MONTH_NAMES[m - 1]} ${y}`;
  }

  // ---------------------------------------------------------------------
  // Return histograms (stocks and bonds), real or nominal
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
    const timeline = window.LabData.monthlyTimeline();
    returnsWrap.classList.toggle('hidden', !timeline);
    // A hidden tab has no width to draw into; showing it fires a resize.
    if (timeline && !returnsWrap.closest('[hidden]')) drawReturnHistograms(timeline);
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

  // Real = divided by inflation's growth over the same window; with the
  // inflation switch off, the plain (nominal) growth.
  function rollingReturns(prices, inflPrices, months, annualize, real) {
    const out = [];
    for (let i = 0; i + months < prices.length; i++) {
      const growth = (prices[i + months] / prices[i]) / (real ? inflPrices[i + months] / inflPrices[i] : 1);
      out.push(annualize ? Math.pow(growth, 12 / months) - 1 : growth - 1);
    }
    return out;
  }

  function formatReturnPct(r, digits = 1) {
    const v = r * 100;
    return `${v > 0 ? '+' : ''}${v.toFixed(digits)}%`;
  }

  function returnsFor(timeline, annualize) {
    const real = isReal();
    if (returnsCache && returnsCache.timeline === timeline && returnsCache.annualize === annualize && returnsCache.real === real) return returnsCache;
    const { stockPrices, bondPrices, inflPrices } = timeline;
    // Keep at least 12 windows in the longest period offered.
    const stops = PERIOD_STOPS.filter((m) => m <= stockPrices.length - 13);
    if (!stops.length) stops.push(1);
    const byMonths = {};
    for (const m of stops) {
      byMonths[m] = {
        stock: rollingReturns(stockPrices, inflPrices, m, annualize, real),
        bond: rollingReturns(bondPrices, inflPrices, m, annualize, real),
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
    returnsCache = { timeline, annualize, real, stops, byMonths, defaultRange, fullRange };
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
      `Every rolling window from ${formatMonthKey(keys[0])} to ${formatMonthKey(keys[keys.length - 1])}, ${isReal() ? 'after inflation' : 'before inflation (nominal)'}. ` +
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
    heading.innerHTML = `<strong>${h.label}</strong><span>${stockVals.length.toLocaleString()} windows · ${kind} ${realWord()} return · ${heightText}</span>`;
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
      .attr('aria-label', `${series.name} ${realWord()} returns over ${horizonLabel}: median ${formatReturnPct(median)}`);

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
          <div class="returns-detail-title"><span class="data-swatch ${series.cls}"></span>${series.name} · ${horizon.label} · ${binLabel(b, ctx.x)} ${kind} ${realWord()} return</div>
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
      const lines = [`Start,End,${kind === 'annualized' ? 'Annualized' : 'Total'} ${realWord()} return (%)`];
      periods.forEach((p) => lines.push(`${p.start},${p.end},${(p.r * 100).toFixed(4)}`));
      const url = URL.createObjectURL(new Blob([lines.join('\n') + '\n'], { type: 'text/csv' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `${realWord()}-returns-${series.name.toLowerCase()}-${horizon.months}mo-${(b.x0 * 100).toFixed(1)}-to-${(b.x1 * 100).toFixed(1)}pct.csv`;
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


  // New data: new windows. Switching inflation on or off changes every
  // value, so the axis goes back to its default too.
  window.addEventListener('labdata', () => { returnsCustomRange = null; redrawReturns(); });
  inflationToggle.addEventListener('change', () => {
    returnsCustomRange = null;
    returnsTitleEl.textContent = isReal() ? 'Distribution of real returns' : 'Distribution of nominal returns';
    redrawReturns();
  });
  window.addEventListener('resize', () => redrawReturns({ keepSelection: true }));
})();
