// "Find the best allocation" mode of the sequence-risk tab: scores every
// stock / bond / inflation-adjusted bond split on a 1% grid (5,151 of them,
// since the three weights must sum to 100) in background workers, then maps
// the result on a ternary triangle and lists the best allocations.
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
      inc: config.income
        ? { rate: config.income.annual / config.initialPortfolio, startMonth: config.income.startMonth, adjusted: config.income.inflationAdjusted }
        : null,
      userRate: config.annualSpending / config.initialPortfolio,
    };

    const total = grid.length;
    const swr = new Float64Array(total);
    const worst = new Int32Array(total);
    const survived = new Int32Array(total);
    const started = performance.now();
    const label = `Testing ${total.toLocaleString()} allocations × ${numCycles.toLocaleString()} historical ${config.years}-year periods`;
    App.setRunning(true);
    App.showStatus(`${label}…`);

    const finish = () => {
      if (token !== runToken) return;
      workers = [];
      App.setRunning(false);
      const secs = ((performance.now() - started) / 1000).toFixed(1);
      App.showStatus(`✓ Tested ${total.toLocaleString()} allocations against ${numCycles.toLocaleString()} periods in ${secs} s.`, 'ready');
      show({ swr, worst, survived, data, config, keys: timeline.keys, months, numCycles });
    };

    const store = (from, part) => {
      swr.set(part.swr, from);
      worst.set(part.worst, from);
      survived.set(part.survived, from);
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

  // ---------------------------------------------------------------------
  // Results
  // ---------------------------------------------------------------------

  function show(r) {
    const ranked = Array.from(grid.keys()).sort((a, b) => r.swr[b] - r.swr[a] || r.survived[b] - r.survived[a]);
    res = { ...r, ranked, best: ranked[0] };
    selectedIdx = res.best;
    yours = [r.config.allocStock, r.config.allocBond, r.config.allocInflation];
    section.classList.remove('hidden');
    renderStats();
    renderTop();
    renderSelected();
    drawMap();
    section.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  const pct = (v, d = 2) => `${(v * 100).toFixed(d)}%`;
  const allocText = ([s, b, i]) => `${s}% stocks · ${b}% bonds · ${i}% inflation-adjusted bonds`;
  const allocShort = ([s, b, i]) => `${s} / ${b} / ${i}`;
  const successPct = (idx) => (res.survived[idx] / res.numCycles) * 100;
  const periodText = (c) => `${App.formatMonthKey(res.keys[c])} – ${App.formatMonthKey(res.keys[c + res.months - 1])}`;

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
      `<div class="headline">Best allocation: ${allocText(grid[best])}, with a safe withdrawal rate of ${pct(bestSwr)}, or ${App.formatDollars(bestSwr * config.initialPortfolio)} a year on ${App.formatDollars(config.initialPortfolio)}, raised with inflation. Its worst period was ${periodText(res.worst[best])}.</div>`,
      `<div>Your planned ${App.formatDollars(config.annualSpending)} a year is a ${pct(userRate)} withdrawal rate. At that rate the best allocation survived
        <span class="success-rate ${bestSuccess >= 99.95 ? 'good' : bestSuccess < 80 ? 'bad' : ''}">${bestSuccess.toFixed(1)}%</span> of ${res.numCycles.toLocaleString()} historical periods.</div>`,
    ];
    if (yi !== null) {
      const diff = res.swr[yi] - bestSwr;
      lines.push(`<div>Your allocation (${allocShort(yours)}) has a safe withdrawal rate of ${pct(res.swr[yi])}${diff < -0.00005 ? `, ${(Math.abs(diff) * 100).toFixed(2)} points below the best` : ', tied with the best'}, and survived ${successPct(yi).toFixed(1)}% of periods at your spending.</div>`);
    }
    lines.push(`<div>${App.describeSpendingSetup(config).replace(/was taken/g, 'is taken')}${config.income ? ' The safe withdrawal rate is total spending, income included, as a share of the starting portfolio.' : ''}</div>`);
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
        <td>${App.formatMonthKey(res.keys[res.worst[idx]])}</td></tr>`;
    }).join('');
    topEl.innerHTML = `<thead><tr><th>#</th><th title="Stocks">Stk</th><th title="Bonds">Bnd</th><th title="Inflation-adjusted bonds">Infl</th><th class="num" title="Safe withdrawal rate">SWR</th><th class="num" title="Share of periods that survived at your spending">At yours</th><th title="Start of the period that set the safe withdrawal rate">Worst start</th></tr></thead><tbody>${rows}</tbody>`;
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
      <div class="opt-sel-sub">Worst periods (lowest rate per start year):</div>
      <ol class="opt-worst">${worstYears.map((w) => `<li><span>${periodText(w.c)}</span><span class="num">${pct(w.rate)}</span></li>`).join('')}</ol>
      <button type="button" class="detail-button primary" id="opt-backtest">Backtest this allocation</button>`;
    selectedEl.querySelector('#opt-backtest').addEventListener('click', () => App.backtestAllocation(s, b, i));
  }

  // ---------------------------------------------------------------------
  // Ternary map
  // ---------------------------------------------------------------------

  metricInputs.forEach((el) => el.addEventListener('change', () => res && drawMap()));
  zoomToggle.addEventListener('change', () => res && drawMap());
  window.addEventListener('resize', () => {
    if (res && !section.classList.contains('hidden')) drawMap();
  });

  function metric() {
    return document.querySelector('input[name="opt-metric"]:checked').value;
  }

  function values() {
    if (metric() === 'swr') return Float64Array.from(res.swr, (v) => v * 100);
    return Float64Array.from(res.survived, (v) => (v / res.numCycles) * 100);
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

    const vals = values();
    let hi = -Infinity;
    let lo = Infinity;
    for (const v of vals) {
      if (v > hi) hi = v;
      if (v < lo) lo = v;
    }
    if (zoomToggle.checked) lo = d3.quantileSorted(Float64Array.from(vals).sort(), 0.75);
    if (hi - lo < 1e-9) lo = hi - 1;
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

    const levels = d3.ticks(lo, hi, 7).filter((L) => L > lo && L < hi);
    drawContours(ctx, vals, levels, toXY);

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

    drawColorbar(ctx, cssW, lo, hi, levels);

    baseSnapshot = ctx.getImageData(0, 0, canvas.width, canvas.height);
    geom = { dpr, toXY, toBary, vals, lo, hi };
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
    const fmt = metric() === 'swr' ? (L) => `${+L.toFixed(2)}%` : (L) => `${+L.toFixed(1)}%`;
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

  function drawColorbar(ctx, cssW, lo, hi, levels) {
    const x = cssW - 64;
    const top = 40;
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
    const digits = metric() === 'swr' ? 2 : 1;
    [lo, ...levels, hi].forEach((v, n, arr) => {
      const y = yFor(v);
      const isEnd = n === 0 || n === arr.length - 1;
      if (!isEnd && (Math.abs(y - yFor(lo)) < 12 || Math.abs(y - yFor(hi)) < 12)) return;
      ctx.fillRect(x + w, y - 0.5, 4, 1);
      ctx.fillText(`${v.toFixed(isEnd ? digits : Math.max(0, digits - 1))}%`, x + w + 7, y);
    });
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillStyle = '#e6e8f0';
    ctx.fillText(metric() === 'swr' ? 'SWR' : 'Success', x + w / 2 + 8, top - 10);
    if (zoomToggle.checked) {
      ctx.fillStyle = '#adafb8';
      ctx.textBaseline = 'top';
      ctx.fillText('and below', x + w / 2 + 8, top + h + 8);
    }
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
      <div class="tooltip-year">Worst: ${periodText(res.worst[idx])}</div>
      <div class="tooltip-hint">Click to select</div>`;
    tooltip.classList.remove('hidden');
    positionTooltip(e);
  });
  canvas.addEventListener('mouseleave', () => {
    hoverIdx = null;
    tooltip.classList.add('hidden');
    paintOverlay();
  });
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

  window.SeqRiskOptimizer = {
    run,
    cancel,
    hasResults: () => !!res && !section.classList.contains('hidden'),
    setYours(alloc) {
      yours = alloc;
      if (!res) return;
      renderStats();
      paintOverlay();
    },
  };
})();
