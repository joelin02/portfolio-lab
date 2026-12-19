// "Find the best allocation" mode of the sequence-risk tab: scores every
// stock / bond / inflation-adjusted bond split on a 1% grid (5,151 of them,
// since the three weights must sum to 100) in background workers, then maps
// the result on a ternary triangle and lists the best allocations. A fine
// search then zooms in on the best spots of the map (0.1%, 0.01%, then
// 0.001% steps) to pinpoint the exact best mix (see refine()).
//
// Score = safe withdrawal rate: the highest starting withdrawal (as a share
// of the portfolio, raised with inflation every month after) that survived
// every historical period. For the pro-rata spending rule it comes straight
// from the exact break-even formula in optimizer-core.js; for the
// bonds-first rules it's found by bisection on a direct simulation.
(function () {
  const STEP = 1;
  const N = Math.round(100 / STEP);
  const Core = window.OptimizerCore;
  const App = window.SeqRiskApp;

  const section = document.getElementById('optimize-section');
  const statsEl = document.getElementById('opt-stats');
  const canvas = document.getElementById('opt-canvas');
  const tooltip = document.getElementById('opt-tooltip');
  const selectedEl = document.getElementById('opt-selected');
  const topEl = document.getElementById('opt-top');
  const zoomToggle = document.getElementById('opt-zoom');
  const metricInputs = document.querySelectorAll('input[name="opt-metric"]');
  const basisInputs = document.querySelectorAll('input[name="opt-end-basis"]');
  const basisRow = basisInputs[0].closest('.opt-control-row');
  const basisUserLabel = document.getElementById('opt-basis-user');
  const hurdleInputs = document.querySelectorAll('input[name="opt-hurdle"]');
  const hurdleRow = document.getElementById('opt-hurdle-row');
  const HURDLES = [0, 0.01];
  const flatNoteEl = document.getElementById('opt-flat-note');
  const scatter = document.getElementById('opt-scatter');
  const scatterTip = document.getElementById('opt-scatter-tooltip');
  const scatterSub = document.getElementById('opt-scatter-sub');

  const grid = Core.allocationGrid(STEP);
  // Row offsets for the stocks-major grid order: index(s, b) = rowStart[s] + b.
  const rowStart = new Int32Array(N + 2);
  for (let s = 1; s <= N + 1; s++) rowStart[s] = rowStart[s - 1] + (N + 2 - s);
  const indexOf = (s, b) => rowStart[s] + b;

  let workers = [];
  let runToken = 0;
  let res = null; // { swr, worst, survived, ranked, data, config, keys, months, numCycles, best }
  let selectedIdx = null;
  let yours = null;
  let hoverIdx = null;
  let geom = null;
  let baseSnapshot = null;

  function cancel() {
    runToken++;
    workers.forEach((w) => w.terminate());
    workers = [];
  }

  function run(timeline, config) {
    cancel();
    const token = runToken;
    const months = config.years * 12;
    const numCycles = timeline.keys.length - months;
    if (numCycles < 1) {
      App.showStatus(`Not enough monthly data for a ${config.years}-year search (need ${months + 1} consecutive months, have ${timeline.keys.length}).`, 'error');
      return;
    }
    const data = {
      fs: Float64Array.from(timeline.stockReturns, (r) => 1 + r),
      fb: Float64Array.from(timeline.bondReturns, (r) => 1 + r),
      fi: Float64Array.from(timeline.synthReturns, (r) => 1 + r),
      fI: Float64Array.from(timeline.inflGrowth),
      numCycles,
      months,
      rebalanceEvery: config.rebalanceEveryMonths,
      rule: config.withdrawalRule,
      flows: Core.cashFlows(config, config.initialPortfolio),
      gk: Core.guardrails(config, config.initialPortfolio),
      userRate: config.annualSpending / config.initialPortfolio,
    };

    const total = grid.length;
    const swr = new Float64Array(total);
    const worst = new Int32Array(total);
    const survived = new Int32Array(total);
    const ends = new Float64Array(total * 10);
    const started = performance.now();
    const label = `Testing ${total.toLocaleString()} allocations × ${numCycles.toLocaleString()} historical ${config.years}-year periods`;
    App.setRunning(true);
    App.showStatus(`${label}…`);

    const finish = () => {
      if (token !== runToken) return;
      workers = [];
      App.setRunning(false);
      // Then search finer around the best mixes on the 1% map (see refine).
      App.setRunning(true);
      refine(data, { swr, survived }, token, (msg) => App.showStatus(`Searching finer around the best allocations… ${msg}`)).then((fine) => {
        if (token !== runToken) return;
        App.setRunning(false);
        const secs = ((performance.now() - started) / 1000).toFixed(1);
        App.showStatus(`✓ Tested ${total.toLocaleString()} allocations against ${numCycles.toLocaleString()} periods, then ${fine.tested.toLocaleString()} more around the best, in ${secs} s.`, 'ready');
        show({ swr, worst, survived, ends, data, config, keys: timeline.keys, months, numCycles, fine });
      }).catch((err) => {
        if (token !== runToken) return;
        App.setRunning(false);
        App.showStatus(`The fine search stopped with an error: ${err.message || err}. Showing the 1% map.`, 'error');
        show({ swr, worst, survived, ends, data, config, keys: timeline.keys, months, numCycles, fine: null });
      });
    };

    const store = (from, part) => {
      swr.set(part.swr, from);
      worst.set(part.worst, from);
      survived.set(part.survived, from);
      ends.set(part.ends, from * 10);
    };

    let count = 1;
    try {
      count = Math.max(1, Math.min(16, (navigator.hardwareConcurrency || 4) - 1));
      const doneBy = new Array(count).fill(0);
      let finished = 0;
      for (let w = 0; w < count; w++) {
        const from = Math.floor((w * total) / count);
        const to = Math.floor(((w + 1) * total) / count);
        const worker = new Worker('sequence-risk/optimizer-worker.js');
        worker.onmessage = (e) => {
          if (token !== runToken) return;
          if (e.data.type === 'progress') {
            doneBy[w] = e.data.done;
            const done = doneBy.reduce((a, b) => a + b, 0);
            App.showStatus(`${label}… ${Math.round((done / total) * 100)}%`);
            return;
          }
          store(e.data.from, e.data);
          doneBy[w] = to - from;
          if (++finished === count) finish();
        };
        worker.onerror = (err) => {
          if (token !== runToken) return;
          cancel();
          App.setRunning(false);
          App.showStatus(`The optimizer stopped with an error: ${err.message || 'worker failed'}.`, 'error');
        };
        worker.postMessage({ data, step: STEP, from, to });
        workers.push(worker);
      }
    } catch (err) {
      // No workers (e.g. the page was opened from a file): score on the
      // page itself, in slices so the progress text can repaint.
      workers.forEach((w) => w.terminate());
      workers = [];
      let from = 0;
      const slice = () => {
        if (token !== runToken) return;
        const to = Math.min(total, from + 60);
        store(from, Core.scoreAllocations(data, grid, from, to));
        from = to;
        App.showStatus(`${label}… ${Math.round((from / total) * 100)}%`);
        if (from < total) setTimeout(slice, 0);
        else finish();
      };
      setTimeout(slice, 0);
    }
  }

  // Scores an explicit list of mixes ([stock, bond, infl] percentages, any
  // precision) across the workers. Resolves to { swr, worst, survived, ends }.
  function scoreList(data, allocs, token) {
    const total = allocs.length;
    return new Promise((resolve, reject) => {
      const out = { swr: new Float64Array(total), worst: new Int32Array(total), survived: new Int32Array(total), ends: new Float64Array(total * 10) };
      const put = (from, part) => {
        out.swr.set(part.swr, from);
        out.worst.set(part.worst, from);
        out.survived.set(part.survived, from);
        out.ends.set(part.ends, from * 10);
      };
      let count = 1;
      try {
        count = Math.max(1, Math.min(16, (navigator.hardwareConcurrency || 4) - 1, total));
        let finished = 0;
        for (let w = 0; w < count; w++) {
          const from = Math.floor((w * total) / count);
          const to = Math.floor(((w + 1) * total) / count);
          const worker = new Worker('sequence-risk/optimizer-worker.js');
          worker.onmessage = (e) => {
            if (token !== runToken) return worker.terminate();
            if (e.data.type !== 'done') return;
            put(e.data.from, e.data);
            worker.terminate();
            if (++finished === count) resolve(out);
          };
          worker.onerror = (err) => reject(err.message || 'worker failed');
          worker.postMessage({ data, allocs, from, to });
          workers.push(worker);
        }
      } catch (err) {
        put(0, Core.scoreAllocations(data, allocs, 0, total));
        resolve(out);
      }
    });
  }

  // The 1% map can sit just off the true best mix. This zooms in on the
  // best few spots of the map (separate peaks, in case two regions are
  // close): every mix in 0.1% steps within 1 point of each, then 0.01%
  // steps within 0.1 point of the winner, then 0.001% within 0.01. Every
  // mix's rate is exact (pro-rata: closed form; bonds-first rules:
  // bisection to 0.0000001 points), so the result is the best mix to
  // 0.001% and its rate to 7 decimals.
  async function refine(data, coarse, token, progress) {
    const fineData = { ...data, tol: 1e-9 };
    // Peaks of the 1% map: mixes no lower than any neighbour.
    const at = (s, b) => (s >= 0 && b >= 0 && s + b <= N ? coarse.swr[indexOf(s, b)] : -Infinity);
    const peaks = [];
    for (let k = 0; k < grid.length; k++) {
      const [s, b] = grid[k];
      const v = coarse.swr[k];
      if ([[1, 0], [-1, 0], [0, 1], [0, -1], [1, -1], [-1, 1]].every(([ds, db]) => at(s + ds, b + db) <= v)) peaks.push(k);
    }
    peaks.sort((a, b) => coarse.swr[b] - coarse.swr[a] || coarse.survived[b] - coarse.survived[a]);
    const top = coarse.swr[peaks[0]];
    const seeds = peaks.filter((k) => coarse.swr[k] >= top - 0.0005).slice(0, 3).map((k) => grid[k].slice(0, 2));
    const around = (centers, h, n) => {
      const seen = new Set();
      const list = [];
      for (const [s0, b0] of centers) {
        for (let i = -n; i <= n; i++) {
          for (let j = -n; j <= n; j++) {
            const s = +(s0 + i * h).toFixed(6);
            const b = +(b0 + j * h).toFixed(6);
            const r = +(100 - s - b).toFixed(6);
            if (s < 0 || b < 0 || r < 0) continue;
            const key = `${s}/${b}`;
            if (seen.has(key)) continue;
            seen.add(key);
            list.push([s, b, r]);
          }
        }
      }
      return list;
    };
    let tested = 0;
    let best = null;
    const stages = [[0.1, 10], [0.01, 10], [0.001, 10]];
    for (let n = 0; n < stages.length; n++) {
      const [h, w] = stages[n];
      const allocs = around(best ? [best.alloc] : seeds, h, w);
      progress(`step ${n + 1} of ${stages.length} (${allocs.length.toLocaleString()} mixes in ${h}% steps)`);
      const r = await scoreList(fineData, allocs, token);
      if (token !== runToken) return null;
      tested += allocs.length;
      let k0 = 0;
      for (let k = 1; k < allocs.length; k++) if (r.swr[k] > r.swr[k0] || (r.swr[k] === r.swr[k0] && r.survived[k] > r.survived[k0])) k0 = k;
      best = { alloc: allocs[k0], swr: r.swr[k0], worst: r.worst[k0], survived: r.survived[k0], ends: r.ends.slice(k0 * 10, k0 * 10 + 10) };
    }
    return { ...best, tested };
  }

  // ---------------------------------------------------------------------
  // Results
  // ---------------------------------------------------------------------

  function show(r) {
    const ranked = Array.from(grid.keys()).sort((a, b) => r.swr[b] - r.swr[a] || r.survived[b] - r.survived[a]);
    res = { ...r, ranked, best: ranked[0], hist: historyStats(r) };
    selectedIdx = res.best;
    yours = [r.config.allocStock, r.config.allocBond, r.config.allocInflation];
    basisUserLabel.textContent = `Your ${App.formatDollarsCompact(r.config.annualSpending)}/yr`;
    section.classList.remove('hidden');
    renderStats();
    renderTop();
    renderSelected();
    drawMap();
    drawScatter();
    section.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // Each mix's full-history record (no withdrawals), rebalanced on the
  // rebalancing setting: see Core.seriesStats.
  function historyStats(r) {
    const every = r.config.rebalanceSettingMonths;
    const n = grid.length;
    const out = {
      cagr: new Float64Array(n),
      mdd: new Float64Array(n),
      mar: new Float64Array(n),
      sharpe: HURDLES.map(() => new Float64Array(n)),
      sortino: HURDLES.map(() => new Float64Array(n)),
      every,
    };
    for (let k = 0; k < n; k++) {
      const [s, b, i] = grid[k];
      const st = Core.seriesStats(r.data, s / 100, b / 100, i / 100, every, HURDLES);
      out.cagr[k] = st.cagr;
      // Float noise makes a drawdown-free mix (pure inflation bonds at a
      // non-negative real yield) look like a ~1e-16 drop.
      out.mdd[k] = st.mdd > -1e-9 ? 0 : st.mdd;
      out.mar[k] = out.mdd[k] < 0 ? st.cagr / -out.mdd[k] : Infinity;
      HURDLES.forEach((_, h) => {
        out.sharpe[h][k] = st.sharpe[h];
        out.sortino[h][k] = st.sortino[h];
      });
    }
    return out;
  }
  function hurdleIdx() {
    return Number(document.querySelector('input[name="opt-hurdle"]:checked').value);
  }
  const HIST_NAMES = { cagr: 'Real CAGR', mdd: 'Max drawdown', mar: 'MAR', sharpe: 'Sharpe', sortino: 'Sortino' };
  const HIST_PHRASE = { cagr: 'real CAGR', mdd: 'max drawdown', mar: 'MAR', sharpe: 'Sharpe ratio', sortino: 'Sortino ratio' };
  // A history stat for one mix, as a number (fractions for cagr / mdd).
  function histVal(idx, stat, h = hurdleIdx()) {
    const H = res.hist;
    return stat === 'sharpe' || stat === 'sortino' ? H[stat][h][idx] : H[stat][idx];
  }
  function fmtHist(stat, v) {
    if (!Number.isFinite(v)) return v > 0 ? 'no loss' : '—';
    if (stat === 'cagr') return `${(v * 100).toFixed(2)}%`;
    if (stat === 'mdd') return v === 0 ? '0%' : `${(v * 100).toFixed(1)}%`;
    return v.toFixed(2);
  }
  const rebalText = (every) => ({ 0: 'never rebalanced', 1: 'rebalanced monthly', 3: 'rebalanced quarterly', 6: 'rebalanced twice a year', 12: 'rebalanced yearly' }[every] || `rebalanced every ${every} months`);
  function historyLine(idx) {
    const h = hurdleIdx();
    return `CAGR ${fmtHist('cagr', histVal(idx, 'cagr'))} · max DD ${fmtHist('mdd', histVal(idx, 'mdd'))} · MAR ${fmtHist('mar', histVal(idx, 'mar'))} · Sharpe ${fmtHist('sharpe', histVal(idx, 'sharpe', h))} · Sortino ${fmtHist('sortino', histVal(idx, 'sortino', h))}`;
  }

  const pct = (v, d = 2) => `${(v * 100).toFixed(d)}%`;
  const allocText = ([s, b, i]) => `${s}% stocks · ${b}% bonds · ${i}% inflation-adjusted bonds`;
  const allocShort = ([s, b, i]) => `${s} / ${b} / ${i}`;
  const successPct = (idx) => (res.survived[idx] / res.numCycles) * 100;
  const periodText = (c) => `${App.formatMonthKey(res.keys[c])} – ${App.formatMonthKey(res.keys[c + res.months - 1])}`;

  // Ending balances, in today's dollars: stat is one of Core.END_STATS
  // (mean, median, p10, min, max), basis 'swr' (spending at the mix's own
  // safe rate) or 'user' (your spending).
  const STAT_NAMES = { median: 'Median', mean: 'Average', p10: '10th percentile', min: 'Lowest', max: 'Highest' };
  const endVal = (idx, stat, basis) =>
    res.ends[idx * 10 + (basis === 'user' ? 5 : 0) + Core.END_STATS.indexOf(stat)] * res.config.initialPortfolio;
  const money = (v) => App.formatDollarsCompact(v);
  function endBasis() {
    return document.querySelector('input[name="opt-end-basis"]:checked').value;
  }
  // The ending-balance statistic in view: the map's if it shows one, else
  // the median.
  function endStat() {
    const m = metric();
    return m.startsWith('end-') ? m.slice(4) : 'median';
  }
  const basisText = (basis) => (basis === 'user' ? `spending your ${money(res.config.annualSpending)}/yr` : 'spending at its own safe rate');

  function yoursIdx() {
    if (!yours) return null;
    const [s, b, i] = yours;
    if (![s, b, i].every((v) => Number.isInteger(v) && v >= 0) || s + b + i !== 100) return null;
    return indexOf(s, b);
  }

  function renderStats() {
    const { config, best } = res;
    const bestSwr = res.swr[best];
    const userRate = config.annualSpending / config.initialPortfolio;
    const near = res.ranked.filter((i) => res.swr[i] >= bestSwr - 0.001).length;
    const yi = yoursIdx();
    const bestSuccess = successPct(best);
    const lines = [
      `<div class="headline">Best allocation: ${allocText(grid[best])}, with a safe withdrawal rate of ${pct(bestSwr)}, or ${App.formatDollars(bestSwr * config.initialPortfolio)} a year on ${App.formatDollars(config.initialPortfolio)}, ${config.strategy.kind === 'gk' ? 'as the starting spending, then moved by the guardrails' : 'raised with inflation'}. Its worst period was ${periodText(res.worst[best])}.</div>`,
      `<div>Your planned ${App.formatDollars(config.annualSpending)} a year is a ${pct(userRate)} withdrawal rate. At that rate the best allocation survived
        <span class="success-rate ${bestSuccess >= 99.95 ? 'good' : bestSuccess < 80 ? 'bad' : ''}">${bestSuccess.toFixed(1)}%</span> of ${res.numCycles.toLocaleString()} historical periods.</div>`,
    ];
    if (res.fine) {
      const f = res.fine;
      const gain = f.swr - bestSwr;
      const w = (v) => `${+v.toFixed(3)}%`;
      lines.splice(1, 0, `<div><strong>Fine search:</strong> the exact best mix is ${w(f.alloc[0])} stocks, ${w(f.alloc[1])} bonds, ${w(f.alloc[2])} inflation-adjusted bonds (to 0.001%), with a safe withdrawal rate of ${(f.swr * 100).toFixed(4)}%${gain > 5e-7 ? `, ${(gain * 100).toFixed(4)} points above the best 1% step (${App.formatDollars(gain * config.initialPortfolio)} a year more on ${App.formatDollars(config.initialPortfolio)})` : ', the same as the best 1% step'}. Its worst period was ${periodText(f.worst)}.</div>`);
    }
    if (yi !== null) {
      const diff = res.swr[yi] - bestSwr;
      lines.push(`<div>Your allocation (${allocShort(yours)}) has a safe withdrawal rate of ${pct(res.swr[yi])}${diff < -0.00005 ? `, ${(Math.abs(diff) * 100).toFixed(2)} points below the best` : ', tied with the best'}, and survived ${successPct(yi).toFixed(1)}% of periods at your spending.</div>`);
    }
    // Near-ties on SWR can end with very different balances: name the mix
    // among them that left the most behind.
    const nearTop = res.ranked.filter((i) => res.swr[i] >= bestSwr - 0.001);
    const richest = nearTop.reduce((a, b2) => (endVal(b2, 'median', 'swr') > endVal(a, 'median', 'swr') ? b2 : a), best);
    lines.push(`<div>At its own safe rate, the best allocation's median period ended with ${money(endVal(best, 'median', 'swr'))} in today's dollars (10th percentile ${money(endVal(best, 'p10', 'swr'))}, highest ${money(endVal(best, 'max', 'swr'))}).${richest !== best ? ` Among the allocations within 0.10 points of the best rate, ${allocShort(grid[richest])} left the most behind: a median of ${money(endVal(richest, 'median', 'swr'))} at a ${pct(res.swr[richest])} rate.` : ''}</div>`);
    lines.push(`<div>${App.describeSpendingSetup(config).replace(/was taken/g, 'is taken')}${config.incomes.length || config.spendingChanges.length ? ' The safe withdrawal rate is the base spending as a share of the starting portfolio; income and spending changes come on top of it.' : ''}${config.strategy.kind === 'gk' ? ` Under guardrails, the safe withdrawal rate is the highest starting rate at which no period ran out of money${config.strategy.floor > 0 ? ' or cut spending below your floor. The cuts depend on how far the portfolio falls, not on how much you spend, so a floor can be broken at any starting rate: a mix showing 0% breaks it in some period whatever you spend (a lower floor or smaller cuts help)' : ''}.` : ''}</div>`);
    lines.push(`<div class="muted">${near.toLocaleString()} allocation${near === 1 ? '' : 's'} come${near === 1 ? 's' : ''} within 0.10 points of the best. ${near > 20 ? 'The top is a broad plateau rather than a single point, so treat the exact winner loosely. Anything in the brightest zone did about as well in history.' : 'The top is fairly sharp.'} History is one sample: the best mix for these past periods is not guaranteed to be the best for yours.</div>`);
    statsEl.innerHTML = lines.join('');
  }

  function renderTop() {
    const rows = res.ranked.slice(0, 12).map((idx, n) => {
      const [s, b, i] = grid[idx];
      return `<tr data-idx="${idx}" class="${idx === selectedIdx ? 'selected' : ''}">
        <td>${n + 1}</td><td>${s}%</td><td>${b}%</td><td>${i}%</td>
        <td class="num">${pct(res.swr[idx], 3)}</td>
        <td class="num">${successPct(idx).toFixed(1)}%</td>
        <td class="num">${money(endVal(idx, 'median', 'swr'))}</td>
        <td>${App.formatMonthKey(res.keys[res.worst[idx]])}</td></tr>`;
    }).join('');
    topEl.innerHTML = `<thead><tr><th>#</th><th title="Stocks">Stk</th><th title="Bonds">Bnd</th><th title="Inflation-adjusted bonds">Infl</th><th class="num" title="Safe withdrawal rate">SWR</th><th class="num" title="Share of periods that survived at your spending">At yours</th><th class="num" title="Median ending balance at this mix's own safe rate, in today's dollars">Median end</th><th title="Start of the period that set the safe withdrawal rate">Worst start</th></tr></thead><tbody>${rows}</tbody>`;
  }

  topEl.addEventListener('click', (e) => {
    const row = e.target.closest('tr[data-idx]');
    if (row) select(Number(row.dataset.idx));
  });

  function select(idx) {
    selectedIdx = idx;
    renderTop();
    renderSelected();
    paintOverlay();
    paintScatterOverlay();
  }

  // The selected allocation's worst periods: every cycle's break-even rate,
  // keeping the lowest per start year so one bad stretch doesn't fill the
  // whole list with neighboring months.
  function renderSelected() {
    const idx = selectedIdx;
    const [s, b, i] = grid[idx];
    const { data, config, numCycles } = res;
    const byYear = new Map();
    for (let c = 0; c < numCycles; c++) {
      const rate = Core.cycleBreakEvenRate(data, c, s / 100, b / 100, i / 100);
      const year = res.keys[c].slice(0, 4);
      const cur = byYear.get(year);
      if (!cur || rate < cur.rate) byYear.set(year, { rate, c });
    }
    const worstYears = [...byYear.values()].sort((a, b2) => a.rate - b2.rate).slice(0, 6);
    const isBest = idx === res.best;
    selectedEl.innerHTML = `
      <div class="opt-sel-kicker">${isBest ? '★ Best allocation' : 'Selected allocation'}</div>
      <div class="opt-sel-alloc">
        <span><span class="data-swatch data-stock"></span>${s}% stocks</span>
        <span><span class="data-swatch data-bond"></span>${b}% bonds</span>
        <span><span class="data-swatch data-inflation"></span>${i}% inflation-adjusted</span>
      </div>
      <div class="opt-sel-big">${pct(res.swr[idx])}<small>safe withdrawal rate · ${App.formatDollars(res.swr[idx] * config.initialPortfolio)}/yr</small></div>
      <div class="opt-sel-line">Survived ${res.survived[idx].toLocaleString()} of ${numCycles.toLocaleString()} periods (${successPct(idx).toFixed(1)}%) at your ${App.formatDollars(config.annualSpending)}/yr.</div>
      <div class="opt-sel-sub">Ending balance, today's dollars:</div>
      <table class="opt-ends">
        <thead><tr><th></th><th>At its ${pct(res.swr[idx])}</th><th>At your ${money(config.annualSpending)}</th></tr></thead>
        <tbody>${['median', 'mean', 'p10', 'min', 'max'].map((st) => `<tr class="${metric() === 'end-' + st ? 'current' : ''}"><td>${STAT_NAMES[st]}</td><td>${money(endVal(idx, st, 'swr'))}</td><td>${money(endVal(idx, st, 'user'))}</td></tr>`).join('')}</tbody>
      </table>
      <div class="opt-sel-sub">Full history, ${App.formatMonthKey(res.keys[0])} – ${App.formatMonthKey(res.keys[res.keys.length - 1])}, no withdrawals, ${rebalText(res.hist.every)}, after inflation:</div>
      <table class="opt-ends">
        <tbody>${['cagr', 'mdd', 'mar', 'sharpe', 'sortino'].map((st) => `<tr class="${metric() === 'st-' + st ? 'current' : ''}"><td>${HIST_NAMES[st]}${st === 'sharpe' || st === 'sortino' ? ` <small>(risk-free: inflation${hurdleIdx() ? ' + 1%' : ''})</small>` : ''}</td><td>${fmtHist(st, histVal(idx, st))}</td></tr>`).join('')}</tbody>
      </table>
      <div class="opt-sel-sub">Worst periods (lowest rate per start year):</div>
      <ol class="opt-worst">${worstYears.map((w) => `<li><span>${periodText(w.c)}</span><span class="num">${pct(w.rate)}</span></li>`).join('')}</ol>
      <button type="button" class="detail-button primary" id="opt-backtest">Backtest this allocation</button>`;
    selectedEl.querySelector('#opt-backtest').addEventListener('click', () => App.backtestAllocation(s, b, i));
  }

  // ---------------------------------------------------------------------
  // Ternary map
  // ---------------------------------------------------------------------

  function redrawAll() {
    if (!res) return;
    drawMap();
    drawScatter();
    renderSelected();
  }
  metricInputs.forEach((el) => el.addEventListener('change', redrawAll));
  basisInputs.forEach((el) => el.addEventListener('change', redrawAll));
  hurdleInputs.forEach((el) => el.addEventListener('change', redrawAll));
  zoomToggle.addEventListener('change', () => res && drawMap());
  window.addEventListener('resize', () => {
    if (res && !section.classList.contains('hidden')) {
      drawMap();
      drawScatter();
    }
  });

  function metric() {
    return document.querySelector('input[name="opt-metric"]:checked').value;
  }

  // The colored measure. Ending balances are colored on a log scale (a
  // mix that ends with $4M vs $2M differs as much as $1M vs $500k), with
  // everything at or below 1% of the starting portfolio sharing the
  // bottom color. scale.fmt labels a colored value; scale.floor is set
  // when that bottom bin is in use.
  function colorScale() {
    const m = metric();
    if (m === 'swr') return { vals: Float64Array.from(res.swr, (v) => v * 100), fmt: (v, d = 2) => `${v.toFixed(d)}%`, title: ['SWR'], digits: 2 };
    if (m === 'success') return { vals: Float64Array.from(res.survived, (v) => (v / res.numCycles) * 100), fmt: (v, d = 1) => `${v.toFixed(d)}%`, title: ['Success'], digits: 1 };
    if (m.startsWith('st-')) return histScale(m.slice(3));
    const stat = m.slice(4);
    const basis = endBasis();
    const floor = res.config.initialPortfolio * 0.01;
    const vals = new Float64Array(grid.length);
    let floored = false;
    for (let k = 0; k < grid.length; k++) {
      const v = endVal(k, stat, basis);
      if (v <= floor) floored = true;
      vals[k] = Math.log10(Math.max(v, floor));
    }
    return { vals, log: true, lowClip: floored, fmt: (v) => money(Math.pow(10, v)), title: [STAT_NAMES[stat] === '10th percentile' ? '10th pct' : STAT_NAMES[stat], 'ending $'] };
  }

  // Full-history stats. CAGR and drawdown are shown in percent. The ratios
  // blow up near a riskless corner (pure inflation bonds: no drawdown, no
  // volatility), so they're colored over their 2nd-98th percentile range
  // and anything beyond shares the end color.
  function histScale(stat) {
    const n = grid.length;
    const raw = new Float64Array(n);
    for (let k = 0; k < n; k++) raw[k] = histVal(k, stat);
    const pctStat = stat === 'cagr' || stat === 'mdd';
    let lo = -Infinity;
    let hi = Infinity;
    if (!pctStat) {
      const finite = Float64Array.from(raw.filter(Number.isFinite)).sort();
      lo = d3.quantileSorted(finite, 0.02);
      hi = d3.quantileSorted(finite, 0.98);
    }
    let lowClip = false;
    let highClip = false;
    const vals = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      let v = raw[k];
      if (v < lo) {
        v = lo;
        lowClip = true;
      }
      if (v > hi) {
        v = hi;
        highClip = true;
      }
      vals[k] = pctStat ? v * 100 : v;
    }
    const title = { cagr: ['Real', 'CAGR'], mdd: ['Max', 'drawdown'], mar: ['MAR'], sharpe: ['Sharpe'], sortino: ['Sortino'] }[stat];
    return pctStat
      ? { vals, fmt: (v, d = 1) => `${v.toFixed(d)}%`, title, digits: 2 }
      : { vals, lowClip, highClip, fmt: (v) => v.toFixed(2), title, digits: 2 };
  }

  const LUT = d3.range(256).map((k) => {
    const c = d3.rgb(d3.interpolatePlasma(0.04 + (k / 255) * 0.94));
    return [c.r, c.g, c.b];
  });

  function drawMap() {
    const dpr = window.devicePixelRatio || 1;
    const cssW = Math.max(320, canvas.parentElement.clientWidth - 16);
    const side = Math.min(cssW - 150, 640);
    const triH = (side * Math.sqrt(3)) / 2;
    const cssH = Math.round(triH + 90);
    canvas.style.width = cssW + 'px';
    canvas.style.height = cssH + 'px';
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    const ctx = canvas.getContext('2d');

    const left = Math.max(56, (cssW - 110 - side) / 2);
    const VS = { x: left + side / 2, y: 34 }; // stocks corner (top)
    const VB = { x: left, y: 34 + triH }; // bonds corner (bottom left)
    const VI = { x: left + side, y: 34 + triH }; // inflation-bond corner (bottom right)
    const toXY = (s, b, i) => ({ x: (s * VS.x + b * VB.x + i * VI.x) / 100, y: (s * VS.y + b * VB.y + i * VI.y) / 100 });
    // Barycentric weights (in percent) of a CSS-pixel point.
    const det = (VB.y - VI.y) * (VS.x - VI.x) + (VI.x - VB.x) * (VS.y - VI.y);
    const toBary = (x, y) => {
      const s = ((VB.y - VI.y) * (x - VI.x) + (VI.x - VB.x) * (y - VI.y)) / det;
      const b = ((VI.y - VS.y) * (x - VI.x) + (VS.x - VI.x) * (y - VI.y)) / det;
      return [s * 100, b * 100, (1 - s - b) * 100];
    };

    const scale = colorScale();
    const vals = scale.vals;
    const swrVals = Float64Array.from(res.swr, (v) => v * 100);
    basisRow.classList.toggle('disabled', !metric().startsWith('end-'));
    hurdleRow.classList.toggle('disabled', !/^st-(sharpe|sortino)$/.test(metric()));
    let hi = -Infinity;
    let lo = Infinity;
    for (const v of vals) {
      if (v > hi) hi = v;
      if (v < lo) lo = v;
    }
    if (zoomToggle.checked) lo = d3.quantileSorted(Float64Array.from(vals).sort(), 0.75);
    const flat = hi - lo < 1e-9;
    if (flat) lo = hi - 1;
    showFlatNote(flat);
    const colorIdx = (v) => Math.max(0, Math.min(255, Math.round(((v - lo) / (hi - lo)) * 255)));

    // Smooth fill: every pixel interpolates the scores of the three grid
    // allocations around it (linear within each small grid triangle).
    const img = ctx.createImageData(canvas.width, canvas.height);
    const px = img.data;
    const y0 = Math.floor(VS.y * dpr);
    const y1 = Math.ceil(VB.y * dpr);
    const x0 = Math.floor(VB.x * dpr);
    const x1 = Math.ceil(VI.x * dpr);
    for (let py = y0; py <= y1; py++) {
      for (let qx = x0; qx <= x1; qx++) {
        const [S, B, I] = toBary((qx + 0.5) / dpr, (py + 0.5) / dpr);
        if (S < -0.3 || B < -0.3 || I < -0.3) continue;
        const v = sample(vals, Math.max(0, Math.min(100, S)), Math.max(0, Math.min(100, B)));
        const c = LUT[colorIdx(v)];
        const o = (py * canvas.width + qx) * 4;
        px[o] = c[0];
        px[o + 1] = c[1];
        px[o + 2] = c[2];
        px[o + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // 10% gridlines for each asset, then the outline.
    ctx.strokeStyle = 'rgba(16,18,24,0.22)';
    ctx.lineWidth = 1;
    for (let k = 10; k < 100; k += 10) {
      [[toXY(k, 100 - k, 0), toXY(k, 0, 100 - k)], [toXY(100 - k, k, 0), toXY(0, k, 100 - k)], [toXY(100 - k, 0, k), toXY(0, 100 - k, k)]].forEach(([a, b]) => {
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      });
    }

    // Iso-lines are always safe withdrawal rate.
    let sLo = Infinity;
    let sHi = -Infinity;
    for (const v of swrVals) {
      if (v < sLo) sLo = v;
      if (v > sHi) sHi = v;
    }
    if (metric() === 'swr' && zoomToggle.checked) sLo = lo;
    const swrLevels = d3.ticks(sLo, sHi, 7).filter((L) => L > sLo && L < sHi);
    drawContours(ctx, swrVals, swrLevels, toXY);

    ctx.strokeStyle = 'rgba(255,255,255,0.35)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(VS.x, VS.y);
    ctx.lineTo(VB.x, VB.y);
    ctx.lineTo(VI.x, VI.y);
    ctx.closePath();
    ctx.stroke();

    // Corner and edge labels, plus 20% ticks along each edge.
    ctx.fillStyle = '#e6e8f0';
    ctx.font = '600 12px "Google Sans", Roboto, Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText('100% stocks', VS.x, VS.y - 8);
    ctx.textBaseline = 'top';
    ctx.textAlign = 'right';
    ctx.fillText('100% bonds', VB.x + 30, VB.y + 26);
    ctx.textAlign = 'left';
    ctx.fillText('100% inflation-adj. bonds', VI.x - 40, VI.y + 26);
    ctx.font = '11px "Google Sans", Roboto, Arial, sans-serif';
    ctx.fillStyle = '#adafb8';
    ctx.textAlign = 'center';
    ctx.fillText('no stocks: bonds ↔ inflation-adj. bonds', (VB.x + VI.x) / 2, VB.y + 26);
    for (let k = 20; k < 100; k += 20) {
      const pb = toXY(0, 100 - k, k); // bottom edge, labeled by inflation-bond %
      ctx.textBaseline = 'top';
      ctx.textAlign = 'center';
      ctx.fillText(`${k}`, pb.x, pb.y + 6);
      const pl = toXY(k, 100 - k, 0); // left edge, labeled by stock %
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(`${k}`, pl.x - 6, pl.y);
      const pr = toXY(k, 0, 100 - k); // right edge, labeled by stock %
      ctx.textAlign = 'left';
      ctx.fillText(`${k}`, pr.x + 6, pr.y);
    }
    ctx.save();
    const midL = toXY(50, 50, 0);
    ctx.translate(midL.x - 30, midL.y);
    ctx.rotate(-Math.PI / 3);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText('stock % · no inflation-adj. bonds', 0, 0);
    ctx.restore();
    ctx.save();
    const midR = toXY(50, 0, 50);
    ctx.translate(midR.x + 30, midR.y);
    ctx.rotate(Math.PI / 3);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText('stock % · no bonds', 0, 0);
    ctx.restore();

    drawColorbar(ctx, cssW, lo, hi, scale);

    baseSnapshot = ctx.getImageData(0, 0, canvas.width, canvas.height);
    geom = { dpr, toXY, toBary, vals, lo, hi, scale };
    paintOverlay();
  }

  // Linear interpolation inside the grid triangle containing (S, B).
  function sample(vals, S, B) {
    let s0 = Math.min(N - 1, Math.floor(S / STEP));
    let b0 = Math.floor(B / STEP);
    if (s0 + b0 > N - 1) b0 = Math.max(0, N - 1 - s0);
    const fs = S / STEP - s0;
    const fb = B / STEP - b0;
    const v = (s, b) => vals[indexOf(Math.min(s, N), Math.min(b, N - Math.min(s, N)))];
    if (fs + fb <= 1) return v(s0, b0) * (1 - fs - fb) + v(s0 + 1, b0) * fs + v(s0, b0 + 1) * fb;
    return v(s0 + 1, b0 + 1) * (fs + fb - 1) + v(s0 + 1, b0) * (1 - fb) + v(s0, b0 + 1) * (1 - fs);
  }

  // Iso-lines (the 2-D version of an isosurface) by marching triangles
  // over the grid, each labeled once near its middle.
  function drawContours(ctx, vals, levels, toXY) {
    const tris = [];
    for (let s = 0; s < N; s++) {
      for (let b = 0; b < N - s; b++) {
        tris.push([[s, b], [s + 1, b], [s, b + 1]]);
        if (s + b <= N - 2) tris.push([[s + 1, b], [s, b + 1], [s + 1, b + 1]]);
      }
    }
    const pt = ([s, b]) => toXY(s * STEP, b * STEP, 100 - (s + b) * STEP);
    const val = ([s, b]) => vals[indexOf(s, b)];
    const fmt = (L) => `${+L.toFixed(2)}%`;
    const labels = [];
    levels.forEach((L) => {
      const segs = [];
      tris.forEach((t) => {
        const cross = [];
        for (let e = 0; e < 3; e++) {
          const a = t[e];
          const c = t[(e + 1) % 3];
          const va = val(a) - L;
          const vc = val(c) - L;
          if ((va < 0) !== (vc < 0)) {
            const f = va / (va - vc);
            const pa = pt(a);
            const pc = pt(c);
            cross.push({ x: pa.x + (pc.x - pa.x) * f, y: pa.y + (pc.y - pa.y) * f });
          }
        }
        if (cross.length === 2) segs.push(cross);
      });
      if (!segs.length) return;
      ctx.strokeStyle = 'rgba(255,255,255,0.55)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      segs.forEach(([a, b]) => {
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
      });
      ctx.stroke();
      const mid = segs[Math.floor(segs.length / 2)];
      labels.push({ x: (mid[0].x + mid[1].x) / 2, y: (mid[0].y + mid[1].y) / 2, text: fmt(L) });
    });
    ctx.font = '600 11px "Google Sans", Roboto, Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    labels.forEach((l) => {
      const w = ctx.measureText(l.text).width + 8;
      ctx.fillStyle = 'rgba(16,18,24,0.78)';
      ctx.beginPath();
      ctx.roundRect(l.x - w / 2, l.y - 8, w, 16, 4);
      ctx.fill();
      ctx.fillStyle = '#e6e8f0';
      ctx.fillText(l.text, l.x, l.y);
    });
  }

  function drawColorbar(ctx, cssW, lo, hi, scale) {
    const x = cssW - 64;
    const top = 48;
    const h = 220;
    const w = 14;
    for (let k = 0; k < h; k++) {
      const c = LUT[Math.round((1 - k / (h - 1)) * 255)];
      ctx.fillStyle = `rgb(${c[0]},${c[1]},${c[2]})`;
      ctx.fillRect(x, top + k, w, 1.5);
    }
    ctx.strokeStyle = 'rgba(255,255,255,0.25)';
    ctx.strokeRect(x, top, w, h);
    ctx.fillStyle = '#adafb8';
    ctx.font = '11px "Google Sans", Roboto, Arial, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const yFor = (v) => top + h - ((v - lo) / (hi - lo)) * h;
    let ticks;
    if (scale.log) {
      // Round dollar amounts: 1, 2 and 5 times a power of ten.
      ticks = [];
      for (let e = Math.floor(lo); e <= Math.ceil(hi); e++) {
        [1, 2, 5].forEach((m) => {
          const L = Math.log10(m) + e;
          if (L > lo && L < hi) ticks.push(L);
        });
      }
      if (ticks.length > 7) ticks = ticks.filter((L) => Math.abs(L - Math.round(L)) < 1e-9 || Math.abs(L - Math.round(L) - Math.log10(2)) > 0.01);
    } else {
      ticks = d3.ticks(lo, hi, 7).filter((L) => L > lo && L < hi);
    }
    const label = (v, isEnd) => (scale.log ? scale.fmt(v) : scale.fmt(v, isEnd ? scale.digits : Math.max(0, scale.digits - 1)));
    [lo, ...ticks, hi].forEach((v, n, arr) => {
      const y = yFor(v);
      const isEnd = n === 0 || n === arr.length - 1;
      if (!isEnd && (Math.abs(y - yFor(lo)) < 12 || Math.abs(y - yFor(hi)) < 12)) return;
      ctx.fillRect(x + w, y - 0.5, 4, 1);
      const clipped = !zoomToggle.checked && ((n === 0 && scale.lowClip) || (n === arr.length - 1 && scale.highClip));
      const text = clipped ? `${n === 0 ? '≤' : '≥'}${label(v, true)}` : label(v, isEnd);
      ctx.fillText(text, x + w + 7, y);
    });
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillStyle = '#e6e8f0';
    scale.title.forEach((t, n) => ctx.fillText(t, x + w / 2 + 8, top - 10 - (scale.title.length - 1 - n) * 13));
    if (zoomToggle.checked) {
      ctx.fillStyle = '#adafb8';
      ctx.textBaseline = 'top';
      ctx.fillText('and below', x + w / 2 + 8, top + h + 8);
    }
  }

  // A measure that's the same everywhere (the lowest ending balance at each
  // mix's own safe rate is ~$0 by definition) gets an explanation.
  function showFlatNote(flat) {
    let text = '';
    if (flat && metric() === 'end-min' && endBasis() === 'swr') {
      text = "Every mix shows the same color here because, spending at its own safe rate, each mix's worst period ends at about $0. That is what makes the rate the highest safe one. Switch to “Your spending” or another statistic to compare mixes.";
    } else if (flat && metric() === 'end-min') {
      text = `Every mix shows the same color here because every mix ran out of money in at least one historical period at your ${money(res.config.annualSpending)}/yr, so its lowest ending balance is $0. Try the 10th percentile, or each mix's own SWR.`;
    } else if (flat) {
      text = 'Every allocation has the same value for this measure, so the map is one color.';
    }
    flatNoteEl.textContent = text;
    flatNoteEl.classList.toggle('hidden', !text);
  }

  // Markers drawn over the stored map: ★ best, ○ yours, ring = selected,
  // small ring = hover.
  function paintOverlay() {
    if (!baseSnapshot || !geom) return;
    const ctx = canvas.getContext('2d');
    ctx.putImageData(baseSnapshot, 0, 0);
    ctx.setTransform(geom.dpr, 0, 0, geom.dpr, 0, 0);
    const at = (idx) => geom.toXY(...grid[idx]);

    const yi = yoursIdx();
    if (yi !== null) {
      const p = at(yi);
      ring(ctx, p, 7, '#8ab4f8', 2.5);
      tag(ctx, p, 'yours');
    }
    if (selectedIdx !== res.best) ring(ctx, at(selectedIdx), 8, '#ffffff', 2);
    star(ctx, at(res.best));
    if (hoverIdx !== null) ring(ctx, at(hoverIdx), 5, '#ffffff', 1.5);
  }

  function ring(ctx, p, r, color, width) {
    ctx.lineWidth = width + 2.5;
    ctx.strokeStyle = 'rgba(16,18,24,0.85)';
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.lineWidth = width;
    ctx.strokeStyle = color;
    ctx.stroke();
  }

  function star(ctx, p) {
    ctx.beginPath();
    for (let k = 0; k < 10; k++) {
      const r = k % 2 ? 4.2 : 10;
      const a = -Math.PI / 2 + (k * Math.PI) / 5;
      ctx.lineTo(p.x + r * Math.cos(a), p.y + r * Math.sin(a));
    }
    ctx.closePath();
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#101218';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fill();
  }

  function tag(ctx, p, text) {
    ctx.font = '600 11px "Google Sans", Roboto, Arial, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(16,18,24,0.85)';
    ctx.strokeText(text, p.x + 11, p.y);
    ctx.fillStyle = '#8ab4f8';
    ctx.fillText(text, p.x + 11, p.y);
  }

  function pick(clientX, clientY) {
    if (!geom) return null;
    const rect = canvas.getBoundingClientRect();
    const [S, B, I] = geom.toBary(clientX - rect.left, clientY - rect.top);
    if (S < -1.5 || B < -1.5 || I < -1.5) return null;
    const s = Math.max(0, Math.min(N, Math.round(S / STEP)));
    const b = Math.max(0, Math.min(N - s, Math.round(B / STEP)));
    return indexOf(s, b);
  }

  canvas.addEventListener('mousemove', (e) => {
    const idx = pick(e.clientX, e.clientY);
    if (idx === hoverIdx) return positionTooltip(e);
    hoverIdx = idx;
    paintOverlay();
    paintScatterOverlay();
    if (idx === null) {
      tooltip.classList.add('hidden');
      canvas.style.cursor = '';
      return;
    }
    canvas.style.cursor = 'pointer';
    const [s, b, i] = grid[idx];
    tooltip.innerHTML = `
      <div class="tooltip-start">${s}% stocks · ${b}% bonds · ${i}% infl-adj</div>
      <div class="tooltip-value">${pct(res.swr[idx])} SWR</div>
      <div class="tooltip-year">${successPct(idx).toFixed(1)}% of periods survive your spending</div>
      ${endTooltipLines(idx)}
      <div class="tooltip-year">Full history: ${historyLine(idx)}</div>
      <div class="tooltip-year">Worst: ${periodText(res.worst[idx])}</div>
      <div class="tooltip-hint">Click to select</div>`;
    tooltip.classList.remove('hidden');
    positionTooltip(e);
  });
  canvas.addEventListener('mouseleave', () => {
    hoverIdx = null;
    tooltip.classList.add('hidden');
    paintOverlay();
    paintScatterOverlay();
  });

  // Ending balances for a tooltip, at the basis picked above the map.
  function endTooltipLines(idx) {
    const basis = endBasis();
    const stat = endStat();
    return `<div class="tooltip-year">Ending balance ${basis === 'user' ? `at your ${money(res.config.annualSpending)}/yr` : 'at its SWR'}, today's $:</div>
      <div class="tooltip-year"><b>${STAT_NAMES[stat]} ${money(endVal(idx, stat, basis))}</b>${stat !== 'median' ? ` · median ${money(endVal(idx, 'median', basis))}` : ''}</div>
      <div class="tooltip-year">10th pct ${money(endVal(idx, 'p10', basis))} · range ${money(endVal(idx, 'min', basis))}–${money(endVal(idx, 'max', basis))}</div>`;
  }
  canvas.addEventListener('click', (e) => {
    const idx = pick(e.clientX, e.clientY);
    if (idx !== null) select(idx);
  });

  function positionTooltip(e) {
    if (tooltip.classList.contains('hidden')) return;
    const host = tooltip.parentElement.getBoundingClientRect();
    let left = e.clientX - host.left + 14;
    if (left + 240 > host.width) left = e.clientX - host.left - 250;
    tooltip.style.left = left + 'px';
    tooltip.style.top = Math.max(0, e.clientY - host.top - 14) + 'px';
  }

  // ---------------------------------------------------------------------
  // Frontier chart: safe withdrawal rate vs ending balance
  // ---------------------------------------------------------------------

  let sGeom = null;
  let sSnapshot = null;

  // Each mix's dot color: the three asset colors blended by weight.
  function mixColors() {
    const css = getComputedStyle(document.getElementById('view-seq'));
    const rgb = (name, fallback) => {
      const c = d3.rgb(css.getPropertyValue(name).trim() || fallback);
      return [c.r, c.g, c.b];
    };
    return [rgb('--series-stock', '#90e58c'), rgb('--series-bond', '#8ab4f8'), rgb('--series-inflation', '#c792ea')];
  }

  function drawScatter() {
    const stat = endStat();
    const basis = endBasis();
    const P = res.config.initialPortfolio;
    const histStat = metric().startsWith('st-') ? metric().slice(3) : null;
    document.getElementById('opt-scatter-title').textContent = `Safe withdrawal rate vs ${histStat ? HIST_PHRASE[histStat] : 'ending balance'}`;
    scatterSub.textContent = histStat
      ? `The mix's ${HIST_PHRASE[histStat]} over the full history (no withdrawals, ${rebalText(res.hist.every)}${histStat === 'sharpe' || histStat === 'sortino' ? `, risk-free rate: inflation${hurdleIdx() ? ' + 1%' : ''}` : ''}), against the safe withdrawal rate. Hover to compare, click to select.`
      : `${STAT_NAMES[stat]} ending balance across every historical period, ${basisText(basis)}, in today's dollars, against the safe withdrawal rate. Hover to compare, click to select.`;

    const dpr = window.devicePixelRatio || 1;
    const cssW = Math.max(320, scatter.parentElement.clientWidth - 16);
    const cssH = 360;
    scatter.style.width = cssW + 'px';
    scatter.style.height = cssH + 'px';
    scatter.width = Math.round(cssW * dpr);
    scatter.height = Math.round(cssH * dpr);
    const ctx = scatter.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const m = { l: 64, r: 20, t: 12, b: 40 };

    const floor = P * 0.01;
    const xs = Float64Array.from(res.swr, (v) => v * 100);
    let ys;
    let yFmt = money;
    let clipNote = '';
    if (histStat) {
      // Same values and clipping as the map's colors.
      const hs = histScale(histStat);
      ys = hs.vals;
      yFmt = (t) => (histStat === 'cagr' || histStat === 'mdd' ? `${+t.toFixed(1)}%` : `${+t.toFixed(2)}`);
      if (hs.lowClip || hs.highClip) clipNote = 'Values past the 2nd–98th percentile are drawn at the edge.';
    } else {
      ys = new Float64Array(grid.length);
      for (let k = 0; k < grid.length; k++) ys[k] = Math.max(endVal(k, stat, basis), floor);
    }
    const x = d3.scaleLinear().domain(d3.extent(xs)).nice().range([m.l, cssW - m.r]);
    const [yMin, yMax] = d3.extent(ys);
    const useLog = !histStat && yMax / yMin > 4;
    const pad = (yMax - yMin) * 0.04 || 1;
    const y = (useLog ? d3.scaleLog() : d3.scaleLinear())
      .domain(useLog ? [yMin, yMax] : histStat ? [yMin - pad, yMax + pad] : [Math.min(0, yMin), yMax * 1.05])
      .nice()
      .range([cssH - m.b, m.t]);

    // Axes and gridlines.
    ctx.font = '11px "Google Sans", Roboto, Arial, sans-serif';
    ctx.strokeStyle = 'rgba(255,255,255,0.07)';
    ctx.fillStyle = '#adafb8';
    ctx.lineWidth = 1;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    x.ticks(8).forEach((t) => {
      ctx.beginPath();
      ctx.moveTo(x(t), m.t);
      ctx.lineTo(x(t), cssH - m.b);
      ctx.stroke();
      ctx.fillText(`${+t.toFixed(2)}%`, x(t), cssH - m.b + 6);
    });
    ctx.fillText('Safe withdrawal rate', (m.l + cssW - m.r) / 2, cssH - 16);
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    let yTicks = y.ticks(6);
    if (yTicks.length > 8) yTicks = yTicks.filter((t) => /^[125]/.test(String(t)));
    yTicks.forEach((t) => {
      ctx.beginPath();
      ctx.moveTo(m.l, y(t));
      ctx.lineTo(cssW - m.r, y(t));
      ctx.stroke();
      ctx.fillText(yFmt(t), m.l - 6, y(t));
    });

    // Dots, in a deterministic shuffled order so no mix family always
    // paints on top.
    const cols = mixColors();
    const order = Array.from(grid.keys()).sort((a, b) => ((a * 2654435761) % 4093) - ((b * 2654435761) % 4093));
    order.forEach((k) => {
      const [s, b, i] = grid[k];
      const c = [0, 1, 2].map((j) => Math.round((cols[0][j] * s + cols[1][j] * b + cols[2][j] * i) / 100));
      ctx.fillStyle = `rgba(${c[0]},${c[1]},${c[2]},0.75)`;
      ctx.fillRect(x(xs[k]) - 1.5, y(ys[k]) - 1.5, 3, 3);
    });

    // Frontier: walk from the highest rate down, keeping each mix that
    // beats every higher-rate mix's balance.
    const byRate = Array.from(grid.keys()).sort((a, b) => xs[b] - xs[a] || ys[b] - ys[a]);
    const frontier = [];
    let best = -Infinity;
    byRate.forEach((k) => {
      if (ys[k] > best) {
        frontier.push(k);
        best = ys[k];
      }
    });
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    frontier.forEach((k, n) => (n ? ctx.lineTo(x(xs[k]), y(ys[k])) : ctx.moveTo(x(xs[k]), y(ys[k]))));
    ctx.stroke();
    const note = histStat ? clipNote : yMin <= floor ? `Bottom row: ${money(floor)} or less` : '';
    if (note) {
      ctx.fillStyle = '#adafb8';
      ctx.textAlign = 'left';
      ctx.textBaseline = histStat ? 'top' : 'bottom';
      ctx.fillText(note, m.l + 6, histStat ? m.t + 4 : cssH - m.b - 4);
    }

    sSnapshot = ctx.getImageData(0, 0, scatter.width, scatter.height);
    sGeom = { dpr, x, y, xs, ys, frontier: new Set(frontier) };
    paintScatterOverlay();
  }

  function paintScatterOverlay() {
    if (!sSnapshot || !sGeom || !res) return;
    const ctx = scatter.getContext('2d');
    ctx.putImageData(sSnapshot, 0, 0);
    ctx.setTransform(sGeom.dpr, 0, 0, sGeom.dpr, 0, 0);
    const at = (k) => ({ x: sGeom.x(sGeom.xs[k]), y: sGeom.y(sGeom.ys[k]) });
    const yi = yoursIdx();
    if (yi !== null) {
      ring(ctx, at(yi), 6, '#8ab4f8', 2.5);
      tag(ctx, at(yi), 'yours');
    }
    if (selectedIdx !== res.best) ring(ctx, at(selectedIdx), 7, '#ffffff', 2);
    star(ctx, at(res.best));
    if (hoverIdx !== null) ring(ctx, at(hoverIdx), 5, '#ffffff', 1.5);
  }

  function scatterPick(e) {
    if (!sGeom) return null;
    const rect = scatter.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    let bestK = null;
    let bestD = 64; // within 8 px
    for (let k = 0; k < grid.length; k++) {
      const dx = sGeom.x(sGeom.xs[k]) - px;
      const dy = sGeom.y(sGeom.ys[k]) - py;
      const d = dx * dx + dy * dy;
      if (d < bestD) {
        bestD = d;
        bestK = k;
      }
    }
    return bestK;
  }

  scatter.addEventListener('mousemove', (e) => {
    const k = scatterPick(e);
    if (k !== hoverIdx) {
      hoverIdx = k;
      paintScatterOverlay();
      paintOverlay();
    }
    if (k === null) {
      scatterTip.classList.add('hidden');
      scatter.style.cursor = '';
      return;
    }
    scatter.style.cursor = 'pointer';
    const [s, b, i] = grid[k];
    scatterTip.innerHTML = `
      <div class="tooltip-start">${s}% stocks · ${b}% bonds · ${i}% infl-adj</div>
      <div class="tooltip-value">${pct(res.swr[k])} SWR</div>
      ${endTooltipLines(k)}
      <div class="tooltip-year">Full history: ${historyLine(k)}</div>
      ${sGeom.frontier.has(k) ? '<div class="tooltip-year">On the frontier</div>' : ''}
      <div class="tooltip-hint">Click to select</div>`;
    scatterTip.classList.remove('hidden');
    const host = scatter.parentElement.getBoundingClientRect();
    let left = e.clientX - host.left + 14;
    if (left + 260 > host.width) left = e.clientX - host.left - 270;
    scatterTip.style.left = left + 'px';
    scatterTip.style.top = Math.max(0, e.clientY - host.top - 14) + 'px';
  });
  scatter.addEventListener('mouseleave', () => {
    hoverIdx = null;
    scatterTip.classList.add('hidden');
    paintScatterOverlay();
    paintOverlay();
  });
  scatter.addEventListener('click', (e) => {
    const k = scatterPick(e);
    if (k !== null) select(k);
  });

  window.SeqRiskOptimizer = {
    run,
    cancel,
    hasResults: () => !!res && !section.classList.contains('hidden'),
    setYours(alloc) {
      yours = alloc;
      if (!res) return;
      renderStats();
      paintOverlay();
      paintScatterOverlay();
    },
  };
})();
