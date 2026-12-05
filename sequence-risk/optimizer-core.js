// Shared by the page (sequence-risk/script.js) and the optimizer worker
// (sequence-risk/optimizer-worker.js), so both compute the same numbers.
//
// The key fact: under this app's withdrawal rule (spending is taken
// pro-rata from every bucket, so it never changes the weights) the
// portfolio's month-by-month growth factors don't depend on how much you
// spend. Write G_j for the portfolio's cumulative growth up to month j and
// s_j for that month's inflation-adjusted withdrawal. Then the balance is
//
//   T_m = G_m * (P - sum_{j<=m} s_j / G_j)
//
// and the sum only grows, so the cycle survives exactly when the full sum
// stays below P. With s_j = (S / 12) * I_j (I_j = inflation since the
// start), the largest annual spending S the cycle survives is
//
//   S_max / P = 12 / sum_j (I_j / G_j)
//
// One pass per cycle gives the exact break-even withdrawal rate, with no
// trial-and-error search. It matches simulateCycle() in script.js step for
// step: withdraw at month 0, then each month grow, inflate spending,
// withdraw, and rebalance after month m when (m + 1) % rebalanceEvery is 0.
(function (root) {
  // f*: per-month growth factors (1 + return) on the shared timeline.
  // Returns the break-even initial withdrawal rate (annual spending /
  // starting portfolio, as a fraction) for the cycle starting at `start`.
  function cycleBreakEvenRate(fs, fb, fi, fI, start, months, ws, wb, wi, rebalanceEvery) {
    let sum = 1; // month 0: s_0 / G_0 = 1 (in units of S/12)
    let gBlock = 1; // cumulative growth at the last rebalance
    let bs = ws;
    let bb = wb;
    let bi = wi;
    let infl = 1;
    for (let m = 1; m < months; m++) {
      const t = start + m - 1;
      bs *= fs[t];
      bb *= fb[t];
      bi *= fi[t];
      infl *= fI[t];
      const g = gBlock * (bs + bb + bi);
      sum += infl / g;
      if (rebalanceEvery && (m + 1) % rebalanceEvery === 0) {
        gBlock = g;
        bs = ws;
        bb = wb;
        bi = wi;
      }
    }
    return 12 / sum;
  }

  // Every allocation on a `step`-percent grid whose three weights sum to
  // 100, ordered stocks-major: (s, b, i) with s and b counting up.
  function allocationGrid(step) {
    const out = [];
    const n = Math.round(100 / step);
    for (let s = 0; s <= n; s++) {
      for (let b = 0; b <= n - s; b++) {
        out.push([s * step, b * step, (n - s - b) * step]);
      }
    }
    return out;
  }

  // Scores allocations [from, to) of `grid`: the safe withdrawal rate (the
  // lowest break-even rate over every historical cycle), which cycle set
  // it, and how many cycles survive at `userRate`.
  function scoreAllocations(data, grid, from, to, onProgress) {
    const { fs, fb, fi, fI, numCycles, months, rebalanceEvery, userRate } = data;
    const count = to - from;
    const swr = new Float64Array(count);
    const worst = new Int32Array(count);
    const survived = new Int32Array(count);
    for (let k = 0; k < count; k++) {
      const [s, b, i] = grid[from + k];
      const ws = s / 100;
      const wb = b / 100;
      const wi = i / 100;
      let min = Infinity;
      let minIdx = 0;
      let ok = 0;
      for (let c = 0; c < numCycles; c++) {
        const r = cycleBreakEvenRate(fs, fb, fi, fI, c, months, ws, wb, wi, rebalanceEvery);
        if (r < min) {
          min = r;
          minIdx = c;
        }
        if (r > userRate) ok++;
      }
      swr[k] = min;
      worst[k] = minIdx;
      survived[k] = ok;
      if (onProgress && (k & 15) === 15) onProgress(k + 1);
    }
    return { swr, worst, survived };
  }

  root.OptimizerCore = { cycleBreakEvenRate, allocationGrid, scoreAllocations };
})(globalThis);
