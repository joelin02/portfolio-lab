// The one place data is loaded: a stock, a bond and an inflation series
// (monthly CSVs of date, value). Both tabs read it from window.LabData and
// redraw on the "labdata" event, so the files are loaded once for both.
// The panel itself is moved into whichever tab is showing (see tabs.js).
(function () {
  const MS_PER_YEAR = 365.25 * 24 * 60 * 60 * 1000;
  const KEYS = ['stock', 'bond', 'inflation'];
  // Each is { fileName, data } once loaded, data a sorted [{date, price}].
  const series = { stock: null, bond: null, inflation: null };
  const el = (id) => document.getElementById(id);
  const commonRangeEl = el('common-range');
  let timelineCache;

  KEYS.forEach((key) => {
    el(`csv-${key}`).addEventListener('change', (event) => {
      const file = event.target.files[0];
      if (file) load(key, file);
    });
  });

  function load(key, file) {
    const reader = new FileReader();
    reader.onload = (event) => {
      const parsed = parseCSV(event.target.result);
      if (!parsed.length) {
        alert('No valid date/value rows found in that CSV.');
        return;
      }
      series[key] = { fileName: file.name, data: parsed };
      el(`label-${key}`).classList.add('loaded');
      el(`status-${key}`).classList.remove('hidden');
      el(`status-${key}-name`).textContent = file.name;
      el(`status-${key}-range`).textContent = formatSeriesRange(parsed);
      timelineCache = undefined;
      showCommonRange();
      window.dispatchEvent(new Event('labdata'));
    };
    reader.readAsText(file);
  }

  // Dates where all three overlap: the latest start through the earliest end.
  function commonRange() {
    if (!series.stock || !series.bond || !series.inflation) return null;
    const all = KEYS.map((k) => series[k].data);
    const start = new Date(Math.max(...all.map((d) => d[0].date.getTime())));
    const end = new Date(Math.min(...all.map((d) => d[d.length - 1].date.getTime())));
    return { start, end, invalid: start >= end };
  }

  function showCommonRange() {
    const range = commonRange();
    commonRangeEl.classList.toggle('hidden', !range);
    if (!range) return;
    commonRangeEl.classList.toggle('invalid', range.invalid);
    if (range.invalid) {
      commonRangeEl.textContent = 'The three series don’t share any overlapping dates, so the return distributions and the backtest can’t run on this data.';
      return;
    }
    const years = (range.end - range.start) / MS_PER_YEAR;
    commonRangeEl.textContent =
      `Common range of all three: ${formatFullDate(range.start)} – ${formatFullDate(range.end)} (${years.toFixed(1)} years of overlapping data)`;
  }

  window.LabData = {
    get stock() { return series.stock; },
    get bond() { return series.bond; },
    get inflation() { return series.inflation; },
    commonRange,
    // The shared monthly timeline (see buildMonthlyTimeline), built once per
    // load: null until all three are in, or { gap: true, ... } on a gap.
    monthlyTimelineRaw() {
      if (timelineCache === undefined) {
        const range = commonRange();
        timelineCache = range && !range.invalid ? buildMonthlyTimeline() : null;
      }
      return timelineCache;
    },
    // Only a usable timeline (no gap), else null.
    monthlyTimeline() {
      const t = this.monthlyTimelineRaw();
      return t && !t.gap && t.keys.length > 13 ? t : null;
    },
    parseFlexibleDate,
  };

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
    const stockMap = toMonthlyMap(series.stock.data);
    const bondMap = toMonthlyMap(series.bond.data);
    const inflMap = toMonthlyMap(series.inflation.data);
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
})();
