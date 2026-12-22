/** Main page: choosing a file and stream, running the probe worker, and showing the result. */
import {
  canCompare,
  clearChartState,
  drawChart,
  hideTooltip,
  highlightInterval,
  serializeChartSvg,
} from './chart.js';
import { clearFileInfo, moveFileInfoBelowEstimate, showFileInfo } from './file-info.js';
import { $, definitionItems, downloadFile, formatBytes, formatNumber, tableRow } from './ui.js';

const WORKER_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_TABLE_ROWS = 500;
const results = document.querySelector('.results');

// Read once from the page so the markup stays the only copy of these texts.
const ANALYZE_LABEL = $('analyze').innerHTML;
const SECONDS_HINT = $('partial-hint').textContent;
const EMPTY_CHART_HTML = $('chart').innerHTML;
const DEFAULT_COMPARE_NOTE = $('compare-note').textContent;
const DEFAULT_LEGEND = $('legend').textContent;
const DEFAULT_CAPTION = $('chart-caption').textContent;
const DEFAULT_DETAIL_TEXT = $('detail-text').textContent;
const DEFAULT_AVERAGE_NOTE = $('average-note').textContent;
const DEFAULT_PEAK_NOTE = $('peak-note').textContent;
const DEFAULT_MIN_NOTE = $('minimum-note').textContent;

let result = null; // The latest analysis result.
let fileMetadata = null; // Streams and format of the selected file.
// The selected file's worker. After its first analysis it keeps the scanned packets, so changing
// settings and analysing again skips the scan. Null when there is none.
let worker = null;
let hasScan = false; // Whether the current worker holds cached packets for the selected file.
let running = false; // Whether the worker is handling a request.
let activeTimer = null;
let chartScrollFrame = null;
let chartWidth = 0;
let zoom = null;

// ---------------------------------------------------------------------------------------------
// Settings form
// ---------------------------------------------------------------------------------------------

function streamLabel(stream, includeType = true) {
  const details = [];
  if (stream.language && stream.language.toLowerCase() !== 'und') details.push(stream.language);
  if (stream.title) details.push(stream.title);
  if (stream.type === 'video' && stream.width && stream.height) {
    details.push(`${stream.width}×${stream.height}`);
  }
  if (stream.type === 'audio' && stream.channels > 0) details.push(`${stream.channels} ch`);
  if (stream.default) details.push('default');
  if (stream.attached_picture) details.push('cover art');

  const head = includeType
    ? `#${stream.index} · ${stream.type} · ${stream.codec}`
    : `#${stream.index} · ${stream.codec}`;
  return details.length ? `${head} (${details.join(', ')})` : head;
}

function streamOptions(metadata) {
  const options = [new Option('Auto · first video, otherwise audio', 'auto')];
  const hasVideo =
    !metadata ||
    metadata.streams.some((stream) => stream.type === 'video' && !stream.attached_picture);
  if (hasVideo) options.push(new Option('Combined · default video + audio', 'combined'));
  for (const stream of metadata?.streams || []) {
    options.push(new Option(streamLabel(stream, true), String(stream.index)));
  }
  return options;
}

function setStreamOptions(metadata, value) {
  $('stream').replaceChildren(...streamOptions(metadata));
  $('stream').value = value;
  updateMode();
}

/** Fills the combined-mode track pickers, keeping the current choices unless `reset` is set. */
function populatePairing(metadata, reset = false) {
  for (const type of ['video', 'audio']) {
    const select = $(type + '-track');
    const previous = reset ? 'default' : select.value;
    const tracks = (metadata?.streams || []).filter(
      (stream) => stream.type === type && !stream.attached_picture,
    );
    select.replaceChildren(
      new Option(`Default / first ${type}`, 'default'),
      ...tracks.map((stream) => new Option(streamLabel(stream, false), String(stream.index))),
      ...(type === 'audio' ? [new Option('No audio', 'none')] : []),
    );
    const stillAvailable = [...select.options].some((option) => option.value === previous);
    select.value = stillAvailable ? previous : 'default';
  }
}

/** Enables the controls that make sense for the chosen stream and analysis mode. */
function updateMode() {
  const combined = $('stream').value === 'combined';
  $('pairing').hidden = !combined;
  // Combined analysis only works per second.
  $('mode').querySelector('[value=gop]').disabled = combined;
  if (combined) $('mode').value = 'seconds';

  const gop = $('mode').value === 'gop';
  $('partial').disabled = gop;
  $('partial-hint').textContent = gop
    ? 'GOP boundaries are determined by keyframe packet timestamps.'
    : SECONDS_HINT;
}

function onSettingsChanged() {
  if (hasScan && result) $('cache-note').hidden = false;
}

function analysisRequest(file) {
  return {
    file,
    mode: $('mode').value,
    timestamp: document.querySelector('[name=timestamp]:checked').value,
    stream: $('stream').value,
    timeline: { start: fileMetadata?.container.start_time, duration: fileMetadata?.duration },
    includePartial: $('partial').checked,
    pairing: { video: $('video-track').value, audio: $('audio-track').value },
  };
}

// ---------------------------------------------------------------------------------------------
// Worker lifecycle and status
// ---------------------------------------------------------------------------------------------

/**
 * Sends `request` to the file's worker, starting one if needed. Progress and errors are handled
 * here; every other message is passed to `onMessage`. Messages from replaced workers are ignored.
 */
function runInWorker(request, { onMessage, errorMessage, timeoutMessage }) {
  worker ??= new Worker(new URL('./probe-worker.js', import.meta.url), { type: 'module' });
  const current = worker;
  let lastStage = null;
  current.onmessage = ({ data }) => {
    if (worker !== current) return;
    if (data.type === 'progress') {
      showProgress(data);
      // Announce stage transitions in the polite live region without flooding it every 150 ms.
      if (data.stage !== lastStage) {
        lastStage = data.stage;
        $('message').textContent = data.message;
      }
    } else if (data.type === 'error') {
      fail(data.message, { keepWorker: data.packetsKept });
    } else {
      onMessage(data);
    }
  };
  current.onerror = () => {
    if (worker === current) fail(errorMessage);
  };
  running = true;
  $('settings').disabled = true;
  $('analyze').disabled = true;
  $('cancel').hidden = false;
  current.postMessage(request);
  activeTimer = setTimeout(() => fail(timeoutMessage), WORKER_TIMEOUT_MS);
}

/** Discards the worker, and with it any scanned packets. */
function stopWorker() {
  if (worker) worker.terminate();
  worker = null;
  hasScan = false;
  $('cache-note').hidden = true;
}

/** Ends the current request and resets the form controls. The worker is kept. */
function finish() {
  running = false;
  clearTimeout(activeTimer);
  $('settings').disabled = false;
  $('analyze').disabled = false;
  $('analyze').innerHTML = ANALYZE_LABEL;
  $('cancel').hidden = true;
  $('analysis-progress').hidden = true;
}

/** Shows an error. The worker is discarded unless it reports that its scan is still usable. */
function fail(message, { keepWorker = false } = {}) {
  if (!keepWorker) stopWorker();
  finish();
  setStatus('error', message);
  $('message').className = 'error';
}

function cancel() {
  stopWorker();
  finish();
  setStatus('canceled', 'Analysis canceled. Your file has not left your device.');
}

/** `state` is one of reading, ready, analysing, complete, canceled or error; tests wait on it. */
function setStatus(state, message) {
  $('message').className = '';
  $('message').textContent = message;
  results.dataset.state = state;
}

function showProgress({ message, percent }) {
  $('analysis-progress').hidden = false;
  $('progress-label').textContent = message;
  if (Number.isFinite(percent)) $('progress-bar').value = percent;
  else $('progress-bar').removeAttribute('value');
}

// ---------------------------------------------------------------------------------------------
// Choosing a file: reads its streams so the user can pick one
// ---------------------------------------------------------------------------------------------

/** Resets previous analysis outputs so switching files never leaves stale charts or exports. */
function clearResult() {
  result = null;
  zoom = null;
  clearChartState();
  $('chart').innerHTML = EMPTY_CHART_HTML;
  $('chart-title').textContent = 'Bitrate over time';
  $('reset-zoom').hidden = true;
  $('compare').disabled = true;
  $('compare').checked = false;
  $('comparison-key').hidden = true;
  $('compare-note').textContent = DEFAULT_COMPARE_NOTE;
  $('legend').textContent = DEFAULT_LEGEND;
  $('chart-caption').textContent = DEFAULT_CAPTION;

  for (const id of ['whole-average', 'average', 'peak', 'minimum']) $(id).textContent = '—';
  $('average-note').textContent = DEFAULT_AVERAGE_NOTE;
  $('peak-note').textContent = DEFAULT_PEAK_NOTE;
  $('minimum-note').textContent = DEFAULT_MIN_NOTE;
  setInteractiveCard('peak-card', null);
  setInteractiveCard('minimum-card', null);

  $('detail-text').textContent = DEFAULT_DETAIL_TEXT;
  $('details').replaceChildren();
  $('gop-panel').hidden = true;
  $('gop-summary').textContent = '';
  $('gop-body').replaceChildren();
  $('gop-note').textContent = '';
  for (const id of ['export-svg', 'export-json', 'export-csv']) $(id).disabled = true;
  window.dispatchEvent(new CustomEvent('bitrate-clear'));
}

function onFileChanged() {
  cancelChartScroll();
  if (running) fail('Source changed. Start a new analysis.');
  stopWorker();
  fileMetadata = null;
  $('analysis-progress').hidden = true;
  populatePairing(null, true);
  clearFileInfo();
  clearResult();

  const file = $('file').files[0];
  $('file-name').textContent = file ? file.name : 'Drop a media file here';
  $('file-size').textContent = file
    ? `${formatBytes(file.size)} · ready to inspect`
    : 'or click to browse';
  setStreamOptions(null, 'auto');
  if (!file) return;

  setStatus('reading', 'Reading stream information…');
  showProgress({ message: 'Reading stream information…' });
  try {
    runInWorker(
      { file, metadataOnly: true },
      {
        onMessage: (data) => {
          if (data.type !== 'streams') return;
          fileMetadata = data.metadata;
          showFileInfo(data.metadata, file);
          populatePairing(data.metadata, true);
          setStreamOptions(data.metadata, 'auto');
          // This worker only read metadata and has closed; analysis needs a new one.
          stopWorker();
          finish();
          setStatus('ready', 'Choose a stream, then analyze the media.');
        },
        errorMessage: 'Could not read streams. Check the media file and WASM assets.',
        timeoutMessage: 'Reading streams exceeded five minutes. Try a different file.',
      },
    );
  } catch (error) {
    fail(error.message);
  }
}

function onDropzoneEvent(event) {
  event.preventDefault();
  $('dropzone').classList.toggle('dragover', event.type === 'dragover');
  if (event.type === 'drop' && event.dataTransfer.files.length) {
    // Only the first dropped file is used.
    const transfer = new DataTransfer();
    transfer.items.add(event.dataTransfer.files[0]);
    $('file').files = transfer.files;
    onFileChanged();
  }
}

// ---------------------------------------------------------------------------------------------
// Running an analysis
// ---------------------------------------------------------------------------------------------

function onAnalyze(event) {
  event.preventDefault();
  cancelChartScroll();
  const file = $('file').files[0];
  if (!file) return;
  if (!('Worker' in window) || !('WebAssembly' in window)) {
    fail('This browser needs Web Workers and WebAssembly support.');
    return;
  }

  $('cache-note').hidden = true;
  moveFileInfoBelowEstimate();
  showProgress({ message: 'Starting local analysis…' });
  setStatus('analysing', 'Starting local analysis…');
  const selection = $('stream').value;
  try {
    runInWorker(analysisRequest(file), {
      onMessage: (data) => {
        if (data.type === 'metadata') {
          populatePairing(data.metadata);
          setStreamOptions(data.metadata, selection);
        } else if (data.type === 'result') {
          hasScan = true;
          result = data.result;
          zoom = null;
          showResult(result);
          finish();
          showProgress({ percent: 100, message: 'Analysis complete · 100%' });
          scrollToChart(result);
        }
      },
      errorMessage:
        'The browser could not run FFprobe. Check that the WASM assets are served correctly, or try a smaller file or another browser.',
      timeoutMessage: 'Analysis exceeded five minutes. Try a shorter clip or a faster device.',
    });
    $('analyze').textContent = 'Analyzing locally…';
  } catch (error) {
    fail(error.message);
  }
}

/** Scrolls to the chart once the result has been laid out. */
function scrollToChart(completedResult) {
  cancelChartScroll();
  // Wait two frames so result rendering and progress layout changes finish before measuring.
  chartScrollFrame = requestAnimationFrame(() => {
    chartScrollFrame = requestAnimationFrame(() => {
      chartScrollFrame = null;
      if (running || result !== completedResult) return;
      const chart = document.querySelector('.chart-panel');
      const immediate = window.matchMedia(
        '(max-width: 720px), (pointer: coarse), (prefers-reduced-motion: reduce)',
      ).matches;
      window.scrollTo({
        top: Math.max(0, window.scrollY + chart.getBoundingClientRect().top - 12),
        behavior: immediate ? 'instant' : 'smooth',
      });
    });
  });
}

function cancelChartScroll() {
  if (chartScrollFrame !== null) cancelAnimationFrame(chartScrollFrame);
  chartScrollFrame = null;
}

// ---------------------------------------------------------------------------------------------
// Showing a result
// ---------------------------------------------------------------------------------------------

function showResult(r) {
  results.dataset.state = 'complete';
  showMetrics(r);
  showDetails(r);
  setStreamOptions(r.metadata, r.selection || String(r.stream.index));
  $('message').className = '';
  $('message').textContent = partialSecondsMessage(r);
  showGopTable(r);

  for (const id of ['export-svg', 'export-json', 'export-csv']) $(id).disabled = false;
  $('compare').disabled = !canCompare(r);
  if ($('compare').disabled) $('compare').checked = false;
  redrawChart();
  // Lets the bandwidth panel offer this result as a source.
  window.dispatchEvent(new CustomEvent('bitrate-result', { detail: r }));
}

function showMetrics(r) {
  // Audio-only results are shown in kbps.
  const scale = r.stream.type === 'audio' ? 1000 : 1;
  const unit = scale === 1 ? 'Mbps' : 'kbps';
  showMetric('average', r.bitrate_mbps.mean * scale, unit);
  showMetric('peak', r.bitrate_mbps.max * scale, unit);
  showMetric('minimum', r.bitrate_mbps.min * scale, unit);
  showMetric(
    'whole-average',
    r.overall_bitrate_mbps === null ? null : r.overall_bitrate_mbps * scale,
    unit,
  );

  for (const [id, key] of [
    ['peak', 'max'],
    ['minimum', 'min'],
  ]) {
    const range = r.bitrate_ranges[key];
    const partial = range.partial ? ' (partial second)' : '';
    const ties = range.count > 1 ? ` · first of ${range.count.toLocaleString()} equal values` : '';
    $(id + '-note').textContent =
      `${formatNumber(range.start, 3)}–${formatNumber(range.end, 3)} s${partial}${ties}`;
    setInteractiveCard(id + '-card', range.start);
  }
  const gop = r.mode === 'gop';
  $('chart-title').textContent = gop ? 'GOP bitrate over time' : 'Bitrate over time';
  $('average-note').textContent =
    `${gop ? 'Time-weighted across' : 'Across'} ${r.points.length.toLocaleString()} ${gop ? 'GOPs' : 'second buckets'}`;
}

function setInteractiveCard(id, time) {
  const card = $(id);
  const active = time !== null && Number.isFinite(time);
  card.classList.toggle('interactive', active);
  if (active) {
    card.dataset.intervalTime = String(time);
    card.tabIndex = 0;
    card.title = 'Click to highlight this interval on the chart';
  } else {
    delete card.dataset.intervalTime;
    card.removeAttribute('tabindex');
    card.removeAttribute('title');
  }
}

function showMetric(id, value, unit) {
  $(id).replaceChildren(
    document.createTextNode(value === null ? 'Unavailable' : formatNumber(value, 3)),
    Object.assign(document.createElement('em'), { textContent: unit }),
  );
}

function showDetails(r) {
  $('detail-text').textContent =
    `${r.total_packets.toLocaleString()} valid packets · ${formatBytes(r.total_bytes)} of stream data · ${r.rejected_packets} rejected packets.`;

  const tracks = (r.selected_streams || [r.stream])
    .map((stream) => `#${stream.index} · ${stream.type} / ${stream.codec}`)
    .join(' + ');
  const details = [
    ['Timestamp basis', r.timestamp],
    ['Selected streams', tracks],
    [
      'Observed timestamp range',
      `${formatNumber(r.first_timestamp, 3)} – ${formatNumber(r.last_timestamp, 3)} s`,
    ],
    [
      'Analysis range',
      `${formatNumber(r.analysis_range.start, 3)} – ${formatNumber(r.analysis_range.end, 3)} s`,
    ],
  ];
  if (r.engine) details.push(['Local engine', `FFprobe ${r.engine.ffprobe} · WASM`]);
  if (r.stream.fps) details.push(['Average frame rate', `${formatNumber(r.stream.fps, 3)} FPS`]);
  if (r.mode === 'seconds') details.push(['Seconds without packets', r.seconds_without_packets]);
  $('details').replaceChildren(...definitionItems(details));
}

/** Describes the partial seconds at the start and end of the timeline, if there are any. */
function partialSecondsMessage(r) {
  if (r.mode !== 'seconds' || !r.partial_seconds.length) return '';
  const count = r.partial_seconds.length;
  const ranges = r.partial_seconds
    .map((second) => {
      const start = Math.max(second, r.first_timestamp);
      const end = Math.min(second + 1, r.end_timestamp);
      return `${formatNumber(start, 3)}-${formatNumber(end, 3)} s`;
    })
    .join(', ');
  const treatment = r.include_partial
    ? 'included as raw bits per one-second bucket'
    : 'excluded from the chart and statistics';
  const note = r.include_partial ? ' Edge buckets may be lower.' : '';
  return `${count} partial start/end interval${count === 1 ? '' : 's'} ${treatment}: ${ranges}.${note}`;
}

function showGopTable(r) {
  $('gop-panel').hidden = r.mode !== 'gop';
  if (!r.gop) return;
  const { count, duration_seconds: duration, packets } = r.gop;
  $('gop-summary').textContent =
    `${count} GOPs · duration ${formatNumber(duration.min, 3)}–${formatNumber(duration.max, 3)}s · average ${formatNumber(packets.mean, 1)} packets/GOP`;
  $('gop-body').replaceChildren(
    ...r.points.slice(0, MAX_TABLE_ROWS).map((point, i) => {
      const row = tableRow([
        i + 1,
        formatNumber(point.time, 3),
        formatNumber(point.duration, 3),
        point.packets,
        formatNumber(point.bitrate_mbps, 3),
      ]);
      row.dataset.intervalTime = String(point.time);
      row.tabIndex = 0;
      row.title = 'Click to highlight this GOP on the chart';
      return row;
    }),
  );
  $('gop-note').textContent =
    r.points.length > MAX_TABLE_ROWS
      ? 'Showing the first 500 GOPs. Click a row to highlight it on the chart; exports include all GOPs.'
      : 'Click a row to highlight it on the chart. Exports include all GOPs.';
}

function spotlightChart(time) {
  if (!result || !Number.isFinite(time)) return;
  if (zoom && (time < zoom.start || time > zoom.end)) {
    zoom = null;
    redrawChart();
  }
  highlightInterval(time);
}

function setZoom(range) {
  zoom = range;
  redrawChart();
}

function redrawChart() {
  if (!result) return;
  $('reset-zoom').hidden = !zoom;
  drawChart(result, {
    compare: $('compare').checked,
    filled: $('filled').checked,
    zoom,
    onZoom: setZoom,
  });
}

// ---------------------------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------------------------

function downloadResult(content, type, extension) {
  downloadFile(content, type, `${result.filename}.${result.mode}.${extension}`);
}

function exportCsv() {
  const data = $('compare').checked ? result.comparison_data || result : result;
  const comparisonColumns = data.comparison
    ? ['video_bytes', 'audio_bytes', 'video_bitrate_mbps', 'audio_bitrate_mbps']
    : [];
  const header = [
    'time_seconds',
    'duration_seconds',
    'bytes',
    'packets',
    'bitrate_mbps',
    ...comparisonColumns,
  ];
  const rows = data.points.map((point) => [
    point.time,
    point.duration,
    point.bytes,
    point.packets,
    point.bitrate_mbps,
    ...comparisonColumns.map((key) => point[key]),
  ]);
  const csv = [header, ...rows].map((row) => row.join(',')).join('\n');
  downloadResult(csv, 'text/csv', 'csv');
}

// ---------------------------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------------------------

$('file').addEventListener('change', onFileChanged);
for (const type of ['dragover', 'dragleave', 'drop']) {
  $('dropzone').addEventListener(type, onDropzoneEvent);
}
$('stream').addEventListener('change', updateMode);
$('mode').addEventListener('change', updateMode);
$('settings').addEventListener('change', onSettingsChanged);
$('analysis-form').addEventListener('submit', onAnalyze);
$('cancel').addEventListener('click', cancel);

$('filled').addEventListener('change', redrawChart);
$('compare').addEventListener('change', () => {
  zoom = null;
  redrawChart();
});
$('reset-zoom').addEventListener('click', () => setZoom(null));

for (const id of ['peak-card', 'minimum-card']) {
  const activate = () => {
    const time = Number($(id).dataset.intervalTime);
    if (Number.isFinite(time)) spotlightChart(time);
  };
  $(id).addEventListener('click', activate);
  $(id).addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      activate();
    }
  });
}

$('gop-body').addEventListener('click', (event) => {
  const row = event.target.closest('tr[data-interval-time]');
  if (row) spotlightChart(Number(row.dataset.intervalTime));
});
$('gop-body').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const row = event.target.closest('tr[data-interval-time]');
  if (!row) return;
  event.preventDefault();
  spotlightChart(Number(row.dataset.intervalTime));
});

// Redraw only when the chart's width changes. Mobile browsers resize the window as the address
// bar hides while scrolling, which would otherwise redraw and close a tapped tooltip.
new ResizeObserver(([entry]) => {
  const width = entry.contentRect.width;
  if (width === chartWidth) return;
  chartWidth = width;
  redrawChart();
}).observe($('chart'));
document.addEventListener('pointerdown', (event) => {
  if (!event.target.closest('#chart, #peak-card, #minimum-card, #gop-body')) hideTooltip();
});

$('export-json').addEventListener('click', () =>
  downloadResult(JSON.stringify(result, null, 2), 'application/json', 'json'),
);
$('export-csv').addEventListener('click', exportCsv);
$('export-svg').addEventListener('click', () =>
  downloadResult(
    serializeChartSvg(result, { compare: $('compare').checked }),
    'image/svg+xml',
    'svg',
  ),
);
