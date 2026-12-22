/** Draws bitrate charts as inline SVGs, with hover/tap/keyboard tooltips and brush zoom. */
import {
  bitrateAxis,
  intervalAtTime,
  intervalBounds,
  intervalPath,
  timeAxis,
} from './chart-intervals.js';
import { $, formatNumber } from './ui.js';

const HEIGHT = 350;
const MIN_LEFT = 55;
const TOP = 22;
const BOTTOM = 300;
const RIGHT_PADDING = 15;
// Lines are thinned to roughly this many groups of points so large files stay fast to draw.
const MAX_GROUPS = 900;
const MIN_ZOOM_PX = 8;

const SELECTED_SERIES = [
  { key: 'bitrate_mbps', id: 'selected', label: 'Selected stream', color: '#baf28a' },
];
const COMPARISON_SERIES = [
  { key: 'bitrate_mbps', id: 'combined', label: 'Combined', color: '#baf28a' },
  { key: 'video_bitrate_mbps', id: 'video', label: 'Video', color: '#7dcfff' },
  { key: 'audio_bitrate_mbps', id: 'audio', label: 'Audio', color: '#f6b970' },
];

// Stores the active chart's highlight callback so cards/tables can spotlight an interval.
let activeSpotlight = null;

export function canCompare(result) {
  return !!(result.comparison || result.comparison_data);
}

/**
 * Draws `result` into #chart. With `compare`, draws the video, audio and combined comparison
 * instead of the selected stream. With `filled`, shades the area under the main line.
 * When `zoom` ({ start, end }) is provided, displays only that time window.
 */
export function drawChart(result, { compare, filled, zoom = null, onZoom = null }) {
  compare = compare && canCompare(result);
  const chartData = compare ? result.comparison_data || result : result;
  const allPoints = chartData.points;
  // Audio-only results are shown in kbps.
  const scale = !compare && result.stream.type === 'audio' ? 1000 : 1;
  const unit = scale === 1 ? 'Mbps' : 'kbps';

  const fullStart = intervalBounds(allPoints[0], chartData).start;
  const fullEnd = Math.max(fullStart + 1e-6, intervalBounds(allPoints.at(-1), chartData).end);

  let points = allPoints;
  let start = fullStart;
  let end = fullEnd;
  if (zoom && zoom.end > zoom.start) {
    const visible = allPoints.filter((point) => {
      const bounds = intervalBounds(point, chartData);
      return bounds.end > zoom.start && bounds.start < zoom.end;
    });
    if (visible.length) {
      points = visible;
      start = Math.max(fullStart, zoom.start);
      end = Math.min(fullEnd, zoom.end);
    }
  }

  updateLabels(result, compare, points, unit, zoom !== null);

  const width = Math.max(320, $('chart').clientWidth - 16);
  const right = width - RIGHT_PADDING;
  const visiblePeak = points.reduce((best, point) => Math.max(best, point.bitrate_mbps), 0);
  const yAxis = bitrateAxis(visiblePeak * scale);
  const left = leftMargin(yAxis.ticks);
  const max = yAxis.max;
  const x = (time) => left + ((time - start) / (end - start)) * (right - left);
  const y = (bitrate) => BOTTOM - ((bitrate * scale) / max) * (BOTTOM - TOP);

  const lines = (compare ? COMPARISON_SERIES : SELECTED_SERIES).map((series) => ({
    ...series,
    sampled: samplePoints(points, series.key),
  }));
  const main = lines[0];

  const fill = filled ? mergedFillPath(main.sampled, main.key, chartData, x, y) : '';
  const paths = lines
    .map((line) => {
      const d = intervalPath(
        line.sampled,
        line.key,
        chartData,
        (time) => x(time).toFixed(2),
        (bitrate) => y(bitrate).toFixed(2),
      );
      return `<path data-series="${line.id}" d="${d}" fill="none" stroke="${line.color}" stroke-width="2" stroke-linejoin="round"><title>${line.label}</title></path>`;
    })
    .join('');

  // Draw interval-end dots when intervals are wide enough not to merge into a solid blur.
  const showMarkers = points.length <= 250 || (right - left) / main.sampled.length >= 3;
  const markers = showMarkers
    ? lines
        .flatMap((line) =>
          line.sampled.map((point) => {
            const cx = x(intervalBounds(point, chartData).end).toFixed(2);
            const cy = y(point[line.key]).toFixed(2);
            return `<circle data-interval-start="${point.time}" cx="${cx}" cy="${cy}" r="2" fill="${line.color}"/>`;
          }),
        )
        .join('')
    : '';

  const meanY = y(chartData.bitrate_mbps.mean);
  const avgLine =
    meanY >= TOP && meanY <= BOTTOM
      ? `<g class="average-guide">` +
        `<line x1="${left}" y1="${meanY.toFixed(2)}" x2="${right}" y2="${meanY.toFixed(2)}" stroke="#baf28a" stroke-opacity=".45" stroke-dasharray="4 4"/>` +
        `<text x="${right - 4}" y="${Math.max(TOP + 10, meanY - 4).toFixed(2)}" text-anchor="end" font-family="system-ui,sans-serif" font-size="10" fill="#9fb8a4">avg ${formatNumber(chartData.bitrate_mbps.mean * scale, 3)} ${unit}</text>` +
        `</g>`
      : '';

  const label = `${compare ? 'Video, audio and combined bitrate' : 'Bitrate'} over time in ${unit}`;
  $('chart').innerHTML =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${HEIGHT}" role="img" tabindex="0" aria-label="${label}">` +
    `<defs><clipPath id="plot-clip"><rect x="${left}" y="${TOP - 4}" width="${right - left}" height="${BOTTOM - TOP + 8}"/></clipPath></defs>` +
    `<rect width="${width}" height="${HEIGHT}" fill="#142022"/>` +
    `<g font-family="system-ui,sans-serif" font-size="12" fill="#91a69c">${axes(left, right, start, end, yAxis, x, y, scale)}<text x="${left}" y="13">${unit}</text></g>` +
    `<rect id="interval-highlight" y="${TOP}" height="${BOTTOM - TOP}" fill="#baf28a" opacity=".22" visibility="hidden"/>` +
    `<rect id="zoom-selection" y="${TOP}" height="${BOTTOM - TOP}" fill="#7dcfff" opacity=".18" stroke="#7dcfff" stroke-opacity=".6" visibility="hidden"/>` +
    `<g clip-path="url(#plot-clip)">${fill}${avgLine}${paths}${markers}</g></svg>` +
    `<div id="tooltip" role="tooltip" hidden><strong id="tooltip-range"></strong><div id="tooltip-rates"></div></div>`;

  const svg = $('chart').querySelector('svg');
  let activeIndex = -1;
  let dragStart = null;

  const showPoint = (point, anchor) => {
    const bounds = intervalBounds(point, chartData);
    const clipStart = Math.max(start, bounds.start);
    const clipEnd = Math.min(end, bounds.end);
    const highlight = $('interval-highlight');
    highlight.setAttribute('x', x(clipStart));
    highlight.setAttribute('width', Math.max(2, x(clipEnd) - x(clipStart)));
    highlight.setAttribute('visibility', 'visible');

    const partial = point.complete === false ? ' (partial second)' : '';
    $('tooltip-range').textContent =
      `${formatNumber(bounds.start, 3)}–${formatNumber(bounds.end, 3)} s${partial}`;
    $('tooltip-rates').textContent = compare
      ? `V ${formatNumber(point.video_bitrate_mbps, 3)} · A ${formatNumber(point.audio_bitrate_mbps, 3)} · Σ ${formatNumber(point.bitrate_mbps, 3)} Mbps`
      : `${formatNumber(point.bitrate_mbps * scale, 3)} ${unit}`;
    positionTooltip($('chart'), $('tooltip'), anchor);
  };

  const toSvgPoint = (event) => {
    const ctm = svg.getScreenCTM();
    if (!ctm) return null;
    return new DOMPoint(event.clientX, event.clientY).matrixTransform(ctm.inverse());
  };

  const showTooltip = (event) => {
    if (dragStart) {
      updateBrush(event);
      return;
    }
    // Use the hovered dot if there is one, otherwise the interval under the pointer.
    const marker = event.target.closest('[data-interval-start]');
    let time;
    if (marker) {
      time = Number(marker.dataset.intervalStart);
    } else {
      const svgPoint = toSvgPoint(event);
      if (!svgPoint) return;
      if (svgPoint.x < left || svgPoint.x > right || svgPoint.y < TOP || svgPoint.y > BOTTOM) {
        if (event.type === 'pointermove') hideTooltip();
        return;
      }
      time = start + ((svgPoint.x - left) / (right - left)) * (end - start);
    }
    const point = intervalAtTime(points, time);
    activeIndex = points.indexOf(point);
    showPoint(point, { clientX: event.clientX, clientY: event.clientY });
  };

  const updateBrush = (event) => {
    const svgPoint = toSvgPoint(event);
    if (!svgPoint) return;
    const clampedX = Math.max(left, Math.min(right, svgPoint.x));
    const delta = Math.abs(clampedX - dragStart.svgX);
    if (delta < MIN_ZOOM_PX) return;
    dragStart.dragging = true;
    hideTooltip();
    const box = $('zoom-selection');
    box.setAttribute('x', Math.min(dragStart.svgX, clampedX));
    box.setAttribute('width', delta);
    box.setAttribute('visibility', 'visible');
  };

  svg.addEventListener('pointermove', showTooltip);
  svg.addEventListener('pointerdown', (event) => {
    // Mouse drag zooms; touch taps stay dedicated to sticky tooltips and page scrolling.
    if (event.pointerType !== 'touch' && event.button === 0 && onZoom) {
      const svgPoint = toSvgPoint(event);
      if (
        svgPoint &&
        svgPoint.x >= left &&
        svgPoint.x <= right &&
        svgPoint.y >= TOP &&
        svgPoint.y <= BOTTOM
      ) {
        dragStart = { svgX: svgPoint.x, dragging: false };
      }
    }
    showTooltip(event);
  });
  svg.addEventListener('pointerup', (event) => {
    if (!dragStart) return;
    const wasDragging = dragStart.dragging;
    const startX = dragStart.svgX;
    dragStart = null;
    $('zoom-selection')?.setAttribute('visibility', 'hidden');
    if (!wasDragging || !onZoom) return;
    const svgPoint = toSvgPoint(event);
    if (!svgPoint) return;
    const endX = Math.max(left, Math.min(right, svgPoint.x));
    const t0 = start + ((Math.min(startX, endX) - left) / (right - left)) * (end - start);
    const t1 = start + ((Math.max(startX, endX) - left) / (right - left)) * (end - start);
    if (t1 - t0 > 1e-4) onZoom({ start: t0, end: t1 });
  });
  // A finger has no hover state, so keep a tapped interval visible after the touch ends.
  svg.addEventListener('pointerleave', (event) => {
    if (dragStart) {
      dragStart = null;
      $('zoom-selection')?.setAttribute('visibility', 'hidden');
    }
    if (event.pointerType !== 'touch') hideTooltip();
  });
  svg.addEventListener('pointercancel', () => {
    dragStart = null;
    $('zoom-selection')?.setAttribute('visibility', 'hidden');
    hideTooltip();
  });
  svg.addEventListener('dblclick', () => {
    if (zoom && onZoom) onZoom(null);
  });

  // Keyboard navigation: arrow keys step through visible intervals.
  svg.addEventListener('keydown', (event) => {
    if (!points.length) return;
    if (event.key === 'Escape') {
      hideTooltip();
      return;
    }
    let next = activeIndex;
    if (event.key === 'ArrowRight') next = Math.min(points.length - 1, activeIndex + 1);
    else if (event.key === 'ArrowLeft') next = activeIndex <= 0 ? 0 : activeIndex - 1;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = points.length - 1;
    else return;
    event.preventDefault();
    activeIndex = next;
    spotlightPoint(points[next]);
  });

  const spotlightPoint = (point) => {
    const bounds = intervalBounds(point, chartData);
    const midX = x((Math.max(start, bounds.start) + Math.min(end, bounds.end)) / 2);
    const ptY = y(point[main.key]);
    const ctm = svg.getScreenCTM();
    if (!ctm) return;
    const screen = new DOMPoint(midX, ptY).matrixTransform(ctm);
    showPoint(point, { clientX: screen.x, clientY: screen.y });
  };

  activeSpotlight = (time) => {
    const point = intervalAtTime(points, time);
    if (!point) return;
    activeIndex = points.indexOf(point);
    spotlightPoint(point);
  };
}

/** Highlights the interval containing `time` on the active main chart. */
export function highlightInterval(time) {
  if (activeSpotlight) activeSpotlight(time);
}

/** Clears the active spotlight handler when the chart is reset. */
export function clearChartState() {
  activeSpotlight = null;
}

export function hideTooltip() {
  $('interval-highlight')?.setAttribute('visibility', 'hidden');
  if ($('tooltip')) $('tooltip').hidden = true;
  for (const id of ['tooltip-range', 'tooltip-rates']) {
    if ($(id)) $(id).textContent = '';
  }
}

/**
 * Produces a self-contained SVG string for download, stripping transient hover/zoom overlays
 * and embedding a title and series key inside the graphic.
 */
export function serializeChartSvg(result, { compare }) {
  const live = $('chart').querySelector('svg');
  if (!live) return '';
  const clone = live.cloneNode(true);
  clone.removeAttribute('tabindex');
  clone.querySelector('#interval-highlight')?.remove();
  clone.querySelector('#zoom-selection')?.remove();

  const viewBox = live.viewBox.baseVal;
  const width = viewBox.width;
  const headerHeight = 36;
  clone.setAttribute('viewBox', `0 ${-headerHeight} ${width} ${viewBox.height + headerHeight}`);

  const ns = 'http://www.w3.org/2000/svg';
  const bg = document.createElementNS(ns, 'rect');
  bg.setAttribute('x', '0');
  bg.setAttribute('y', String(-headerHeight));
  bg.setAttribute('width', String(width));
  bg.setAttribute('height', String(headerHeight));
  bg.setAttribute('fill', '#142022');
  clone.prepend(bg);

  const header = document.createElementNS(ns, 'g');
  header.setAttribute('font-family', 'system-ui,sans-serif');
  header.setAttribute('font-size', '12');

  const title = document.createElementNS(ns, 'text');
  title.setAttribute('x', '16');
  title.setAttribute('y', '-13');
  title.setAttribute('fill', '#dce5e3');
  title.setAttribute('font-weight', '600');
  const modeLabel = result.mode === 'gop' ? 'GOP bitrate' : 'Bitrate over time';
  title.textContent = `${result.filename} · ${modeLabel} (${result.timestamp})`;
  header.append(title);

  if (compare && canCompare(result)) {
    let offsetX = width - 16;
    for (const series of [...COMPARISON_SERIES].reverse()) {
      const item = document.createElementNS(ns, 'text');
      item.setAttribute('x', String(offsetX));
      item.setAttribute('y', '-13');
      item.setAttribute('text-anchor', 'end');
      item.setAttribute('fill', series.color);
      item.textContent = `━ ${series.label}`;
      header.append(item);
      offsetX -= series.label.length * 7.5 + 28;
    }
  }
  clone.append(header);
  return new XMLSerializer().serializeToString(clone);
}

/** Renders a compact bitrate interval chart for HLS / DASH segment results. */
export function drawSegmentChart(container, segmentResult) {
  const points = segmentResult.points;
  if (!points.length) {
    container.replaceChildren();
    return;
  }
  const timeline = { first_timestamp: 0, end_timestamp: segmentResult.duration_seconds };
  const width = Math.max(320, container.clientWidth - 16);
  const right = width - RIGHT_PADDING;
  const chartHeight = 220;
  const bottom = 178;
  const yAxis = bitrateAxis(segmentResult.peak_mbps);
  const left = leftMargin(yAxis.ticks);
  const start = 0;
  const end = Math.max(1e-6, segmentResult.duration_seconds);
  const x = (time) => left + ((time - start) / (end - start)) * (right - left);
  const y = (bitrate) => bottom - (bitrate / yAxis.max) * (bottom - TOP);

  const sampled = samplePoints(points, 'bitrate_mbps');
  const fill = mergedFillPath(sampled, 'bitrate_mbps', timeline, x, y, bottom);
  const d = intervalPath(
    sampled,
    'bitrate_mbps',
    timeline,
    (time) => x(time).toFixed(2),
    (bitrate) => y(bitrate).toFixed(2),
  );
  const meanY = y(segmentResult.average_mbps);

  container.innerHTML =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${chartHeight}" role="img" aria-label="Segment bitrate over time in Mbps">` +
    `<rect width="${width}" height="${chartHeight}" fill="#142022"/>` +
    `<g font-family="system-ui,sans-serif" font-size="11" fill="#91a69c">${axes(left, right, start, end, yAxis, x, y, 1, bottom)}<text x="${left}" y="13">Mbps</text></g>` +
    `<rect class="seg-highlight" y="${TOP}" height="${bottom - TOP}" fill="#baf28a" opacity=".22" visibility="hidden"/>` +
    `${fill}` +
    `<line x1="${left}" y1="${meanY.toFixed(2)}" x2="${right}" y2="${meanY.toFixed(2)}" stroke="#baf28a" stroke-opacity=".45" stroke-dasharray="4 4"/>` +
    `<path d="${d}" fill="none" stroke="#baf28a" stroke-width="2" stroke-linejoin="round"/>` +
    `</svg>` +
    `<div class="seg-tooltip" role="tooltip" hidden><strong></strong><div></div></div>`;

  const svg = container.querySelector('svg');
  const tooltip = container.querySelector('.seg-tooltip');
  const highlight = container.querySelector('.seg-highlight');

  const hide = () => {
    highlight.setAttribute('visibility', 'hidden');
    tooltip.hidden = true;
  };
  const show = (event) => {
    const ctm = svg.getScreenCTM();
    if (!ctm) return;
    const svgPoint = new DOMPoint(event.clientX, event.clientY).matrixTransform(ctm.inverse());
    if (svgPoint.x < left || svgPoint.x > right || svgPoint.y < TOP || svgPoint.y > bottom) {
      hide();
      return;
    }
    const time = start + ((svgPoint.x - left) / (right - left)) * (end - start);
    const point = intervalAtTime(points, time);
    highlight.setAttribute('x', x(point.time));
    highlight.setAttribute('width', Math.max(2, x(point.time + point.duration) - x(point.time)));
    highlight.setAttribute('visibility', 'visible');
    tooltip.querySelector('strong').textContent = `#${point.segment} · ${point.path}`;
    tooltip.querySelector('div').textContent =
      `${formatNumber(point.bitrate_mbps, 3)} Mbps · ${formatNumber(point.duration, 3)} s`;
    positionTooltip(container, tooltip, { clientX: event.clientX, clientY: event.clientY });
  };
  svg.addEventListener('pointermove', show);
  svg.addEventListener('pointerdown', show);
  svg.addEventListener('pointerleave', (event) => {
    if (event.pointerType !== 'touch') hide();
  });
  svg.addEventListener('pointercancel', hide);
}

/** Combines all shaded interval bars into a single SVG path to keep the DOM lightweight. */
function mergedFillPath(points, key, timeline, x, y, bottom = BOTTOM) {
  if (!points.length) return '';
  const d = points
    .map((point) => {
      const bounds = intervalBounds(point, timeline);
      return `M${x(bounds.start).toFixed(2)},${bottom} V${y(point[key]).toFixed(2)} H${x(bounds.end).toFixed(2)} V${bottom} Z`;
    })
    .join(' ');
  return `<path data-interval-fill d="${d}" fill="#baf28a" opacity=".12"/>`;
}

function formatTick(value) {
  const rounded = Number(value.toFixed(3)) || 0;
  return rounded.toLocaleString(undefined, { maximumFractionDigits: 3 });
}

function leftMargin(ticks) {
  const longest = Math.max(...ticks.map((tick) => formatTick(tick).length));
  return Math.max(MIN_LEFT, Math.ceil(longest * 7.2 + 20));
}

/** Sets the legend, caption and comparison note that describe the chart. */
function updateLabels(result, compare, points, unit, zoomed) {
  const streamType = result.stream.type === 'combined' ? 'Video + audio' : result.stream.type;
  $('legend').textContent = compare ? 'Video + audio comparison · Mbps' : `${streamType} · ${unit}`;

  const partialNote = result.include_partial
    ? ' · partial-second rates still use a 1 s divisor'
    : '';
  const compareNote = compare ? ' · combined comparison timeline' : '';
  const zoomNote = zoomed ? ' · zoomed (double-click to reset)' : ' · drag to zoom';
  $('chart-caption').textContent =
    `${result.timestamp} timestamps · ${points.length.toLocaleString()} intervals · ` +
    `horizontal segments span intervals; dots mark interval ends${partialNote}${compareNote}${zoomNote}`;

  $('comparison-key').hidden = !compare;
  $('compare-note').textContent = comparisonNote(result, compare);
}

function comparisonNote(result, compare) {
  if (compare) {
    const tracks = (result.comparison_data || result).selected_streams || [];
    const names = tracks.map((track) => `#${track.index} ${track.type} (${track.codec})`);
    return `Comparing ${names.join(' + ')}. Cards and analysis details describe the selected stream(s); the overlay uses the combined timeline.`;
  }
  if (canCompare(result)) {
    return 'Compare the selected track with its default video/audio counterpart; no additional scan is needed.';
  }
  if (result.mode === 'gop') return 'Comparison requires per-second analysis.';
  return result.comparison_unavailable || 'Comparison requires both a video and an audio track.';
}

/** Horizontal grid lines with round bitrate labels, and ticks at round times along the bottom. */
function axes(left, right, start, end, yAxis, x, y, scale, bottom = BOTTOM) {
  let svg = '';
  for (const tick of yAxis.ticks) {
    const lineY = y(tick / scale);
    svg += `<line x1="${left}" y1="${lineY.toFixed(2)}" x2="${right}" y2="${lineY.toFixed(2)}" stroke="#2b3c3b"/>`;
    svg += `<text x="${left - 11}" y="${(lineY + 4).toFixed(2)}" text-anchor="end">${formatTick(tick)}</text>`;
  }
  for (const tick of timeAxis(start, end)) {
    const tickX = x(tick.time).toFixed(2);
    // A label at the right edge is right-aligned so it is not cut off.
    const anchor = x(tick.time) > right - 25 ? 'end' : 'middle';
    svg += `<line x1="${tickX}" y1="${bottom}" x2="${tickX}" y2="${bottom + 6}" stroke="#2b3c3b"/>`;
    svg += `<text x="${tickX}" y="${bottom + 24}" text-anchor="${anchor}">${tick.label}</text>`;
  }
  return svg;
}

/**
 * Thins points for drawing. Each group keeps its first, last, lowest and highest point, so peaks
 * survive. Each line is sampled separately, so small audio peaks are not lost behind video.
 */
function samplePoints(points, key) {
  const sampled = [];
  const groupSize = Math.max(1, Math.ceil(points.length / MAX_GROUPS));
  for (let i = 0; i < points.length; i += groupSize) {
    const group = points.slice(i, i + groupSize);
    const lowest = group.reduce((a, b) => (a[key] < b[key] ? a : b));
    const highest = group.reduce((a, b) => (a[key] > b[key] ? a : b));
    const kept = new Set([group[0], lowest, highest, group.at(-1)]);
    sampled.push(...[...kept].sort((a, b) => a.time - b.time));
  }
  return sampled;
}

/** Places a tooltip near the pointer, flipping sides to stay inside its container. */
function positionTooltip(container, tooltip, anchor) {
  const area = container.getBoundingClientRect();
  tooltip.hidden = false;
  const pointerX = anchor.clientX - area.left;
  const pointerY = anchor.clientY - area.top;
  const width = tooltip.offsetWidth;
  const height = tooltip.offsetHeight;
  const preferredX =
    pointerX + 14 + width <= area.width - 8 ? pointerX + 14 : pointerX - width - 14;
  const preferredY = pointerY - height - 18 >= 8 ? pointerY - height - 18 : pointerY + 18;
  tooltip.style.left = `${Math.max(8, Math.min(area.width - width - 8, preferredX))}px`;
  tooltip.style.top = `${Math.max(8, Math.min(area.height - height - 8, preferredY))}px`;
}
