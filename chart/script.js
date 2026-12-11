(function () {
  const COLORS = {
    secondary: '#adafb8',
    surface: '#17191f',
  };

  // Fixed per-series identity colors (not trend/up-down based, unlike the
  // old single-series line) — series 1 is always green, 2 always blue, 3
  // always purple, regardless of whether that series went up or down.
  const SERIES_COLORS = ['#90e58c', '#8ab4f8', '#c792ea'];
  const LOG_SCALE_RATIO_THRESHOLD = 30;

  const svg = d3.select('#chart');
  const chartCard = document.querySelector('.chart-card');
  // Created once and never removed by render(), unlike the rest of the
  // chart's SVG content. iOS Safari cancels an in-progress touch sequence
  // (fires touchcancel) if the element it's targeting is removed from the
  // DOM — since every pinch/pan step calls render(), a naive
  // svg.selectAll('*').remove() would nuke the very overlay a gesture is
  // touching, killing the gesture after its first update. render() instead
  // clears only the rebuildable content (the 'g' and 'defs') and leaves
  // this alone, just repositioning it and raising it back on top each time.
  const overlay = svg.append('rect').attr('class', 'overlay').attr('fill', 'transparent');
  const overlayNode = overlay.node();
  const emptyState = document.getElementById('chart-empty');
  const readoutsContainer = document.getElementById('readouts');
  // One fixed set of DOM refs per series slot (0, 1, 2) — created once, not
  // per render, same spirit as the old single readout's refs.
  const cardRefs = [0, 1, 2].map((i) => ({
    card: document.getElementById(`readout-card-${i}`),
    filename: document.getElementById(`readout-filename-${i}`),
    price: document.getElementById(`readout-price-${i}`),
    change: document.getElementById(`readout-change-${i}`),
    cagr: document.getElementById(`readout-cagr-${i}`),
    date: document.getElementById(`readout-date-${i}`),
  }));
  const inflationToggle = document.getElementById('inflation-adjust');
  const SLOT_NAMES = ['Stocks', 'Bonds', 'Inflation'];
  const logToggle = document.getElementById('log-toggle');
  const startDateInput = document.getElementById('start-date');
  const endDateInput = document.getElementById('end-date');

  // Reassigned at the top of every render() to reflect the current screen —
  // module-level (not render()-local) because a couple of gesture-math
  // functions outside render() (applyPan, cursorDateAtClientX) need it too.
  let margin = { top: 16, right: 20, bottom: 32, left: 92 };
  const emptyStateDefaultText = emptyState.textContent;
  const toInputValue = d3.timeFormat('%Y-%m-%d');

  // Tablet-and-up (roughly iPad-portrait width or wider — 700px comfortably
  // covers even iPad Mini's 744px) tries to fit the whole chart within one
  // screen's worth of height, so scrolling to the chart card shows it in
  // full without further scrolling. Bounded so it doesn't get unreadably
  // short on a small/split-view window or absurdly tall on a huge monitor.
  // Phones don't get this treatment — squeezing a dense chart into one
  // phone screen isn't realistic — they get a smaller, fairly fixed height
  // instead; label font-size is untouched either way (set in CSS, not
  // scaled here), so text never shrinks below what's already legible.
  const TABLET_BREAKPOINT = 700;
  const TABLET_MIN_HEIGHT = 480;
  const TABLET_MAX_HEIGHT = 1000;
  const PHONE_MIN_HEIGHT = 360;
  const PHONE_MAX_HEIGHT = 560;
  // Rough estimate of the metadata card row's height (cards sit side by
  // side up to tablet width) — cheaper and more stable than measuring it
  // live, since it's hidden (0 height) before any file is loaded.
  const READOUT_ROW_HEIGHT_ESTIMATE = 68;
  // chart-card's own vertical padding (16 + 8) and border (1 + 1), plus
  // slack for the page's bottom padding/scrollbar/mobile browser toolbars
  // so the card's bottom edge isn't flush against the viewport edge.
  const CHART_CARD_CHROME = 26;
  const BREATHING_ROOM = 56;

  function isPhoneScreen() {
    return window.innerWidth < TABLET_BREAKPOINT;
  }

  function computeChartHeight() {
    const viewportHeight = window.innerHeight;
    if (isPhoneScreen()) {
      return Math.round(Math.max(PHONE_MIN_HEIGHT, Math.min(PHONE_MAX_HEIGHT, viewportHeight * 0.55)));
    }
    const overhead = READOUT_ROW_HEIGHT_ESTIMATE + CHART_CARD_CHROME + BREATHING_ROOM;
    return Math.round(Math.max(TABLET_MIN_HEIGHT, Math.min(TABLET_MAX_HEIGHT, viewportHeight - overhead)));
  }

  // Compact abbreviated labels ("100k", "1.5M") free up enough width that a
  // narrower left margin is worth it on a phone-width screen — the full
  // ",.2f" format ("100,000.00") needs the wider default margin to avoid
  // clipping/crowding.
  function computeMargin() {
    return { top: 16, right: 20, bottom: 32, left: isPhoneScreen() ? 56 : 92 };
  }

  function updateEmptyStateHeight() {
    emptyState.style.height = computeChartHeight() + 'px';
  }

  // Up to three independently-loaded series. Each slot is either null (not
  // loaded) or { fileName, allData, data } — allData is the full parsed
  // CSV, data is the date-range-filtered subset actually rendered.
  let slots = [null, null, null];
  let useLog = false;
  // {start, end} as real Date objects, sticky until a plain click clears it.
  // Dates (not indices) because each series has its own independent set of
  // data points now — there's no single shared index space to point into.
  let selection = null;
  let hoverDate = null; // last hovered/pinch-anchored date, redrawn as the crosshair on every render
  // true when hoverDate is a gesture anchor (draw the crosshair at its exact
  // position, each series' value linearly interpolated) rather than an
  // actual tapped/hovered data point (snap to the nearest real one, taken
  // from the primary series — see primarySlot()). Without this, a pinch/pan
  // step re-snaps to whichever data point is nearest the anchor on every
  // single frame — since the anchor comes from live cursor/finger
  // coordinates and the zoom range itself is also shifting every frame, the
  // "nearest point" can flip between two adjacent ones, showing up as a
  // small jiggle even when your fingers barely moved.
  let hoverIsInterpolated = false;

  // Precise (sub-day) pan/zoom state in ms, kept separate from the date
  // inputs' displayed value. The <input type="date"> fields only hold whole
  // days, so if gesture math read its range back from them, every single
  // touch/wheel step would round-trip through day granularity and discard
  // its own progress — a slow or fine-grained gesture (touch produces many
  // tiny steps) would look completely stuck until one step happened to
  // cross a full day on its own. These stay precise and accumulate; the
  // inputs (and the actual data filtering) are just a rounded view of them.
  let viewStart = null;
  let viewEnd = null;

  // The first currently-loaded slot, in series-1/2/3 order. It anchors
  // tap/drag snapping to a real data point (exactly like the original
  // single-series app); every other active series just reports its own
  // interpolated value at that same date, so all series are always
  // compared at identical dates rather than each snapping independently.
  function primarySlot(active) {
    return active[0];
  }

  function unionDateExtent() {
    const dates = [];
    slots.forEach((s) => { if (s) for (const d of s.allData) dates.push(d.date); });
    return d3.extent(dates);
  }

  // Recomputed on every load against the full (not date-filtered) data of
  // every currently loaded series — a greater than 30:1 spread between the
  // highest and lowest value across all of them defaults log scale on,
  // otherwise off. Runs again (and can override a manual toggle) each time
  // any series loads, same as the original app always forcing log on.
  function recomputeLogDefault() {
    const prices = [];
    slots.forEach((s) => { if (s) for (const d of s.allData) prices.push(d.price); });
    if (!prices.length) return;
    const lo = d3.min(prices);
    const hi = d3.max(prices);
    useLog = lo > 0 && hi / lo > LOG_SCALE_RATIO_THRESHOLD;
    logToggle.checked = useLog;
  }

  // The series come from the shared data panel (data/data.js): stocks,
  // bonds and inflation in slots 1-3. Adjusted for inflation, stocks and
  // bonds are shown in today's dollars and the inflation line itself (flat
  // by definition) is left out.
  const monthKey = (date) => date.getFullYear() * 12 + date.getMonth();
  // Each price times (latest inflation index / that month's index). Points
  // in months the inflation data doesn't cover are left out.
  function toTodaysDollars(data, infl) {
    const byMonth = new Map();
    for (const d of infl) byMonth.set(monthKey(d.date), d.price);
    const base = infl[infl.length - 1].price;
    const out = [];
    for (const d of data) {
      const index = byMonth.get(monthKey(d.date));
      if (index > 0) out.push({ date: d.date, price: (d.price * base) / index });
    }
    return out;
  }

  function loadFromLabData({ newData }) {
    const lab = window.LabData;
    const real = inflationToggle.checked;
    const hadAnyDataBefore = slots.some(Boolean);
    const sources = [lab.stock, lab.bond, real ? null : lab.inflation];
    slots = sources.map((s, i) => {
      if (!s) return null;
      if (real && !lab.inflation) return null;
      const allData = real ? toTodaysDollars(s.data, lab.inflation.data) : s.data;
      if (!allData.length) return null;
      return { fileName: `${SLOT_NAMES[i]}${real ? ', today’s dollars' : ''} · ${s.fileName}`, allData, data: [] };
    });
    slots.forEach((s, i) => {
      cardRefs[i].card.classList.toggle('hidden', !s);
      if (s) cardRefs[i].filename.textContent = s.fileName;
    });
    hoverDate = null;
    selection = null;

    if (!slots.some(Boolean)) {
      svg.classed('hidden', true);
      readoutsContainer.classList.add('hidden');
      emptyState.textContent = real && (lab.stock || lab.bond)
        ? 'Load the inflation data too to see prices in today’s dollars, or turn off Adjust for inflation.'
        : emptyStateDefaultText;
      emptyState.classList.remove('hidden');
      return;
    }

    const [minDate, maxDate] = unionDateExtent();
    startDateInput.min = toInputValue(minDate);
    startDateInput.max = toInputValue(maxDate);
    endDateInput.min = toInputValue(minDate);
    endDateInput.max = toInputValue(maxDate);
    // The whole range when the chart first gets data; after that adding a
    // series or switching inflation keeps the window you were looking at.
    if (!hadAnyDataBefore) {
      startDateInput.value = toInputValue(minDate);
      endDateInput.value = toInputValue(maxDate);
      viewStart = minDate.getTime();
      viewEnd = maxDate.getTime();
    }
    if (newData) recomputeLogDefault();
    applyDateFilter();
  }

  window.addEventListener('labdata', () => loadFromLabData({ newData: true }));
  inflationToggle.addEventListener('change', () => loadFromLabData({ newData: false }));

  logToggle.addEventListener('change', () => {
    useLog = logToggle.checked;
    if (slots.some((s) => s && s.data.length)) render();
  });

  // A manual edit of the date fields is itself day-precision, so it's a
  // legitimate point to resync the precise pan/zoom state to match.
  function onDateInputChange() {
    const [dataMin, dataMax] = unionDateExtent();
    viewStart = (startDateInput.value ? parseFlexibleDate(startDateInput.value) : dataMin).getTime();
    viewEnd = (endDateInput.value ? parseFlexibleDate(endDateInput.value) : dataMax).getTime();
    applyDateFilter();
  }

  startDateInput.addEventListener('change', onDateInputChange);
  endDateInput.addEventListener('change', onDateInputChange);

  updateEmptyStateHeight();

  window.addEventListener('resize', () => {
    if (slots.some((s) => s && s.data.length)) {
      render();
    } else {
      updateEmptyStateHeight();
    }
  });

  // Trackpad pinch gestures (and ctrl+scroll) arrive as wheel events with
  // ctrlKey set — that's the browser convention, there's no dedicated pinch
  // API. deltaY < 0 means fingers spreading apart (zoom in / narrower range),
  // deltaY > 0 means pinching together (zoom out / wider range). A plain
  // two-finger horizontal swipe (no ctrlKey, deltaX dominant) pans instead,
  // like panning a zoomed photo in Preview. Applied directly per event (not
  // batched via requestAnimationFrame) since rAF can stall in a
  // backgrounded/unfocused tab and silently drop the gesture.
  const PINCH_SENSITIVITY = 0.005;
  const MIN_RANGE_MS = 24 * 60 * 60 * 1000;

  chartCard.addEventListener('wheel', (event) => {
    if (!slots.some(Boolean)) return;
    if (event.ctrlKey) {
      event.preventDefault();
      zoomByFactor(Math.exp(Math.max(-80, Math.min(80, event.deltaY)) * PINCH_SENSITIVITY), event.clientX);
      pinHoverAnchor(event.clientX);
    } else if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
      event.preventDefault();
      applyPan(event.deltaX);
      pinHoverAnchor(event.clientX);
    }
  }, { passive: false });

  // Two-finger touch gestures (iPadOS/mobile Safari): pinch distance drives
  // zoom, the moving midpoint drives pan, combined in the same touchmove so
  // a pinch-and-drag feels like one continuous gesture. Bound to chartCard
  // (not the per-render overlay) because zooming/panning re-renders the SVG
  // on every step, which would otherwise tear down the listener mid-gesture.
  // iOS delivers touchmove events faster than a full chart re-render can
  // keep up with, so applying every single event synchronously backs up the
  // main thread and looks laggy/jumpy instead of continuous. Touchmove only
  // records the latest finger positions; the actual zoom+pan+render is
  // batched to once per animation frame, always using the most recent
  // positions by the time the frame runs. Safe to rely on rAF here (unlike
  // the wheel handler) since a touch gesture only happens while the tab is
  // focused and visible.
  let touchGestureActive = false;
  let touchPrevDistance = null;
  let touchPrevMidX = null;
  let touchLatest = null;
  let touchFrameQueued = false;

  function touchDistance(t1, t2) {
    return Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
  }

  function touchMidX(t1, t2) {
    return (t1.clientX + t2.clientX) / 2;
  }

  function endTouchGesture() {
    // Flush a still-queued frame instead of dropping it — otherwise a quick
    // gesture (fingers move, then lift, all inside one frame's budget) can
    // have its final position silently discarded, since touchend would
    // reset the state processTouchFrame checks before the frame ever runs.
    if (touchFrameQueued) {
      processTouchFrame();
    }
    touchGestureActive = false;
    touchPrevDistance = null;
    touchPrevMidX = null;
    touchLatest = null;
  }

  function processTouchFrame() {
    touchFrameQueued = false;
    if (!touchLatest) return;
    const distance = touchDistance(touchLatest[0], touchLatest[1]);
    const midX = touchMidX(touchLatest[0], touchLatest[1]);

    // Fingers spreading apart (distance growing) narrows the range, mirroring
    // the trackpad pinch-out = zoom in convention. Ratio-based, so it's
    // naturally proportional to how far the fingers actually moved — no
    // separate sensitivity constant needed like the per-tick wheel delta.
    if (touchPrevDistance) {
      zoomByFactor(Math.max(0.5, Math.min(2, touchPrevDistance / distance)), midX);
    }
    if (touchPrevMidX !== null) {
      applyPan(touchPrevMidX - midX);
    }
    pinHoverAnchor(midX);

    touchPrevDistance = distance;
    touchPrevMidX = midX;
  }

  chartCard.addEventListener('touchstart', (event) => {
    if (event.touches.length !== 2 || !slots.some(Boolean)) return;
    event.preventDefault();
    touchGestureActive = true;
    touchPrevDistance = touchDistance(event.touches[0], event.touches[1]);
    touchPrevMidX = touchMidX(event.touches[0], event.touches[1]);
  }, { passive: false });

  chartCard.addEventListener('touchmove', (event) => {
    if (!touchGestureActive || event.touches.length !== 2) return;
    event.preventDefault();
    touchLatest = [event.touches[0], event.touches[1]];
    if (touchFrameQueued) return;
    touchFrameQueued = true;
    requestAnimationFrame(processTouchFrame);
  }, { passive: false });

  chartCard.addEventListener('touchend', endTouchGesture);
  chartCard.addEventListener('touchcancel', endTouchGesture);

  // Safari (iPadOS) runs a separate native pinch-gesture recognizer
  // alongside touch events, using its own non-standard gesturestart/change/
  // end events. It engages as soon as two fingers touch down — regardless
  // of whether they pinch or just pan together — and can take over the
  // sequence after the first touchmove, which is why both pinch and pan
  // appeared to update once and then stop. touch-action: none suppresses
  // native scrolling but not this separate gesture system; preventDefault
  // on these events is what actually tells Safari to leave it to us.
  chartCard.addEventListener('gesturestart', (event) => event.preventDefault(), { passive: false });
  chartCard.addEventListener('gesturechange', (event) => event.preventDefault(), { passive: false });
  chartCard.addEventListener('gestureend', (event) => event.preventDefault(), { passive: false });

  // Belt-and-suspenders for an external trackpad (e.g. Magic Trackpad) on
  // iPadOS: a trackpad pinch is cursor-driven rather than finger-on-glass,
  // and reportedly still zooms the whole page even with the chartCard-level
  // prevention above in place — possibly because its gesture events don't
  // bubble/target the same way a touchscreen pinch's do. Registering the
  // same prevention on document as well, gated on the event's target
  // actually being within the chart, is a pure safety net: harmless if the
  // chartCard listener already caught it, and catches it if not.
  function preventGestureOverChart(event) {
    if (chartCard.contains(event.target)) event.preventDefault();
  }
  document.addEventListener('gesturestart', preventGestureOverChart, { passive: false });
  document.addEventListener('gesturechange', preventGestureOverChart, { passive: false });
  document.addEventListener('gestureend', preventGestureOverChart, { passive: false });

  // Touch has no hover/mouseleave to fall back to (unlike desktop, where
  // moving the mouse off the chart already resets it), so a tap anywhere
  // outside the chart card is the equivalent "deselect" gesture: clears any
  // pinned crosshair or drag selection and shows the whole-range default
  // view again. Guarded to single-touch so it doesn't fire on the first
  // finger of a two-finger pinch/pan (which briefly has touches.length===1
  // before the second finger lands, even when both are over the chart).
  document.addEventListener('touchstart', (event) => {
    if (!slots.some(Boolean) || event.touches.length !== 1) return;
    if (chartCard.contains(event.target)) return;
    if (!hoverDate && !selection) return;
    selection = null;
    hoverDate = null;
    render();
  });

  // Date at a given screen x position at the time of the gesture, so zooming
  // keeps that point fixed on screen instead of always zooming toward the
  // center.
  function cursorDateAtClientX(clientX, curStart, curEnd) {
    const rect = svg.node().getBoundingClientRect();
    if (!rect.width) return null;
    const innerLeft = rect.left + margin.left;
    const innerRight = rect.left + rect.width - margin.right;
    if (innerRight <= innerLeft) return null;
    const fraction = (Math.min(Math.max(clientX, innerLeft), innerRight) - innerLeft) / (innerRight - innerLeft);
    return curStart + fraction * (curEnd - curStart);
  }

  function currentRange() {
    const [dataMin, dataMax] = unionDateExtent();
    return { dataMin: dataMin.getTime(), dataMax: dataMax.getTime(), curStart: viewStart, curEnd: viewEnd };
  }

  // Slide the window rather than clamping each end independently, so
  // running into a data boundary doesn't skew the range off-center.
  function clampRange(start, end, dataMin, dataMax) {
    if (start < dataMin) {
      end += dataMin - start;
      start = dataMin;
    }
    if (end > dataMax) {
      start -= end - dataMax;
      end = dataMax;
    }
    return { start: Math.max(dataMin, start), end: Math.min(dataMax, end) };
  }

  function setRange(start, end) {
    viewStart = start;
    viewEnd = end;
    startDateInput.value = toInputValue(new Date(start));
    endDateInput.value = toInputValue(new Date(end));
    applyDateFilter();
  }

  function zoomByFactor(factor, clientX) {
    const { dataMin, dataMax, curStart, curEnd } = currentRange();
    const anchor = cursorDateAtClientX(clientX, curStart, curEnd) ?? (curStart + curEnd) / 2;
    const anchorFraction = (anchor - curStart) / (curEnd - curStart);

    const fullRangeMs = dataMax - dataMin;
    const newRangeMs = Math.min(fullRangeMs, Math.max(MIN_RANGE_MS, (curEnd - curStart) * factor));

    // Keep the date under the cursor at the same fractional position within
    // the new range as it was in the old one, so it stays visually fixed.
    const newStart = anchor - anchorFraction * newRangeMs;
    const newEnd = newStart + newRangeMs;

    const clamped = clampRange(newStart, newEnd, dataMin, dataMax);
    setRange(clamped.start, clamped.end);
  }

  function applyPan(deltaX) {
    const { dataMin, dataMax, curStart, curEnd } = currentRange();
    const width = chartCard.clientWidth - 16;
    const innerWidth = width - margin.left - margin.right;
    if (innerWidth <= 0) return;

    // 1:1 with pixels moved, so the chart tracks the swipe the way an image
    // tracks your fingers when panning in Preview.
    const shiftMs = deltaX * ((curEnd - curStart) / innerWidth);
    const clamped = clampRange(curStart + shiftMs, curEnd + shiftMs, dataMin, dataMax);
    setRange(clamped.start, clamped.end);
  }

  // Pins the crosshair to whatever date now sits under clientX, after a
  // gesture step's range change(s) — called once per frame by the callers
  // below, using the frame's actual cursor/pinch-center position, rather
  // than each of zoomByFactor/applyPan independently touching hoverDate
  // (which, combined per-frame, could compute it from a stale intermediate
  // range). hoverIsInterpolated tells render() to draw it at this exact
  // position instead of snapping to the nearest real data point.
  function pinHoverAnchor(clientX) {
    const { curStart, curEnd } = currentRange();
    const anchor = cursorDateAtClientX(clientX, curStart, curEnd);
    if (anchor === null) return;
    hoverDate = new Date(anchor);
    hoverIsInterpolated = true;
  }

  function applyDateFilter() {
    if (!slots.some(Boolean)) return;

    const startBound = startDateInput.value ? parseFlexibleDate(startDateInput.value) : null;
    const endBound = endDateInput.value ? parseFlexibleDate(endDateInput.value) : null;

    slots.forEach((s) => {
      if (!s) return;
      s.data = s.allData.filter((d) => {
        if (startBound && d.date < startBound) return false;
        if (endBound && d.date > endBound) return false;
        return true;
      });
    });
    selection = null;

    // A series with no points left in this date range just drops out of the
    // chart/metadata row for now (its card hides) rather than blocking the
    // other series — only an *all-series* empty range shows the empty state.
    slots.forEach((s, i) => {
      if (!s) return;
      cardRefs[i].card.classList.toggle('hidden', s.data.length === 0);
    });

    if (!slots.some((s) => s && s.data.length)) {
      svg.classed('hidden', true);
      readoutsContainer.classList.add('hidden');
      emptyState.textContent = 'No data in the selected date range.';
      emptyState.classList.remove('hidden');
      return;
    }

    emptyState.classList.add('hidden');
    emptyState.textContent = emptyStateDefaultText;
    svg.classed('hidden', false);
    readoutsContainer.classList.remove('hidden');
    render();
  }

  function parseCSV(text) {
    const lines = text.split(/\r\n|\n|\r/).map((line) => line.trim()).filter(Boolean);
    const rows = lines.map(splitCSVLine);

    let startIndex = 0;
    if (rows.length) {
      const [firstDate, firstPrice] = rows[0];
      if (isNaN(Date.parse(firstDate)) || isNaN(parseNumber(firstPrice))) {
        startIndex = 1;
      }
    }

    const parsed = [];
    for (let i = startIndex; i < rows.length; i++) {
      const [rawDate, rawPrice] = rows[i];
      if (rawDate === undefined || rawPrice === undefined) continue;
      const date = parseFlexibleDate(rawDate);
      const price = parseNumber(rawPrice);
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

  function render() {
    margin = computeMargin();
    const width = chartCard.clientWidth - 16;
    const height = computeChartHeight();
    const innerWidth = width - margin.left - margin.right;
    const innerHeight = height - margin.top - margin.bottom;
    if (innerWidth <= 0) return;

    svg.attr('viewBox', `0 0 ${width} ${height}`).attr('width', width).attr('height', height);
    // Only the rebuildable content — not the persistent overlay (see top).
    svg.selectAll('g, defs').remove();

    const active = slots
      .map((s, i) => (s && s.data.length ? { ...s, index: i, color: SERIES_COLORS[i] } : null))
      .filter(Boolean);
    if (!active.length) return;

    // Domain is the precise selected range (viewStart/viewEnd), not
    // d3.extent(...) over the filtered data (the first/last *filtered data
    // point's* dates, which jump discretely as points enter/exit the window
    // during a gesture — unrelated to how smoothly the gesture itself
    // progresses) and not the day-rounded date input values either (many
    // consecutive fine-gesture steps can round to the same day, freezing
    // the domain for several frames and then jumping — a stepping artifact
    // rather than smooth movement). viewStart/viewEnd update every gesture
    // frame at full precision, so every pixel position computed from the
    // domain — including the crosshair — tracks continuously. Falls back to
    // the union of all series' own extent only if viewStart/viewEnd are
    // unset (should not happen once a file's loaded, but just in case).
    let domainStart, domainEnd;
    if (viewStart !== null) {
      domainStart = new Date(viewStart);
      domainEnd = new Date(viewEnd);
    } else {
      const allDates = [];
      active.forEach((s) => s.data.forEach((d) => allDates.push(d.date)));
      [domainStart, domainEnd] = d3.extent(allDates);
    }
    const xScale = d3.scaleTime()
      .domain([domainStart, domainEnd])
      .range([margin.left, width - margin.right]);

    // Log scale skips .nice() on purpose: nice() rounds a log domain outward
    // to the nearest power of ten, so a max that inches from 999,999 to
    // 1,000,001 would snap the axis top from 1M to 10M. Proportional padding
    // instead keeps the domain (and its ticks) shifting continuously as the
    // visible min/max change while zooming/panning.
    const allPrices = [];
    active.forEach((s) => s.data.forEach((d) => allPrices.push(d.price)));
    const yDomain = useLog
      ? [d3.min(allPrices) / 1.06, d3.max(allPrices) * 1.06]
      : [d3.min(allPrices) * 0.98, d3.max(allPrices) * 1.02];

    const yScale = useLog
      ? d3.scaleLog().domain(yDomain).range([height - margin.bottom, margin.top])
      : d3.scaleLinear().domain(yDomain).range([height - margin.bottom, margin.top]).nice();

    const tickCount = Math.max(2, Math.floor(innerWidth / 90));
    const g = svg.append('g');

    // X-axis ticks, with a midpoint inserted wherever the gap between two
    // adjacent ticks is wide enough to comfortably fit another label (e.g.
    // halving a coarse "every 10 years" down to "every 5") without
    // crowding — see fillLargeGaps.
    const xTicks = fillLargeGaps(
      xScale.ticks(tickCount),
      (d) => xScale(d),
      (a, b) => roundDateToGranularity(new Date((a.getTime() + b.getTime()) / 2), b.getTime() - a.getTime()),
      130
    );

    // Gridlines
    g.append('g')
      .attr('class', 'grid')
      .attr('transform', `translate(0,${height - margin.bottom})`)
      .call(d3.axisBottom(xScale).tickValues(xTicks).tickSize(-innerHeight).tickFormat(''));

    // X axis (dates, spaced/skipped by d3 based on available width)
    g.append('g')
      .attr('class', 'axis x-axis')
      .attr('transform', `translate(0,${height - margin.bottom})`)
      .call(d3.axisBottom(xScale).tickValues(xTicks).tickFormat(multiFormat).tickSizeOuter(0));

    // Y axis (price, left-hand side like Google Finance). Tick count scales
    // with the available height (~1 per 45px) so a short/mobile chart gets
    // fewer, less-crowded labels instead of the same fixed count squeezed
    // into less space. A phone-width screen gets abbreviated labels ("100k",
    // "1.5M" instead of "100,000.00") — label font-size itself is untouched
    // (set in CSS, not scaled here), only the format and margin width
    // change, matching the narrower computeMargin() on phones.
    const yTickCount = Math.max(3, Math.floor(innerHeight / 45));
    const yTickFormat = isPhoneScreen() ? d3.format('.3~s') : d3.format(',.2f');
    // Plain d3 log ticks collapse to bare powers of ten once the domain
    // spans multiple decades (e.g. 1M straight to 10M) — logTickValues uses
    // finer, adaptively-spaced values instead so the axis reads smoothly.
    const rawYTicks = useLog ? logTickValues(yScale.domain(), yTickCount) : yScale.ticks(yTickCount);
    const yTicks = fillLargeGaps(rawYTicks, (d) => yScale(d), (a, b) => (a + b) / 2, 90);
    const yAxis = d3.axisLeft(yScale).tickValues(yTicks).tickFormat(yTickFormat).tickSizeOuter(0);
    g.append('g')
      .attr('class', 'axis y-axis')
      .attr('transform', `translate(${margin.left},0)`)
      .call(yAxis);

    active.forEach((s) => {
      s.first = s.data[0];
      s.last = s.data[s.data.length - 1];
    });

    // Reference "Start" line, label and area fill are single-series-only
    // flourishes — with several series overlaid they'd either collide (the
    // dotted lines/labels) or muddy together (overlapping translucent
    // fills), and the per-series metadata cards already show change-from-
    // start for every series, so they're dropped once more than one series
    // is loaded.
    if (active.length === 1) {
      const s = active[0];

      g.append('line')
        .attr('class', 'reference-line')
        .attr('x1', margin.left)
        .attr('x2', width - margin.right)
        .attr('y1', yScale(s.first.price))
        .attr('y2', yScale(s.first.price));

      g.append('text')
        .attr('class', 'reference-label')
        .attr('x', width - margin.right)
        .attr('y', yScale(s.first.price) - 6)
        .attr('text-anchor', 'end')
        .text(`Start ${formatPrice(s.first.price)}`);

      const gradient = svg.append('defs')
        .append('linearGradient')
        .attr('id', 'area-gradient')
        .attr('x1', 0).attr('y1', 0).attr('x2', 0).attr('y2', 1);
      gradient.append('stop').attr('offset', '0%').attr('stop-color', s.color).attr('stop-opacity', 0.25);
      gradient.append('stop').attr('offset', '100%').attr('stop-color', s.color).attr('stop-opacity', 0);

      const area = d3.area()
        .x((d) => xScale(d.date))
        .y0(height - margin.bottom)
        .y1((d) => yScale(d.price));

      g.append('path')
        .datum(s.data)
        .attr('fill', 'url(#area-gradient)')
        .attr('d', area);
    }

    // Line and endpoint dot per active series, each in its fixed identity
    // color (not trend-colored — see SERIES_COLORS above).
    const line = d3.line()
      .x((d) => xScale(d.date))
      .y((d) => yScale(d.price));

    active.forEach((s) => {
      g.append('path')
        .datum(s.data)
        .attr('fill', 'none')
        .attr('stroke', s.color)
        .attr('stroke-width', 2)
        .attr('d', line);

      g.append('circle')
        .attr('cx', xScale(s.last.date))
        .attr('cy', yScale(s.last.price))
        .attr('r', 4)
        .attr('fill', s.color);
    });

    // Sticky range-selection visuals — one shared shaded region + boundary
    // lines (neutral, since several series can disagree on direction), plus
    // one pair of colored dots per active series at the boundaries.
    const selectionRegion = g.append('rect')
      .attr('y', margin.top)
      .attr('height', innerHeight)
      .attr('class', 'selection-region')
      .style('display', 'none');

    const selectionLineStart = g.append('line')
      .attr('y1', margin.top).attr('y2', height - margin.bottom)
      .attr('class', 'selection-line')
      .style('display', 'none');

    const selectionLineEnd = g.append('line')
      .attr('y1', margin.top).attr('y2', height - margin.bottom)
      .attr('class', 'selection-line')
      .style('display', 'none');

    const selDotsStart = active.map((s) => g.append('circle').attr('r', 4).attr('fill', s.color).style('display', 'none'));
    const selDotsEnd = active.map((s) => g.append('circle').attr('r', 4).attr('fill', s.color).style('display', 'none'));

    // Single shared vertical crosshair (a per-series horizontal line
    // wouldn't mean anything once series sit at different price levels) —
    // each active series gets its own colored dot along it.
    const focusLineV = g.append('line')
      .attr('y1', margin.top).attr('y2', height - margin.bottom)
      .attr('stroke', COLORS.secondary)
      .attr('stroke-dasharray', '3,3')
      .style('opacity', 0);

    const focusDots = active.map((s) => g.append('circle')
      .attr('r', 4)
      .attr('stroke', COLORS.surface)
      .attr('stroke-width', 2)
      .attr('fill', s.color)
      .style('opacity', 0));

    const bisectDate = d3.bisector((d) => d.date).left;

    function clampX(mx) {
      return Math.min(Math.max(mx, margin.left), width - margin.right);
    }

    function nearestIndexIn(arr, mx) {
      const x0 = xScale.invert(mx);
      const i = bisectDate(arr, x0, 1);
      const d0 = arr[i - 1];
      const d1 = arr[i];
      if (!d1) return arr.length - 1;
      if (!d0) return 0;
      return (x0 - d0.date > d1.date - x0) ? i : i - 1;
    }

    // Linearly interpolates price between the two real data points
    // bracketing `date` for one series (clamping to the nearest endpoint if
    // `date` falls outside that series' own range) — this is how every
    // non-primary series reports its value at a date anchored by the
    // primary series, and also how the primary itself is evaluated for a
    // gesture-anchored (continuous, not-yet-snapped) crosshair position.
    function pointAt(series, date) {
      const arr = series.data;
      const i = bisectDate(arr, date, 1);
      const d0 = arr[i - 1];
      const d1 = arr[i];
      if (!d0) return d1 ? { date, price: d1.price } : null;
      if (!d1) return { date, price: d0.price };
      const t = (date - d0.date) / (d1.date - d0.date);
      return { date, price: d0.price + t * (d1.price - d0.price) };
    }

    function clearSelectionVisual() {
      selectionRegion.style('display', 'none');
      selectionLineStart.style('display', 'none');
      selectionLineEnd.style('display', 'none');
      selDotsStart.forEach((d) => d.style('display', 'none'));
      selDotsEnd.forEach((d) => d.style('display', 'none'));
    }

    function showSelectionAt(startDate, endDate) {
      const a = startDate <= endDate ? startDate : endDate;
      const b = startDate <= endDate ? endDate : startDate;

      selectionRegion
        .attr('x', xScale(a))
        .attr('width', Math.max(0, xScale(b) - xScale(a)))
        .style('display', null);

      selectionLineStart.attr('x1', xScale(a)).attr('x2', xScale(a)).style('display', null);
      selectionLineEnd.attr('x1', xScale(b)).attr('x2', xScale(b)).style('display', null);

      active.forEach((s, idx) => {
        const p0 = pointAt(s, a);
        const p1 = pointAt(s, b);
        selDotsStart[idx].attr('cx', xScale(a)).attr('cy', yScale(p0.price)).style('display', null);
        selDotsEnd[idx].attr('cx', xScale(b)).attr('cy', yScale(p1.price)).style('display', null);
        setCardForRange(s, p0, p1);
      });
    }

    function setCardForRange(s, startP, endP) {
      const delta = endP.price - startP.price;
      const pct = (delta / startP.price) * 100;
      const up = delta >= 0;
      const card = cardRefs[s.index];
      card.price.textContent = formatPrice(endP.price);
      card.change.textContent = `${up ? '▲' : '▼'} ${formatSignedPrice(delta)} (${formatSignedPct(pct)})`;
      card.change.className = `readout-change ${up ? 'up' : 'down'}`;
      card.cagr.classList.remove('hidden');
      card.cagr.textContent = formatCagr(calculateCagr(startP, endP));
      card.date.textContent = `${formatFullDate(startP.date)} – ${formatFullDate(endP.date)}`;
    }

    // showCagr is false for a plain single-point hover/tap — CAGR only
    // makes sense as a comparison between two dates, so it's hidden there
    // and only shown for setDefaultForAll (the whole visible range,
    // first-to-last) and setCardForRange (an explicit drag selection).
    function setCardForPoint(s, p, showCagr) {
      const delta = p.price - s.first.price;
      const pct = (delta / s.first.price) * 100;
      const up = delta >= 0;
      const card = cardRefs[s.index];
      card.price.textContent = formatPrice(p.price);
      card.change.textContent = `${up ? '▲' : '▼'} ${formatSignedPrice(delta)} (${formatSignedPct(pct)})`;
      card.change.className = `readout-change ${up ? 'up' : 'down'}`;
      card.cagr.classList.toggle('hidden', !showCagr);
      if (showCagr) card.cagr.textContent = formatCagr(calculateCagr(s.first, p));
      card.date.textContent = formatFullDate(p.date);
    }

    function setDefaultForAll() {
      active.forEach((s) => {
        setCardForPoint(s, s.last, true);
        cardRefs[s.index].date.textContent = `${formatFullDate(s.first.date)} – ${formatFullDate(s.last.date)}`;
      });
    }

    // Shows every active series' value at `date` at once: one shared
    // crosshair position, each series' own dot and metadata card.
    function showHoverAt(date) {
      focusLineV.attr('x1', xScale(date)).attr('x2', xScale(date)).style('opacity', 1);
      active.forEach((s, idx) => {
        const p = pointAt(s, date);
        if (!p) return;
        focusDots[idx].attr('cx', xScale(date)).attr('cy', yScale(p.price)).style('opacity', 1);
        setCardForPoint(s, p, false);
      });
    }

    function hideHoverDots() {
      focusLineV.style('opacity', 0);
      focusDots.forEach((d) => d.style('opacity', 0));
    }

    // Persistent element (declared at module scope) — just reposition it to
    // match this render's geometry and bring it back on top of the freshly
    // rebuilt content underneath.
    overlay
      .attr('x', margin.left)
      .attr('y', margin.top)
      .attr('width', innerWidth)
      .attr('height', innerHeight)
      .raise();

    const primary = primarySlot(active);
    let isDragging = false;
    let dragMoved = false;
    let dragStartDate = null;

    function onWindowMouseMove(event) {
      const [mx] = d3.pointer(event, overlayNode);
      const idx = nearestIndexIn(primary.data, clampX(mx));
      const currentDate = primary.data[idx].date;
      dragMoved = dragMoved || currentDate.getTime() !== dragStartDate.getTime();
      showSelectionAt(dragStartDate, currentDate);
      hideHoverDots();
    }

    function onWindowMouseUp(event) {
      window.removeEventListener('mousemove', onWindowMouseMove);
      window.removeEventListener('mouseup', onWindowMouseUp);
      isDragging = false;
      const [mx] = d3.pointer(event, overlayNode);
      const endIdx = nearestIndexIn(primary.data, clampX(mx));
      const endDate = primary.data[endIdx].date;
      if (!dragMoved || endDate.getTime() === dragStartDate.getTime()) {
        selection = null;
        hoverDate = null;
        clearSelectionVisual();
        setDefaultForAll();
      } else {
        selection = {
          start: dragStartDate <= endDate ? dragStartDate : endDate,
          end: dragStartDate <= endDate ? endDate : dragStartDate,
        };
        showSelectionAt(selection.start, selection.end);
      }
    }

    overlay.on('mousedown', (event) => {
      event.preventDefault();
      const [mx] = d3.pointer(event, overlayNode);
      const idx = nearestIndexIn(primary.data, clampX(mx));
      dragStartDate = primary.data[idx].date;
      isDragging = true;
      dragMoved = false;
      hoverDate = null;
      window.addEventListener('mousemove', onWindowMouseMove);
      window.addEventListener('mouseup', onWindowMouseUp);
    });

    overlay.on('mousemove', (event) => {
      if (isDragging || selection) return;
      const [mx] = d3.pointer(event, overlayNode);
      const idx = nearestIndexIn(primary.data, clampX(mx));
      const d = primary.data[idx];
      if (!d) return;
      hoverDate = d.date;
      hoverIsInterpolated = false;
      showHoverAt(d.date);
    });

    overlay.on('mouseleave', () => {
      if (isDragging || selection) return;
      hoverDate = null;
      hideHoverDots();
      setDefaultForAll();
    });

    // One-finger touch drag mirrors mouse click-and-drag range selection —
    // except a near-vertical swipe is treated as an ordinary page scroll
    // instead, so a one-finger flick still scrolls the page even when it
    // starts over the chart. Direction is decided once, after a small
    // deadzone, then locked for the rest of the gesture — matching how
    // native scroll views disambiguate a pan direction. touchend always
    // keeps its listener (never removed mid-gesture) and makes the final
    // call from *total* movement since touchstart: a real tap's natural
    // finger jitter can easily cross the deadzone and land within the
    // vertical cone by chance, so without this a genuine tap could get
    // misread as "started scrolling" and lose its chance to show the
    // tapped point. A real scroll (large total movement) still leaves the
    // readout alone. Safe to key off render()'s local xScale/nearestIndexIn
    // here (unlike the two-finger touch gestures above) because a plain
    // drag never changes the date range mid-gesture, so this overlay
    // instance stays alive for the whole drag instead of being torn down
    // by a re-render.
    const VERTICAL_SCROLL_MAX_ANGLE = 15; // degrees from true vertical — "almost perfectly vertical"
    const TAP_DISTANCE_THRESHOLD = 20; // px — below this, total movement still counts as a tap regardless of direction

    let touchStartX = null;
    let touchStartY = null;
    let touchDirectionLocked = false;
    let touchIsVerticalScroll = false;

    function onWindowTouchMove(event) {
      if (event.touches.length !== 1) return;
      const touch = event.touches[0];

      if (!touchDirectionLocked) {
        const dx = touch.clientX - touchStartX;
        const dy = touch.clientY - touchStartY;
        if (Math.hypot(dx, dy) < TAP_DISTANCE_THRESHOLD) return; // too little movement to tell yet
        touchDirectionLocked = true;
        const angleFromVertical = Math.atan2(Math.abs(dx), Math.abs(dy)) * (180 / Math.PI);
        touchIsVerticalScroll = angleFromVertical <= VERTICAL_SCROLL_MAX_ANGLE;
        if (touchIsVerticalScroll) {
          // Hand off to native scrolling: abandon the drag-select. No
          // preventDefault below this point is what actually lets the page
          // scroll. Listeners stay attached (not removed) so touchend can
          // still reconsider — see the comment above.
          isDragging = false;
          clearSelectionVisual();
          return;
        }
      }

      if (touchIsVerticalScroll) return; // native scroll owns this gesture now

      event.preventDefault();
      const [tx] = d3.pointer(touch, overlayNode);
      const idx = nearestIndexIn(primary.data, clampX(tx));
      const currentDate = primary.data[idx].date;
      dragMoved = dragMoved || currentDate.getTime() !== dragStartDate.getTime();
      showSelectionAt(dragStartDate, currentDate);
      hideHoverDots();
    }

    function onWindowTouchEnd(event) {
      window.removeEventListener('touchmove', onWindowTouchMove);
      window.removeEventListener('touchend', onWindowTouchEnd);
      window.removeEventListener('touchcancel', onWindowTouchEnd);
      // Safari synthesizes compatibility mouse events (mousedown/mouseup/
      // click) after a touch sequence that never had preventDefault called —
      // which a clean tap never did on its own, since it stays inside
      // onWindowTouchMove's deadzone the whole time. Those synthesized
      // events would then hit our own mousedown/mouseup handlers, and a
      // "zero-movement click" there calls setDefaultForAll() — silently
      // overwriting the point just shown below. preventDefault here (the
      // classic fix for this, scoped to touchend specifically) suppresses
      // that synthesis without affecting touchmove's independent decision
      // about whether to let the page scroll.
      if (event.cancelable) event.preventDefault();
      isDragging = false;
      const touch = event.changedTouches[0];
      const totalDistance = Math.hypot(touch.clientX - touchStartX, touch.clientY - touchStartY);
      const [tx] = d3.pointer(touch, overlayNode);
      const endIdx = nearestIndexIn(primary.data, clampX(tx));
      const endDate = primary.data[endIdx].date;

      if (totalDistance < TAP_DISTANCE_THRESHOLD) {
        // Barely moved overall, regardless of any brief direction-lock —
        // touch has no separate hover mechanism like desktop's mousemove,
        // so a tap is the only way to inspect a specific point's value.
        selection = null;
        hoverDate = endDate;
        hoverIsInterpolated = false;
        clearSelectionVisual();
        showHoverAt(endDate);
      } else if (touchIsVerticalScroll) {
        // Genuinely scrolled the page — leave the readout as it was.
      } else if (!dragMoved || endDate.getTime() === dragStartDate.getTime()) {
        selection = null;
        hoverDate = null;
        clearSelectionVisual();
        setDefaultForAll();
      } else {
        selection = {
          start: dragStartDate <= endDate ? dragStartDate : endDate,
          end: dragStartDate <= endDate ? endDate : dragStartDate,
        };
        showSelectionAt(selection.start, selection.end);
      }
    }

    overlay.on('touchstart', (event) => {
      if (event.touches.length !== 1) return; // let chartCard's two-finger handler take pinch/pan
      const touch = event.touches[0];
      touchStartX = touch.clientX;
      touchStartY = touch.clientY;
      touchDirectionLocked = false;
      touchIsVerticalScroll = false;
      const [tx] = d3.pointer(touch, overlayNode);
      const idx = nearestIndexIn(primary.data, clampX(tx));
      dragStartDate = primary.data[idx].date;
      isDragging = true;
      dragMoved = false;
      hoverDate = null;
      window.addEventListener('touchmove', onWindowTouchMove, { passive: false });
      window.addEventListener('touchend', onWindowTouchEnd);
      window.addEventListener('touchcancel', onWindowTouchEnd);
    }, { passive: false });

    if (selection) {
      showSelectionAt(selection.start, selection.end);
    } else if (hoverDate) {
      // Redraws the crosshair immediately on render (e.g. after a pinch-zoom
      // step) instead of waiting for the next real mousemove. A gesture
      // anchor (hoverIsInterpolated) uses the exact continuous position; an
      // actual tapped/hovered point re-snaps to the primary series' nearest
      // real data point, same as before. showHoverAt itself always
      // interpolates per non-primary series, so both cases flow through the
      // same function.
      if (hoverIsInterpolated) {
        showHoverAt(hoverDate);
      } else {
        const idx = nearestIndexIn(primary.data, clampX(xScale(hoverDate)));
        const d = primary.data[idx];
        if (d) showHoverAt(d.date);
        else setDefaultForAll();
      }
    } else {
      setDefaultForAll();
    }
  }

  // Generates smoothly-graduated tick values for a log scale instead of only
  // bare powers of ten (e.g. 1M, 2M, 5M, 10M rather than a single 1M -> 10M
  // jump). Uses finer 1-9 steps within a decade, coarsening to 1/2/5 or 1/5
  // once the domain spans many decades so the axis stays readable. Also
  // steps down further, regardless of decade span, if that still wouldn't
  // fit maxTicks — d3 renders exactly whatever tickValues() gives it with
  // no overlap-avoidance of its own, so a short/mobile chart needs fewer
  // candidates to begin with to avoid crowded, overlapping labels.
  function logTickValues(domain, maxTicks) {
    const [lo, hi] = domain;
    if (!(lo > 0) || !(hi > lo)) return [];
    const decades = Math.log10(hi / lo);
    const startTier = decades > 4 ? 2 : decades > 1.5 ? 1 : 0;
    const tiers = [[1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 2, 5], [1, 5], [1]];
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

  // Inserts a midpoint tick wherever the ON-SCREEN gap between adjacent
  // ticks exceeds maxPixelGap. Covers both an isolated large jump (e.g. an
  // outlier gap in the log-scale Y-axis) and a uniformly coarse interval
  // (e.g. every 10 years on the X-axis, which this halves to every 5) —
  // without uniformly increasing density everywhere else, which would look
  // cluttered. Adds at most one midpoint per gap regardless of how large,
  // to keep it restrained. ticks must be sorted ascending.
  function fillLargeGaps(ticks, scaleFn, midpointFn, maxPixelGap) {
    if (ticks.length < 2) return ticks;
    const result = [ticks[0]];
    for (let i = 1; i < ticks.length; i++) {
      const pixelGap = Math.abs(scaleFn(ticks[i]) - scaleFn(ticks[i - 1]));
      if (pixelGap > maxPixelGap) result.push(midpointFn(ticks[i - 1], ticks[i]));
      result.push(ticks[i]);
    }
    return result;
  }

  // Rounds a computed midpoint date to a clean boundary matching the
  // granularity of the surrounding ticks (inferred from the gap between
  // them), so an inserted tick reads as "1955" rather than "Jan 2, 1955" —
  // the raw arithmetic mean of two Date timestamps doesn't land exactly on
  // a nice boundary once leap years/DST are factored in.
  function roundDateToGranularity(date, gapMs) {
    const DAY = 86400000;
    if (gapMs >= 300 * DAY) return d3.timeYear.round(date);
    if (gapMs >= 20 * DAY) return d3.timeMonth.round(date);
    if (gapMs >= 5 * DAY) return d3.timeWeek.round(date);
    if (gapMs >= DAY) return d3.timeDay.round(date);
    if (gapMs >= 3600000) return d3.timeHour.round(date);
    if (gapMs >= 60000) return d3.timeMinute.round(date);
    return d3.timeSecond.round(date);
  }

  const formatMillisecond = d3.timeFormat('.%L');
  const formatSecond = d3.timeFormat(':%S');
  const formatMinute = d3.timeFormat('%I:%M');
  const formatHour = d3.timeFormat('%I %p');
  const formatDay = d3.timeFormat('%b %d');
  const formatWeek = d3.timeFormat('%b %d');
  const formatMonth = d3.timeFormat('%b %Y');
  const formatYear = d3.timeFormat('%Y');

  function multiFormat(date) {
    const fmt = d3.timeSecond(date) < date ? formatMillisecond
      : d3.timeMinute(date) < date ? formatSecond
      : d3.timeHour(date) < date ? formatMinute
      : d3.timeDay(date) < date ? formatHour
      : d3.timeMonth(date) < date ? (d3.timeWeek(date) < date ? formatDay : formatWeek)
      : d3.timeYear(date) < date ? formatMonth
      : formatYear;
    return fmt(date);
  }

  function formatFullDate(date) {
    return d3.timeFormat('%b %d, %Y')(date);
  }

  function formatPrice(price) {
    return '$' + price.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function formatSignedPrice(delta) {
    const sign = delta >= 0 ? '+' : '−';
    return `${sign}$${Math.abs(delta).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  function formatSignedPct(pct) {
    const sign = pct >= 0 ? '+' : '−';
    return `${sign}${Math.abs(pct).toFixed(2)}%`;
  }

  // Compound annual growth rate between two points, annualizing whatever
  // time span is currently displayed (full range, hover reference, or drag selection).
  function calculateCagr(startD, endD) {
    const msPerYear = 365.25 * 24 * 60 * 60 * 1000;
    const years = (endD.date - startD.date) / msPerYear;
    if (years <= 0 || startD.price <= 0) return null;
    return Math.pow(endD.price / startD.price, 1 / years) - 1;
  }

  function formatCagr(cagr) {
    if (cagr === null || !isFinite(cagr)) return '';
    return `${(cagr * 100).toFixed(2)}% CAGR`;
  }
})();
