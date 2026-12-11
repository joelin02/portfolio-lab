// The one place data is loaded: a stock, a bond and an inflation series
// (monthly CSVs of date, value). Both tabs read it from window.LabData and
// redraw on the "labdata" event, so the files are loaded once for both.
// The panel itself is moved into whichever tab is showing (see tabs.js).
// The one place data is loaded: a stock, a bond and an inflation series
// (monthly CSVs of date, value). Until all three are in, the app shows only
// the load screen (tabs.js); after that the same panel opens from the Data
// chip in the top bar. Both tools read window.LabData and redraw on the
// "labdata" event. With "Remember on this device" on, the files' text is
// kept in this browser's IndexedDB, so a reload opens straight on the tools.
(function () {
  const MS_PER_YEAR = 365.25 * 24 * 60 * 60 * 1000;
  const KEYS = ['stock', 'bond', 'inflation'];
  // Each is { fileName, text, data } once loaded, data a sorted [{date, price}].
  const series = { stock: null, bond: null, inflation: null };
  const el = (id) => document.getElementById(id);
  const panel = el('data-panel');
  const overlapEl = el('data-overlap');
  const rememberBox = el('data-remember');
  const clearButton = el('data-clear');
  const chip = el('data-chip');
  const popover = el('data-popover');
  const screenStatus = el('data-screen-status');
  const openButtons = document.querySelectorAll('.open-button[data-open]');
  let timelineCache;
  let entered = false; // past the load screen (Open clicked, or restored)
  const listeners = [];

  // ---- Loading files ---------------------------------------------------

  function readText(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsText(file);
    });
  }

  // Puts one file's text in a slot; false if it has no date/value rows.
  function setSeries(key, fileName, text) {
    const parsed = parseCSV(text);
    if (!parsed.length) return false;
    series[key] = { fileName, text, data: parsed };
    return true;
  }

  async function loadFiles(assignments) {
    const problems = [];
    for (const [key, file] of assignments) {
      const text = await readText(file);
      if (setSeries(key, file.name, text)) store.put(key, file.name, text);
      else problems.push(`${file.name} has no rows of a date and a value.`);
    }
    changed(problems);
  }

  // Matches dropped files to slots by name; the rest fill empty slots in
  // order (stocks, bonds, inflation).
  const PATTERNS = { stock: /stock|equit|s&p|spx|sp500/i, bond: /bond|treas|fixed/i, inflation: /infl|cpi|price.?index/i };
  function assign(files) {
    const out = new Map();
    const rest = [];
    for (const f of files) {
      const key = KEYS.find((k) => PATTERNS[k].test(f.name) && !out.has(k));
      if (key) out.set(key, f); else rest.push(f);
    }
    for (const f of rest) {
      const key = KEYS.find((k) => !out.has(k) && !series[k]) || KEYS.find((k) => !out.has(k));
      if (key) out.set(key, f);
    }
    return [...out];
  }

  const csvOnly = (list) => [...list].filter((f) => /\.csv$/i.test(f.name) || f.type === 'text/csv');

  el('csv-multi').addEventListener('change', (e) => { loadFiles(assign(csvOnly(e.target.files))); e.target.value = ''; });
  KEYS.forEach((key) => {
    el(`csv-${key}`).addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (file) loadFiles([[key, file]]);
      e.target.value = '';
    });
  });

  // Dropping: on a row puts the file there; anywhere else on the drop zone
  // or the open panel matches by name.
  function dropTarget(zone, keyFor) {
    zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('dragging'); });
    zone.addEventListener('dragleave', (e) => { if (!zone.contains(e.relatedTarget)) zone.classList.remove('dragging'); });
    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      zone.classList.remove('dragging');
      const files = csvOnly(e.dataTransfer.files);
      if (!files.length) return;
      const key = keyFor();
      loadFiles(key ? [[key, files[0]]] : assign(files));
    });
  }
  KEYS.forEach((key) => dropTarget(el(`row-${key}`), () => key));
  dropTarget(el('drop-zone'), () => null);
  dropTarget(popover, () => null);
  // A file dropped outside a target shouldn't open in the tab instead.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  // ---- State and display -----------------------------------------------

  function changed(problems = []) {
    timelineCache = undefined;
    render(problems);
    if (!isReady()) entered = false;
    window.dispatchEvent(new Event('labdata'));
    listeners.forEach((fn) => fn());
  }

  // Why the data can't be used yet, or null when all three are in and usable.
  function blocker() {
    const missing = KEYS.filter((k) => !series[k]);
    if (missing.length) {
      const list = missing.length === 1 ? missing[0] : `${missing.slice(0, -1).join(', ')} and ${missing[missing.length - 1]}`;
      return `Load the ${list} file${missing.length > 1 ? 's' : ''} to continue.`;
    }
    const range = commonRange();
    if (range.invalid) return 'The three files don’t share any dates. Check that they cover the same years.';
    const t = monthlyTimelineRaw();
    if (t.gap) return `The files don’t line up month by month: there’s a gap between ${t.keys[t.atIndex - 1]} and ${t.keys[t.atIndex]} in the months all three share.`;
    if (t.keys.length < 14) return 'The three files share less than a year and a month of data.';
    return null;
  }
  const isReady = () => !blocker();

  function render(problems = []) {
    KEYS.forEach((key) => {
      const s = series[key];
      el(`row-${key}`).classList.toggle('loaded', !!s);
      el(`file-${key}`).textContent = s ? s.fileName : '';
      el(`meta-${key}`).textContent = s ? formatSeriesRange(s.data) : 'Not loaded yet';
      el(`button-text-${key}`).textContent = s ? 'Replace' : 'Choose file';
    });
    const reason = blocker();
    const range = commonRange();
    if (problems.length) {
      overlapEl.textContent = problems.join(' ');
      overlapEl.className = 'data-overlap invalid';
    } else if (range && !reason) {
      const years = (range.end - range.start) / MS_PER_YEAR;
      overlapEl.textContent = `All three overlap ${formatMonth(range.start)} – ${formatMonth(range.end)}: ${years.toFixed(1)} years.`;
      overlapEl.className = 'data-overlap';
    } else if (range) {
      overlapEl.textContent = reason;
      overlapEl.className = 'data-overlap invalid';
    } else {
      overlapEl.className = 'data-overlap hidden';
    }
    screenStatus.textContent = reason || 'Ready.';
    screenStatus.classList.toggle('ready', !reason);
    openButtons.forEach((b) => { b.disabled = !!reason; });
    clearButton.classList.toggle('hidden', !KEYS.some((k) => series[k]));
    if (range && !reason) {
      const years = Math.round((range.end - range.start) / MS_PER_YEAR);
      el('data-chip-text').textContent = `Data: ${formatMonth(range.start)} – ${formatMonth(range.end)} · ${years} yrs`;
    }
    chip.classList.toggle('hidden', !!reason);
  }

  // ---- Clear, remember -------------------------------------------------

  let clearArmed = null;
  clearButton.addEventListener('click', () => {
    if (!clearArmed) {
      clearButton.textContent = 'Click again to clear all three';
      clearArmed = setTimeout(() => { clearArmed = null; clearButton.textContent = 'Clear all data'; }, 4000);
      return;
    }
    clearTimeout(clearArmed);
    clearArmed = null;
    clearButton.textContent = 'Clear all data';
    KEYS.forEach((k) => { series[k] = null; });
    store.clear();
    closePopover();
    changed();
  });

  rememberBox.checked = localStorage.getItem('lab-remember') !== '0';
  rememberBox.addEventListener('change', () => {
    localStorage.setItem('lab-remember', rememberBox.checked ? '1' : '0');
    if (rememberBox.checked) KEYS.forEach((k) => { if (series[k]) store.put(k, series[k].fileName, series[k].text); });
    else store.clear();
  });

  // The files' text in IndexedDB, one record per slot. Failures (private
  // windows, storage off) only mean the files aren't remembered.
  const store = (() => {
    let dbp = null;
    const db = () => {
      if (!dbp) {
        dbp = new Promise((resolve, reject) => {
          const req = indexedDB.open('portfolio-lab', 1);
          req.onupgradeneeded = () => req.result.createObjectStore('files');
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
      }
      return dbp;
    };
    const tx = async (mode, fn) => {
      try {
        const d = await db();
        return await new Promise((resolve, reject) => {
          const t = d.transaction('files', mode);
          const r = fn(t.objectStore('files'));
          t.oncomplete = () => resolve(r && r.result);
          t.onerror = () => reject(t.error);
        });
      } catch (e) {
        return undefined;
      }
    };
    return {
      put: (key, fileName, text) => (rememberBox.checked ? tx('readwrite', (s) => s.put({ fileName, text }, key)) : null),
      clear: () => tx('readwrite', (s) => s.clear()),
      get: (key) => tx('readonly', (s) => s.get(key)),
    };
  })();

  async function restore() {
    if (!rememberBox.checked || !window.indexedDB) return;
    let any = false;
    for (const key of KEYS) {
      const rec = await store.get(key);
      if (rec && setSeries(key, rec.fileName, rec.text)) any = true;
    }
    if (!any) return;
    timelineCache = undefined;
    entered = isReady();
    changed();
  }

  // ---- Popover ---------------------------------------------------------

  // One panel, shown on the load screen or in the popover.
  function placePanel() {
    const slot = el(entered ? 'popover-slot' : 'screen-slot');
    if (panel.parentElement !== slot) slot.appendChild(panel);
  }
  function openPopover() {
    placePanel();
    popover.classList.remove('hidden');
    chip.setAttribute('aria-expanded', 'true');
  }
  function closePopover() {
    popover.classList.add('hidden');
    chip.setAttribute('aria-expanded', 'false');
  }
  chip.addEventListener('click', () => (popover.classList.contains('hidden') ? openPopover() : closePopover()));
  el('data-done').addEventListener('click', closePopover);
  document.addEventListener('click', (e) => {
    if (!popover.classList.contains('hidden') && !popover.contains(e.target) && !chip.contains(e.target)) closePopover();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !popover.classList.contains('hidden')) { closePopover(); chip.focus(); } });

  openButtons.forEach((b) => b.addEventListener('click', () => {
    if (!isReady()) return;
    entered = true;
    if (location.hash === b.dataset.open) listeners.forEach((fn) => fn());
    else location.hash = b.dataset.open;
  }));

  // Dates where all three overlap: the latest start through the earliest end.
  function commonRange() {
    if (!series.stock || !series.bond || !series.inflation) return null;
    const all = KEYS.map((k) => series[k].data);
    const start = new Date(Math.max(...all.map((d) => d[0].date.getTime())));
    const end = new Date(Math.min(...all.map((d) => d[d.length - 1].date.getTime())));
    return { start, end, invalid: start >= end };
  }

  function monthlyTimelineRaw() {
    if (timelineCache === undefined) {
      const range = commonRange();
      timelineCache = range && !range.invalid ? buildMonthlyTimeline() : null;
    }
    return timelineCache;
  }

  function formatMonth(date) {
    return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short' });
  }

  window.LabData = {
    get stock() { return series.stock; },
    get bond() { return series.bond; },
    get inflation() { return series.inflation; },
    commonRange,
    // The shared monthly timeline (see buildMonthlyTimeline), built once per
    // load: null until all three are in, or { gap: true, ... } on a gap.
    monthlyTimelineRaw,
    // Only a usable timeline (no gap), else null.
    monthlyTimeline() {
      const t = monthlyTimelineRaw();
      return t && !t.gap && t.keys.length > 13 ? t : null;
    },
    // Whether the tools can be shown: all three usable and past the load screen.
    get open() { return entered && isReady(); },
    // tabs.js re-picks the view when this changes.
    onChange(fn) { listeners.push(fn); },
    placePanel,
    parseFlexibleDate,
  };

  render();
  restore();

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
