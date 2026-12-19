// Shared by the page (sequence-risk/script.js) and the optimizer worker
// (sequence-risk/optimizer-worker.js), so both compute the same numbers.
//
// Everything here works in units of the starting portfolio (P = 1), so a
// spending rate S is annual spending / P and cash flows are annual / P.
//
// Cash flows (d.flows) are everything on top of the base spending: extra
// income (Social Security, a pension) and planned spending changes (spend
// $20k more in years 1-10, $10k less from year 20). Each is
// { rate, startMonth, endMonth, adjusted, growth }: rate is annual, positive for
// money coming in and negative for extra spending, in effect for months
// startMonth <= m < endMonth, raised with inflation when adjusted. growth
// (or null) holds a factor per year of retirement on top of that, for costs
// that rise faster or slower than inflation (see yearGrowth). None of
// them depends on S, which keeps the pro-rata closed form below exact.
//
// Two spending rules:
//
// - 'prorata': spending is taken from every bucket in proportion to its
//   size (and an income surplus is added the same way), so it never moves
//   the weights. The portfolio's month-by-month growth factors then don't
//   depend on how much you spend. With G_j the portfolio's cumulative
//   growth to month j, I_j inflation since the start, s_j = (S/12) I_j the
//   base withdrawal and n_j the net cash flow that month, the balance after month m's
//   withdrawal is
//
//     T_m = G_m * (1 - sum_{j<=m} (s_j - n_j) / G_j)
//
//   so the cycle survives exactly when, for every m,
//
//     S < (12 + 12 * sum_{j<=m} n_j / G_j) / sum_{j<=m} I_j / G_j
//
//   One pass gives the exact break-even rate as the minimum of that bound.
//   With no cash flows it's smallest at the last month (12 / sum I_j / G_j).
//
// - 'infl-first', 'bond-first', 'bonds-even': spending comes out of the
//   bond buckets first (in that order, or half from each), then stocks.
//   Rebalancing is off for these. Withdrawals now change the weights, so
//   there's no closed form; the break-even rate is found by bisection on
//   a direct simulation.
//
// Month recipe (matches simulateCycle() in script.js): withdraw at month 0,
// then each month grow, inflate spending, withdraw spending minus the net
// cash flow,
// and (pro-rata only) rebalance after month m when (m + 1) % every is 0.
(function (root) {
  const RULES = ['prorata', 'infl-first', 'bond-first', 'bonds-even'];

  // Takes `need` out of buckets b = [stock, bond, inflBond] in place.
  // A negative need is an income surplus and is added pro-rata. Under the
  // bonds-first rules, stocks absorb whatever the bonds can't cover, so a
  // depleted portfolio goes negative in stocks (and the total stays right).
  function withdraw(b, need, rule) {
    if (rule === 'prorata' || need <= 0) {
      const total = b[0] + b[1] + b[2];
      if (total === 0) {
        b[0] -= need / 3;
        b[1] -= need / 3;
        b[2] -= need / 3;
      } else {
        b[0] -= (need * b[0]) / total;
        b[1] -= (need * b[1]) / total;
        b[2] -= (need * b[2]) / total;
      }
      return;
    }
    let rest;
    if (rule === 'infl-first') {
      rest = take(b, 1, take(b, 2, need));
    } else if (rule === 'bond-first') {
      rest = take(b, 2, take(b, 1, need));
    } else {
      // bonds-even: half from each bond bucket; if one runs short, the
      // other covers the difference.
      rest = take(b, 1, need / 2) + take(b, 2, need / 2);
      rest = take(b, 2, take(b, 1, rest));
    }
    b[0] -= rest;
  }

  // Takes up to `amount` from bucket k (never below 0); returns the rest.
  function take(b, k, amount) {
    const x = Math.min(amount, Math.max(b[k], 0));
    b[k] -= x;
    return amount - x;
  }

  // Net cash flow in month m (0 = first month of retirement), per month,
  // given the inflation index since the start: income in, minus any
  // spending changes in effect. `flows` is a list (see the top) or empty.
  function flowAt(flows, m, infl) {
    let sum = 0;
    for (let k = 0; k < flows.length; k++) {
      const f = flows[k];
      if (m >= f.startMonth && m < f.endMonth) sum += f.rate * (f.adjusted ? infl : 1) * (f.growth ? f.growth[(m / 12) | 0] : 1);
    }
    return sum / 12;
  }

  // How much a cost rising `extra` a year (a fraction, e.g. 0.02) faster
  // than inflation has gained on prices in general by year k of retirement
  // (0 = first). It steps up once a year and counts from the start of
  // retirement, not from the year the cost begins: the amount is entered at
  // today's prices.
  const yearGrowth = (extra, k) => (extra ? Math.pow(1 + extra, k) : 1);

  // The cash flows of a page config, in units of `unit` (1 for dollars,
  // the starting portfolio for rates). Income is positive, spending
  // changes negative.
  function cashFlows(config, unit) {
    const out = [];
    const MAX_YEARS = 300; // longer than any data set's cycles
    const growth = (c) => (c.extraGrowth ? Float64Array.from({ length: MAX_YEARS }, (_, k) => yearGrowth(c.extraGrowth, k)) : null);
    for (const c of config.incomes || []) {
      out.push({ rate: c.annual / unit, startMonth: c.startMonth, endMonth: c.endMonth, adjusted: c.inflationAdjusted, growth: growth(c) });
    }
    for (const c of config.spendingChanges || []) {
      out.push({ rate: -c.annual / unit, startMonth: c.startMonth, endMonth: c.endMonth, adjusted: c.inflationAdjusted, growth: growth(c) });
    }
    return out;
  }

  // ---------------------------------------------------------------------
  // Guyton-Klinger guardrails (Guyton & Klinger 2006). Base spending is set
  // once a year, at the start of each retirement year, and taken in 12
  // equal monthly amounts. Each new year:
  //   1. Inflation rule: raise last year's amount by last year's inflation,
  //      unless the portfolio lost money last year (then keep it, with no
  //      catch-up later).
  //   2. Current withdrawal rate = that amount / the balance now.
  //   3. Capital preservation: above the starting rate x (1 + upper), cut
  //      by `cut`, except in the last `noCutYears` years.
  //   4. Prosperity: below the starting rate x (1 - lower), raise by `raise`.
  // Income and spending changes stack on top and are not part of the rate.
  // A period fails if the money runs out or, with a floor, if base
  // spending in start-of-retirement dollars ever falls below that share of
  // the starting spending (so the floor scales with the rate tried).
  //
  // `g` is { upper, lower, cut, raise, freeze, noCutMonths, floor } with
  // floor a fraction of the starting spending (0 = none), or null for
  // fixed spending. `unit` is unused, kept for symmetry with cashFlows.
  function guardrails(config, unit) {
    const s = config.strategy;
    if (!s || s.kind !== 'gk') return null;
    return {
      upper: s.upper,
      lower: s.lower,
      cut: s.cut,
      raise: s.raise,
      freeze: s.freeze,
      noCutMonths: s.noCutYears * 12,
      floor: s.floor > 0 ? s.floor : 0,
    };
  }

  // The next year's base spending (annual, nominal). A: this year's;
  // balance: the portfolio now, before the year's first withdrawal;
  // growth / inflYear: the portfolio's (time-weighted) and prices' growth
  // factors over the year just ended; wr0: the starting withdrawal rate.
  function guardrailStep(g, A, balance, growth, inflYear, monthsLeft, wr0) {
    let next = g.freeze && growth < 1 ? A : A * inflYear;
    const wr = next / balance;
    if (wr > wr0 * (1 + g.upper)) {
      if (monthsLeft > g.noCutMonths) next *= 1 - g.cut;
    } else if (wr < wr0 * (1 - g.lower)) {
      next *= 1 + g.raise;
    }
    return next;
  }

  // Guardrails, one cycle at starting rate S (units of P): ending balance
  // in start-of-retirement dollars, or -1 if it ran out or broke the floor.
  function guardrailEnd(d, start, S, ws, wb, wi) {
    const { fs, fb, fi, fI, months, rule, flows, gk } = d;
    const every = rule === 'prorata' ? d.rebalanceEvery : 0;
    const b = scratch;
    b[0] = ws;
    b[1] = wb;
    b[2] = wi;
    let infl = 1;
    let A = S;
    let growth = 1;
    let inflYear = 1;
    let total = 1;
    for (let m = 0; m < months; m++) {
      if (m > 0) {
        const t = start + m - 1;
        const before = b[0] + b[1] + b[2];
        b[0] *= fs[t];
        b[1] *= fb[t];
        b[2] *= fi[t];
        infl *= fI[t];
        inflYear *= fI[t];
        growth *= (b[0] + b[1] + b[2]) / before;
        if (m % 12 === 0) {
          A = guardrailStep(gk, A, b[0] + b[1] + b[2], growth, inflYear, months - m, S);
          if (gk.floor && A / infl < gk.floor * S * (1 - 1e-12)) return -1;
          growth = 1;
          inflYear = 1;
        }
      }
      withdraw(b, A / 12 - (flows.length ? flowAt(flows, m, infl) : 0), rule);
      total = b[0] + b[1] + b[2];
      if (total <= 0) return -1;
      if (every && (m + 1) % every === 0) {
        b[0] = total * ws;
        b[1] = total * wb;
        b[2] = total * wi;
      }
    }
    return total / infl;
  }

  // d holds the shared timeline: f* are per-month growth factors (1 +
  // return), plus months, rule, rebalanceEvery, flows and gk (guardrails or
  // null). Returns true if the cycle starting at `start` never hits $0 (or,
  // under guardrails, a spending floor) at spending rate S.
  const scratch = new Float64Array(3);
  function survives(d, start, S, ws, wb, wi) {
    if (d.gk) return guardrailEnd(d, start, S, ws, wb, wi) >= 0;
    const { fs, fb, fi, fI, months, rule, flows } = d;
    const every = rule === 'prorata' ? d.rebalanceEvery : 0;
    const b = scratch;
    b[0] = ws;
    b[1] = wb;
    b[2] = wi;
    let infl = 1;
    for (let m = 0; m < months; m++) {
      if (m > 0) {
        const t = start + m - 1;
        b[0] *= fs[t];
        b[1] *= fb[t];
        b[2] *= fi[t];
        infl *= fI[t];
      }
      withdraw(b, (S / 12) * infl - flowAt(flows, m, infl), rule);
      const total = b[0] + b[1] + b[2];
      if (total <= 0) return false;
      if (every && (m + 1) % every === 0) {
        b[0] = total * ws;
        b[1] = total * wb;
        b[2] = total * wi;
      }
    }
    return true;
  }

  // Closed-form break-even rate for the pro-rata rule (see the top); 0 if
  // the cash flows alone empty the portfolio. If `out` is given it receives
  // [G_end, A_end, N_end, I_end], from which the ending balance at any rate
  // S follows directly (proRataEnd).
  function proRataBreakEven(d, start, ws, wb, wi, out) {
    const { fs, fb, fi, fI, months, rebalanceEvery, flows } = d;
    const hasFlows = flows.length > 0;
    let A = 1; // sum I_j / G_j, month 0 included
    let N = hasFlows ? 12 * flowAt(flows, 0, 1) : 0; // sum 12 n_j / G_j
    let min = (12 + N) / A;
    let gBlock = 1; // cumulative growth at the last rebalance
    let bs = ws;
    let bb = wb;
    let bi = wi;
    let infl = 1;
    let g = 1;
    for (let m = 1; m < months; m++) {
      const t = start + m - 1;
      bs *= fs[t];
      bb *= fb[t];
      bi *= fi[t];
      infl *= fI[t];
      g = gBlock * (bs + bb + bi);
      A += infl / g;
      if (hasFlows) N += (12 * flowAt(flows, m, infl)) / g;
      const v = (12 + N) / A;
      if (v < min) min = v;
      if (rebalanceEvery && (m + 1) % rebalanceEvery === 0) {
        gBlock = g;
        bs = ws;
        bb = wb;
        bi = wi;
      }
    }
    if (out) {
      out[0] = g;
      out[1] = A;
      out[2] = N;
      out[3] = infl;
    }
    return Math.max(0, min);
  }

  // Ending balance in start-of-retirement dollars (units of P) at rate S,
  // from proRataBreakEven's out; 0 if the cycle ran out (S >= its rate r).
  function proRataEnd(o, S, r) {
    if (S >= r) return 0;
    return Math.max(0, (o[0] * (1 - (S / 12) * o[1] + o[2] / 12)) / o[3]);
  }

  // Bonds-first rules: ending balance in start-of-retirement dollars (units
  // of P) at rate S, or -1 if the cycle ran out on the way.
  function orderEnd(d, start, S, ws, wb, wi) {
    if (d.gk) return guardrailEnd(d, start, S, ws, wb, wi);
    const { fs, fb, fi, fI, months, rule, flows } = d;
    const b = scratch;
    b[0] = ws;
    b[1] = wb;
    b[2] = wi;
    let infl = 1;
    let total = 1;
    for (let m = 0; m < months; m++) {
      if (m > 0) {
        const t = start + m - 1;
        b[0] *= fs[t];
        b[1] *= fb[t];
        b[2] *= fi[t];
        infl *= fI[t];
      }
      withdraw(b, (S / 12) * infl - flowAt(flows, m, infl), rule);
      total = b[0] + b[1] + b[2];
      if (total <= 0) return -1;
    }
    return total / infl;
  }

  // Writes mean, median, 10th percentile, min and max of vals[0..n) into
  // out at offset o (vals is sorted in place).
  const END_STATS = ['mean', 'median', 'p10', 'min', 'max'];
  function summarize(vals, out, o) {
    vals.sort();
    const n = vals.length;
    let sum = 0;
    for (let k = 0; k < n; k++) sum += vals[k];
    const q = (p) => {
      const h = (n - 1) * p;
      const lo = Math.floor(h);
      return vals[lo] + (vals[Math.min(n - 1, lo + 1)] - vals[lo]) * (h - lo);
    };
    out[o] = sum / n;
    out[o + 1] = q(0.5);
    out[o + 2] = q(0.1);
    out[o + 3] = vals[0];
    out[o + 4] = vals[n - 1];
  }

  // Bisection tolerance on the rate: 0.0001 points for the 1% map, and
  // d.tol (1e-9, i.e. 0.0000001 points) for the fine search around the best.
  const TOL = 1e-6;

  // Break-even initial withdrawal rate (annual spending / starting
  // portfolio) for the cycle starting at `start`.
  function cycleBreakEvenRate(d, start, ws, wb, wi) {
    if (d.rule === 'prorata' && !d.gk) return proRataBreakEven(d, start, ws, wb, wi);
    return bisectCycle(d, start, ws, wb, wi, 0.04, d.tol || TOL);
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

  // Break-even rate for one cycle by bisection, bracketing outward from
  // `guess` (that cycle's rate at the neighbouring allocation).
  function bisectCycle(d, c, ws, wb, wi, guess, tol) {
    let step = 0.002;
    let lo;
    let hi;
    const g = guess > 0 ? guess : 0.04;
    if (survives(d, c, g, ws, wb, wi)) {
      lo = g;
      hi = g + step;
      while (survives(d, c, hi, ws, wb, wi)) {
        lo = hi;
        step *= 2;
        hi = lo + step;
        if (hi > 1e4) return hi; // income covers any spending
      }
    } else {
      hi = g;
      lo = Math.max(0, g - step);
      while (lo > 0 && !survives(d, c, lo, ws, wb, wi)) {
        hi = lo;
        step *= 2;
        lo = Math.max(0, hi - step);
      }
    }
    while (hi - lo > tol) {
      const mid = (lo + hi) / 2;
      if (survives(d, c, mid, ws, wb, wi)) lo = mid;
      else hi = mid;
    }
    return lo;
  }

  // Bonds-first rules: the largest rate every cycle survives. Only the few
  // cycles that came close to failing at the neighbouring allocation get an
  // exact break-even (st.rates: cycle -> last rate); one pass over every
  // cycle at the lowest of those confirms nothing else fails first, and any
  // cycle that does joins the candidates. `st` carries over between
  // allocations. Returns { rate, worst }, within TOL of the exact answer,
  // and fills endsOut[c] with each cycle's ending balance at that rate
  // (the confirming pass simulates every cycle there anyway).
  function orderSwr(d, numCycles, ws, wb, wi, st, endsOut) {
    if (!st.rates) {
      st.rates = new Map();
      for (let c = 0; c < numCycles; c++) st.rates.set(c, bisectCycle(d, c, ws, wb, wi, 0.04, 1e-4));
    }
    const rates = new Map();
    const tol = d.tol || TOL;
    for (const [c, guess] of st.rates) rates.set(c, bisectCycle(d, c, ws, wb, wi, guess, tol));
    for (;;) {
      let min = Infinity;
      let worst = 0;
      for (const [c, r] of rates) {
        if (r < min) {
          min = r;
          worst = c;
        }
      }
      let failed = -1;
      for (let c = 0; c < numCycles; c++) {
        if (rates.has(c)) continue;
        const e = orderEnd(d, c, min, ws, wb, wi);
        if (e < 0) {
          failed = c;
          break;
        }
        endsOut[c] = e;
      }
      if (failed < 0) {
        for (const c of rates.keys()) endsOut[c] = Math.max(0, orderEnd(d, c, min, ws, wb, wi));
        // Keep the cycles near the minimum as next allocation's candidates.
        const sorted = [...rates].sort((x, y) => x[1] - y[1]);
        const keep = sorted.filter(([, r], n) => n < 12 || (n < 48 && r <= min * 1.08));
        st.rates = new Map(keep);
        return { rate: min, worst };
      }
      rates.set(failed, bisectCycle(d, failed, ws, wb, wi, min, tol));
    }
  }

  // Scores allocations [from, to) of `grid`: the safe withdrawal rate (the
  // lowest break-even rate over every historical cycle), which cycle set
  // it, how many cycles survive at `userRate`, and the ending balances
  // (start-of-retirement dollars, units of P; a cycle that ran out ends at
  // 0) summarized as END_STATS twice: at the allocation's own safe rate
  // (ends[k*10 .. +4]) and at userRate (ends[k*10+5 .. +9]).
  function scoreAllocations(d, grid, from, to, onProgress) {
    const { numCycles, userRate } = d;
    const count = to - from;
    const swr = new Float64Array(count);
    const worst = new Int32Array(count);
    const survived = new Int32Array(count);
    const ends = new Float64Array(count * 10);
    const st = {}; // orderSwr's candidate cycles, carried between allocations
    const rates = new Float64Array(numCycles);
    const parts = new Float64Array(numCycles * 4);
    const atSwr = new Float64Array(numCycles);
    const atUser = new Float64Array(numCycles);
    const o = new Float64Array(4);
    for (let k = 0; k < count; k++) {
      const [s, b, i] = grid[from + k];
      const ws = s / 100;
      const wb = b / 100;
      const wi = i / 100;
      let ok = 0;
      if (d.rule === 'prorata' && !d.gk) {
        let min = Infinity;
        let minIdx = 0;
        for (let c = 0; c < numCycles; c++) {
          const r = proRataBreakEven(d, c, ws, wb, wi, o);
          rates[c] = r;
          parts.set(o, c * 4);
          if (r < min) {
            min = r;
            minIdx = c;
          }
          if (r > userRate) ok++;
        }
        swr[k] = min;
        worst[k] = minIdx;
        for (let c = 0; c < numCycles; c++) {
          const oc = parts.subarray(c * 4, c * 4 + 4);
          atSwr[c] = proRataEnd(oc, min, rates[c]);
          atUser[c] = proRataEnd(oc, userRate, rates[c]);
        }
      } else {
        const r = orderSwr(d, numCycles, ws, wb, wi, st, atSwr);
        swr[k] = r.rate;
        worst[k] = r.worst;
        for (let c = 0; c < numCycles; c++) {
          const e = orderEnd(d, c, userRate, ws, wb, wi);
          if (e > 0) ok++;
          atUser[c] = Math.max(0, e);
        }
      }
      survived[k] = ok;
      summarize(atSwr, ends, k * 10);
      summarize(atUser, ends, k * 10 + 5);
      if (onProgress && (k & 15) === 15) onProgress(k + 1);
    }
    return { swr, worst, survived, ends };
  }

  // The mix's own investment record over the whole timeline, with no
  // withdrawals: rebalanced every `every` months (0 = never). Returns real
  // (inflation-adjusted) CAGR and max drawdown as fractions, and Sharpe and
  // Sortino ratios, annualized from monthly returns in excess of a hurdle:
  // inflation plus `hurdles[h]` a year (e.g. [0, 0.01]), one pair per hurdle.
  function seriesStats(d, ws, wb, wi, every, hurdles) {
    const { fs, fb, fi, fI } = d;
    const n = fs.length;
    let bs = ws;
    let bb = wb;
    let bi = wi;
    let real = 1;
    let peak = 1;
    let mdd = 0;
    const H = hurdles.length;
    const sum = new Float64Array(H);
    const sumSq = new Float64Array(H);
    const down = new Float64Array(H);
    for (let t = 0; t < n; t++) {
      const before = bs + bb + bi;
      bs *= fs[t];
      bb *= fb[t];
      bi *= fi[t];
      const after = bs + bb + bi;
      const r = after / before - 1;
      real *= (1 + r) / fI[t];
      if (real > peak) peak = real;
      const dd = real / peak - 1;
      if (dd < mdd) mdd = dd;
      for (let h = 0; h < H; h++) {
        const x = r - (fI[t] - 1) - hurdles[h] / 12;
        sum[h] += x;
        sumSq[h] += x * x;
        if (x < 0) down[h] += x * x;
      }
      if (every && (t + 1) % every === 0) {
        bs = after * ws;
        bb = after * wb;
        bi = after * wi;
      }
    }
    const cagr = Math.pow(real, 12 / n) - 1;
    const sharpe = [];
    const sortino = [];
    for (let h = 0; h < H; h++) {
      const mean = sum[h] / n;
      const sd = Math.sqrt(Math.max(0, sumSq[h] / n - mean * mean));
      const dsd = Math.sqrt(down[h] / n);
      // A riskless mix (no variation, or no month below the hurdle) has no
      // finite ratio; report 0 if it just matches the hurdle.
      sharpe.push(sd > 1e-12 ? (mean / sd) * Math.sqrt(12) : mean > 1e-12 ? Infinity : mean < -1e-12 ? -Infinity : 0);
      sortino.push(dsd > 1e-12 ? (mean / dsd) * Math.sqrt(12) : mean > 1e-12 ? Infinity : mean < -1e-12 ? -Infinity : 0);
    }
    return { cagr, mdd, mar: mdd < 0 ? cagr / -mdd : Infinity, sharpe, sortino };
  }

  root.OptimizerCore = { RULES, seriesStats, END_STATS, proRataEnd, orderEnd, withdraw, flowAt, yearGrowth, cashFlows, guardrails, guardrailStep, survives, cycleBreakEvenRate, allocationGrid, scoreAllocations };
})(globalThis);
