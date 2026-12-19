// Spending by year: one bar per year of retirement, regular spending plus
// each planned spending change stacked on top (spend-less changes hang
// below zero), color-coded, with a tick for total spending and a dashed
// line for any additional income. Always shown under the backtest or the
// optimizer; redrawn from the config on every settings change
// (script.js syncControls -> SpendingChart.render).
//
// Two views:
// - today's dollars (default): base spending and inflation-adjusted
//   amounts are flat; fixed-dollar amounts shrink at the loaded data's
//   average inflation, as an estimate (each period had its own inflation).
// - actual dollars of one historical period (`actual`, while a line is
//   pinned on the backtest chart): each year is the sum of that year's 12
//   monthly amounts, inflation-adjusted ones raised with that period's
//   actual inflation, fixed ones at face value.
//
// A spending change that rises faster or slower than inflation (extraGrowth)
// rises or falls from year to year in both views.
//
// The same drawing makes "Additional income by year" (kind 'income'): one
// segment per income, with total spending as the dashed line.
(function () {
  // Validated categorical palette, dark steps (on the #17191f surface):
  // slot 0 = regular spending, 1-7 = spending changes in order of adding.
  const PALETTE = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'];
  const OTHER = '#7d808a'; // an 8th+ change folds into "Other changes"
  const CUT = '#ff5c64'; // a year of a guardrail cut (also marked ▼) or below the floor
  const color = (slot) => (slot >= 1 && slot <= 7 ? PALETTE[slot] : OTHER);

  function createChart(kind, prefix) {
    const isSpend = kind === 'spend';
    const root = document.getElementById(prefix);
    const svgEl = document.getElementById(`${prefix}-svg`);
    const legendEl = document.getElementById(`${prefix}-legend`);
    const noteEl = document.getElementById(`${prefix}-note`);
    const tipEl = document.getElementById(`${prefix}-tip`);

    const fmt = (v) => {
      const a = Math.abs(v);
      const s = a >= 1e6 ? `$${(a / 1e6).toFixed(a >= 1e7 ? 1 : 2)}M` : a >= 1e3 ? `$${(a / 1e3).toFixed(a >= 1e5 ? 0 : 1)}k` : `$${Math.round(a)}`;
      return (v < 0 ? '−' : '') + s;
    };
    const full = (v) => `${v < 0 ? '−' : ''}$${Math.round(Math.abs(v)).toLocaleString('en-US')}`;

    let last = null;

    // Link to the settings: pointing at a card (or at Annual spending)
    // fades every other color here; pointing at a legend entry marks its
    // card, and clicking goes to it (script.js listens for 'flowlink').
    const slotOf = (s) => (s.change ? s.change.slot : 'base');
    let hot = null;
    const applyHot = () => [svgEl, legendEl].forEach((box) => box.querySelectorAll('[data-slot]').forEach((g) => {
      g.style.opacity = hot === null || g.dataset.slot === hot ? '' : 0.25;
    }));
    const highlight = (slot) => {
      // No match (e.g. a card still at $0): leave the chart as it is.
      hot = slot !== null && svgEl.querySelector(`[data-slot="${slot}"]`) ? String(slot) : null;
      applyHot();
    };
    const tell = (type, slot) => root.dispatchEvent(new CustomEvent('flowlink', { bubbles: true, detail: { kind, type, slot } }));
    legendEl.addEventListener('pointerover', (e) => {
      const it = e.target.closest('[data-slot]');
      highlight(it ? it.dataset.slot : null);
      tell('hover', it ? it.dataset.slot : null);
    });
    legendEl.addEventListener('pointerleave', () => { highlight(null); tell('hover', null); });
    legendEl.addEventListener('click', (e) => {
      const it = e.target.closest('[data-slot]');
      if (it) tell('go', it.dataset.slot);
    });

    // Each series: { key, label, color, values[year-1] (signed, today's $) }.
    function buildSeries(config, infl, actual, band) {
      const years = config.years;
      const ahead = (c, k) => window.OptimizerCore.yearGrowth(c.extraGrowth, k);
      // Year k (0-based) of an annual amount in effect for months [from, to).
      const yearly = actual
        ? (annual, adjusted, from, to, k) => {
          let sum = 0;
          for (let m = k * 12; m < k * 12 + 12 && m < actual.infl.length; m++) {
            if (m >= from && m < to) sum += (annual / 12) * (adjusted ? actual.infl[m] : 1);
          }
          return sum;
        }
        : (annual, adjusted, from, to, k) => {
          if (!(k * 12 >= from && k * 12 < to)) return 0;
          return adjusted || !infl ? annual : annual / Math.pow(1 + infl, k);
        };
      const span = (fn) => Array.from({ length: years }, (_, k) => fn(k));
      const gk = config.strategy && config.strategy.kind === 'gk';
      const baseValues = gk && actual && actual.base ? span((k) => actual.base[k] || 0)
        : gk && band ? span((k) => band.median[k])
          : span((k) => yearly(config.annualSpending, true, 0, Infinity, k));
      const series = [{ key: 'base', label: gk ? (actual ? 'Spending (guardrails)' : 'Spending (guardrails), median period') : 'Regular spending', color: PALETTE[0], values: baseValues }];
      config.spendingChanges.forEach((c, i) => {
        const values = span((k) => yearly(c.annual * ahead(c, k), c.inflationAdjusted, c.startMonth, c.endMonth, k));
        series.push({ key: `c${i}`, label: c.note || `Change ${i + 1}`, color: color(c.slot), values, change: c });
      });
      const income = config.incomes.map((c, i) => ({
        key: `i${i}`, label: c.note || (config.incomes.length > 1 ? `Income ${i + 1}` : 'Additional income'), color: color(c.slot), change: c,
        values: span((k) => yearly(c.annual * ahead(c, k), c.inflationAdjusted, c.startMonth, c.endMonth, k)),
      }));
      return { spend: series, income };
    }

    function render(config, infl, actual = null, band = null) {
      if (!config || !(config.years > 0)) return;
      last = { config, infl, actual, band };
      const built = buildSeries(config, infl, actual, band);
      const series = isSpend ? built.spend : built.income;
      // The other side, as a dashed line: income over spending, or spending over income.
      const other = isSpend ? built.income : built.spend;
      const line = other.length ? d3.range(config.years).map((k) => other.reduce((a, x) => a + x.values[k], 0)) : null;
      const lineName = isSpend ? 'Additional income' : 'Total spending';
      svgEl.style.display = series.length ? '' : 'none';
      if (!series.length) {
        legendEl.innerHTML = '';
        tipEl.hidden = true;
        root.dataset.totals = '';
        noteEl.textContent = 'No additional income yet. Set an amount under Additional income in the settings and it shows up here, year by year.';
        return;
      }
      const showBand = isSpend && !actual && band && config.strategy && config.strategy.kind === 'gk';
      root.classList.toggle('is-actual', !!actual);
      root.dataset.totals = ''; // filled below, read by tests
      const years = config.years;
      const isGk = isSpend && config.strategy && config.strategy.kind === 'gk';
      const isCut = (k) => !!(isGk && actual && actual.cut && actual.cut[k]);
      const isRed = (k) => isCut(k) || !!(isGk && actual && actual.below && actual.below[k]);
      // The guardrails' floor: flat in today's dollars, rising with prices in actual ones.
      const floor = isGk && config.strategy.floor > 0
        ? d3.range(years).map((k) => (actual ? actual.floor[k] : config.strategy.floor * config.annualSpending)) : null;
      const total = Array.from({ length: years }, (_, k) => series.reduce((s, x) => s + x.values[k], 0));
      root.dataset.totals = total.map((t) => t.toFixed(2)).join(',');

      // Stack: positives up from 0 in list order, negatives down.
      const stacks = series.map((x) => ({ ...x, segs: [] }));
      for (let k = 0; k < years; k++) {
        let up = 0;
        let down = 0;
        for (const s of stacks) {
          const v = s.values[k];
          if (v > 0) { s.segs.push([up, up + v]); up += v; }
          else if (v < 0) { s.segs.push([down + v, down]); down += v; }
          else s.segs.push(null);
        }
      }
      let yMax = 0;
      let yMin = 0;
      for (let k = 0; k < years; k++) {
        let up = 0;
        let down = 0;
        for (const s of series) { if (s.values[k] > 0) up += s.values[k]; else down += s.values[k]; }
        yMax = Math.max(yMax, up, line ? line[k] : 0, showBand ? band.p90[k] : 0, floor ? floor[k] : 0);
        yMin = Math.min(yMin, down);
      }
      if (yMax === 0 && yMin === 0) yMax = 1;

      // Legend (identity is never color alone: names + amounts here, and
      // every value in the hover readout).
      const changeText = (c) => {
        const amt = `${!isSpend ? '' : c.annual > 0 ? '+' : '−'}${fmt(Math.abs(c.annual))}/yr`;
        const end = c.years ? (c.years === 1 ? `yr ${c.startYear}` : `yrs ${c.startYear}–${c.startYear + c.years - 1}`) : `yr ${c.startYear}+`;
        return `${amt}, ${end}${!c.inflationAdjusted ? ', fixed' : c.extraGrowth ? `, inflation ${c.extraGrowth > 0 ? '+' : '−'} ${+Math.abs(c.extraGrowth * 100).toFixed(2)}%` : ''}`;
      };
      legendEl.innerHTML = series.map((s) => `
        <span class="sc-leg sc-leg-go" data-slot="${slotOf(s)}" title="Go to this setting"><span class="sc-leg-sw" style="background:${s.color}"></span><span class="sc-leg-name">${escapeHtml(s.label)}</span><span class="sc-leg-amt">${s.change ? changeText(s.change) : `${fmt(config.annualSpending)}/yr${config.strategy && config.strategy.kind === 'gk' ? ' to start' : ''}`}</span></span>`).join('')
        + (showBand ? `<span class="sc-leg"><span class="sc-leg-range"></span><span class="sc-leg-name">Range across periods</span><span class="sc-leg-amt">10th–90th percentile</span></span>` : '')
        + (series.some((x) => x.values.some((v) => v < 0)) ? `<span class="sc-leg"><span class="sc-leg-tick"></span><span class="sc-leg-name">Total spending</span></span>` : '')
        + (isGk && actual && d3.range(years).some(isRed) ? `<span class="sc-leg"><span class="sc-leg-sw" style="background:${CUT}"></span><span class="sc-leg-name">${floor ? 'Cut (▼) or below the floor' : 'Cut (▼)'}</span></span>` : '')
        + (floor ? `<span class="sc-leg"><span class="sc-leg-dash sc-leg-floor"></span><span class="sc-leg-name">Spending floor</span><span class="sc-leg-amt">${fmt(config.strategy.floor * config.annualSpending)}/yr${actual ? ' at the start' : ''}</span></span>` : '')
        + (line ? `<span class="sc-leg"><span class="sc-leg-dash"></span><span class="sc-leg-name">${lineName}${!isSpend && band && !actual ? ', median period' : ''}</span></span>` : '');
      const anyFixed = [...config.spendingChanges, ...config.incomes].some((c) => !c.inflationAdjusted);
      if (actual) {
        const rise = actual.infl[actual.infl.length - 1];
        noteEl.innerHTML = `<span class="sc-mode">Actual dollars · ${actual.from} – ${actual.to}</span> What each year ${isSpend ? 'cost' : 'paid'} in the dollars of the day, with that period's real inflation (prices ×${rise.toFixed(2)} by the end)${anyFixed ? '; fixed-dollar amounts at face value' : ''}. <button type="button" class="sc-mode-btn" data-action="show-real">Back to today's dollars</button>`;
      } else {
        noteEl.textContent = `Per year of retirement, in today's dollars. Click a line on the chart above to see one historical period's actual dollars, inflation included.${anyFixed ? (infl === null
          ? ' Fixed-dollar amounts are shown at face value until the data is loaded.'
          : ` Fixed-dollar amounts shrink at the data's average inflation of ${(infl * 100).toFixed(1)}% a year (each historical period had its own).`) : ''}`;
      }

      // Chart
      const W = Math.max(320, root.clientWidth - 2);
      const H = actual ? 294 : 280;
      const M = { top: 12, right: 12, bottom: actual ? 42 : 28, left: 56 };
      const x = d3.scaleBand().domain(d3.range(1, years + 1)).range([M.left, W - M.right]).paddingInner(years > 40 ? 0.15 : 0.25);
      const y = d3.scaleLinear().domain([yMin * 1.08, yMax * 1.1]).nice(5).range([H - M.bottom, M.top]);
      const svg = d3.select(svgEl).attr('width', W).attr('height', H).attr('viewBox', `0 0 ${W} ${H}`);
      svg.selectAll('*').remove();

      // Recessive grid and axes
      const ticks = y.ticks(5);
      svg.append('g').attr('class', 'sc-grid').selectAll('line').data(ticks).join('line')
        .attr('x1', M.left).attr('x2', W - M.right).attr('y1', (t) => y(t)).attr('y2', (t) => y(t))
        .classed('sc-zero', (t) => t === 0);
      svg.append('g').attr('class', 'sc-axis').selectAll('text').data(ticks).join('text')
        .attr('x', M.left - 8).attr('y', (t) => y(t)).attr('dy', '0.32em').attr('text-anchor', 'end').text((t) => fmt(t));
      const every = years <= 15 ? 1 : years <= 30 ? 5 : 10;
      svg.append('g').attr('class', 'sc-axis').selectAll('text')
        .data(d3.range(1, years + 1).filter((k) => k === 1 || k % every === 0)).join('text')
        .attr('x', (k) => x(k) + x.bandwidth() / 2).attr('y', H - M.bottom + 16).attr('text-anchor', 'middle').text((k) => k);
      svg.append('text').attr('class', 'sc-axis').attr('x', W - M.right).attr('y', H - 2).attr('text-anchor', 'end').text(actual ? 'Year of retirement (calendar year)' : 'Year of retirement');
      if (actual) {
        svg.append('g').attr('class', 'sc-axis sc-axis-cal').selectAll('text')
          .data(d3.range(1, years + 1).filter((k) => k === 1 || k % every === 0)).join('text')
          .attr('x', (k) => x(k) + x.bandwidth() / 2).attr('y', H - M.bottom + 29).attr('text-anchor', 'middle').text((k) => actual.yearLabels[k - 1] || '');
      }

      // Bars: a 1px surface gap between stacked segments.
      const gap = 1;
      for (const s of stacks) {
        svg.append('g').attr('data-slot', slotOf(s)).selectAll('rect').data(s.segs.map((seg, k) => ({ seg, k })).filter((d) => d.seg)).join('rect')
          .attr('x', (d) => x(d.k + 1)).attr('width', x.bandwidth())
          .attr('y', (d) => y(d.seg[1]) + gap / 2)
          .attr('height', (d) => Math.max(0.5, y(d.seg[0]) - y(d.seg[1]) - gap))
          .attr('fill', (d) => (s.key === 'base' && isRed(d.k) ? CUT : s.color));
      }
      // Total spending tick (only drawn where it differs from the bar top,
      // i.e. when something hangs below zero) and the income line.
      const hasNeg = series.some((s) => s.values.some((v) => v < 0));
      if (hasNeg) {
        svg.append('g').selectAll('line').data(total.map((t, k) => ({ t, k }))).join('line').attr('class', 'sc-total')
          .attr('x1', (d) => x(d.k + 1) - 2).attr('x2', (d) => x(d.k + 1) + x.bandwidth() + 2)
          .attr('y1', (d) => y(d.t)).attr('y2', (d) => y(d.t));
      }
      if (showBand) {
        const cx = (k) => x(k + 1) + x.bandwidth() / 2;
        const cap = Math.min(6, x.bandwidth() / 3);
        const g = svg.append('g').attr('class', 'sc-range');
        d3.range(years).forEach((k) => {
          if (!(band.p90[k] > band.p10[k] + 0.5)) return;
          g.append('line').attr('x1', cx(k)).attr('x2', cx(k)).attr('y1', y(band.p10[k])).attr('y2', y(band.p90[k]));
          g.append('line').attr('x1', cx(k) - cap).attr('x2', cx(k) + cap).attr('y1', y(band.p10[k])).attr('y2', y(band.p10[k]));
          g.append('line').attr('x1', cx(k) - cap).attr('x2', cx(k) + cap).attr('y1', y(band.p90[k])).attr('y2', y(band.p90[k]));
        });
      }
      if (isGk && actual) {
        svg.append('g').selectAll('text').data(d3.range(years).filter(isCut)).join('text').attr('class', 'sc-cut-mark')
          .attr('x', (k) => x(k + 1) + x.bandwidth() / 2)
          .attr('y', (k) => y(series.reduce((a, s) => a + Math.max(0, s.values[k]), 0)) - 3)
          .attr('text-anchor', 'middle').attr('fill', CUT).text('▼');
      }
      if (floor) {
        const pad = (x.step() - x.bandwidth()) / 2;
        const pts = floor.flatMap((v, k) => [[x(k + 1) - pad, y(v)], [x(k + 1) + x.bandwidth() + pad, y(v)]]);
        svg.append('path').attr('class', 'sc-floor').attr('d', d3.line()(pts));
      }
      if (line) {
        const pts = [];
        const pad = (x.step() - x.bandwidth()) / 2;
        line.forEach((v, k) => { pts.push([x(k + 1) - pad, y(v)], [x(k + 1) + x.bandwidth() + pad, y(v)]); });
        svg.append('path').attr('class', 'sc-income').attr('d', d3.line()(pts));
      }

      applyHot();

      // Hover: the whole year column is the target.
      const hover = svg.append('rect').attr('class', 'sc-hover').attr('y', M.top).attr('height', H - M.top - M.bottom).attr('width', x.step()).attr('opacity', 0);
      svg.append('g').selectAll('rect').data(d3.range(years)).join('rect')
        .attr('x', (k) => x(k + 1) - (x.step() - x.bandwidth()) / 2).attr('width', x.step())
        .attr('y', M.top).attr('height', H - M.top - M.bottom).attr('fill', 'transparent')
        .on('pointerenter pointermove', (e, k) => {
          hover.attr('x', x(k + 1) - (x.step() - x.bandwidth()) / 2).attr('opacity', 1);
          const rows = series.filter((s) => s.values[k] !== 0).map((s) => `<div class="sc-tip-row"><span class="sc-leg-sw" style="background:${s.key === 'base' && isRed(k) ? CUT : s.color}"></span><span>${escapeHtml(s.label)}</span><b>${full(s.values[k])}</b></div>`).join('');
          const inc = line && line[k] ? line[k] : 0;
          tipEl.innerHTML = `<div class="sc-tip-title">Year ${k + 1}${actual && actual.yearLabels[k] ? ` · ${actual.yearLabels[k]}` : ''}${actual ? ' <span class="sc-tip-sub">actual dollars</span>' : ''}</div>${rows}
            ${isCut(k) ? `<div class="sc-tip-row sc-tip-cut"><span>▼</span><span>Guardrails cut spending</span><b>−${+(config.strategy.cut * 100).toFixed(1)}%</b></div>` : ''}
            ${floor ? `<div class="sc-tip-row${series[0].values[k] < floor[k] * (1 - 1e-9) ? ' sc-tip-cut' : ''}"><span></span><span>Spending floor${series[0].values[k] < floor[k] * (1 - 1e-9) ? ' (below it)' : ''}</span><b>${full(floor[k])}</b></div>` : ''}
            ${showBand ? `<div class="sc-tip-row"><span></span><span>Range across periods</span><b>${full(band.p10[k])} – ${full(band.p90[k])}</b></div>` : ''}
            <div class="sc-tip-row sc-tip-sum"><span></span><span>${isSpend ? 'Total spending' : 'Total income'}</span><b>${full(total[k])}</b></div>
            ${!isSpend ? (inc > 0 ? `<div class="sc-tip-row"><span></span><span>Covers of your ${full(inc)} spending</span><b>${Math.round((total[k] / inc) * 100)}%</b></div>` : '') : inc ? `<div class="sc-tip-row"><span></span><span>Additional income</span><b>−${full(inc)}</b></div><div class="sc-tip-row sc-tip-sum"><span></span><span>From the portfolio</span><b>${full(total[k] - inc)}</b></div>` : ''}`;
          tipEl.hidden = false;
          const box = root.getBoundingClientRect();
          const px = e.clientX - box.left;
          const tw = tipEl.offsetWidth;
          tipEl.style.left = `${px + 14 + tw > box.width ? px - tw - 14 : px + 14}px`;
          tipEl.style.top = `${Math.max(0, e.clientY - box.top - tipEl.offsetHeight / 2)}px`;
        })
        .on('pointerleave', () => { hover.attr('opacity', 0); tipEl.hidden = true; });
    }

    function escapeHtml(t) {
      return String(t).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
    }

    // Redraw at the new width when the column resizes.
    let rw = 0;
    new ResizeObserver(() => {
      if (!last || root.clientWidth === rw) return;
      rw = root.clientWidth;
      render(last.config, last.infl, last.actual, last.band);
    }).observe(root);

    return { render, highlight };
  }

  const charts = { spend: createChart('spend', 'spend-chart'), income: createChart('income', 'income-chart') };
  window.SpendingChart = { render: (...args) => Object.values(charts).forEach((c) => c.render(...args)), highlight: (kind, slot) => charts[kind].highlight(slot), color };
})();
