/** The "HLS / DASH segment analysis" panel. */
import { drawSegmentChart } from './chart.js';
import { analyzeSegments, localPath, parseDash, parseHls } from './segments.js';
import { $, downloadFile, formatNumber, tableRow } from './ui.js';

const MAX_MANIFEST_BYTES = 5 * 1024 * 1024;
// The segment limit, plus room for manifests and initialization files.
const MAX_FILES = 100_100;
const MAX_TABLE_ROWS = 500;

let files = [];
let representations = [];
let segmentResult = null;
let segmentChartWidth = 0;
// Increases whenever the selection changes, so a slow manifest read can tell it is stale.
let generation = 0;

function showStatus(message, { error = false } = {}) {
  $('segment-status').textContent = message;
  $('segment-status').classList.toggle('error', error);
}

function clearSegmentResult(message, { error = true } = {}) {
  showStatus(message, { error });
  $('segment-output').hidden = true;
  $('segment-chart').replaceChildren();
  $('segment-export').disabled = true;
  segmentResult = null;
  window.dispatchEvent(new CustomEvent('segment-clear'));
}

function onFilesSelected(event) {
  ++generation;
  files = [...event.target.files];
  representations = [];
  clearSegmentResult('Select a manifest.', { error: false });
  $('segment-manifest').replaceChildren();
  $('segment-representation').replaceChildren();
  if (files.length > MAX_FILES) {
    clearSegmentResult('Select a package with at most 100,100 files.');
    return;
  }
  const manifests = files.filter((file) => /\.(m3u8|mpd)$/i.test(file.name));
  $('segment-manifest').replaceChildren(
    ...manifests.map((file) => new Option(localPath(file), localPath(file))),
  );
  if (!manifests.length) {
    clearSegmentResult(
      'Include an HLS media playlist (.m3u8) or static DASH manifest (.mpd) with its segment files.',
    );
    return;
  }
  void loadManifest();
}

async function loadManifest() {
  const version = ++generation;
  clearSegmentResult('Reading manifest…', { error: false });
  $('segment-representation').replaceChildren();
  try {
    const file = files.find((f) => localPath(f) === $('segment-manifest').value);
    if (!file) return;
    if (file.size > MAX_MANIFEST_BYTES) throw new Error('Manifest exceeds the 5 MiB limit.');
    const text = await file.text();
    if (version !== generation) return;
    representations = /\.m3u8$/i.test(file.name) ? parseHls(text) : parseDash(text);
    $('segment-representation').replaceChildren(
      ...representations.map((representation, i) => new Option(representation.label, String(i))),
    );
    calculate();
  } catch (error) {
    if (version === generation) clearSegmentResult(error.message);
  }
}

function calculate() {
  try {
    const representation = representations[Number($('segment-representation').value)];
    if (!representation) return;
    segmentResult = analyzeSegments(representation, files, $('segment-manifest').value);
    $('segment-output').hidden = false;
    showResult(segmentResult);
    // Lets the bandwidth panel offer this result as a source.
    window.dispatchEvent(new CustomEvent('segment-result', { detail: segmentResult }));
    $('segment-export').disabled = false;
  } catch (error) {
    clearSegmentResult(error.message);
  }
}

function showResult(r) {
  $('segment-summary').textContent =
    `${r.points.length} segments · ${formatNumber(r.duration_seconds, 3)} s · ` +
    `${formatNumber(r.average_mbps, 3)} Mbps average · ${formatNumber(r.peak_mbps, 3)} Mbps peak · ` +
    `${r.initialization_bytes.toLocaleString()} initialization bytes (separate)`;
  drawSegmentChart($('segment-chart'), r);
  $('segment-rows').replaceChildren(
    ...r.points
      .slice(0, MAX_TABLE_ROWS)
      .map((point) =>
        tableRow([
          point.segment,
          point.path,
          formatNumber(point.duration, 3),
          point.bytes.toLocaleString(),
          formatNumber(point.bitrate_mbps, 3),
        ]),
      ),
  );
  showStatus(
    r.points.length > MAX_TABLE_ROWS
      ? 'Showing the first 500 segments. CSV includes all segments.'
      : 'All segments shown.',
  );
}

function exportCsv() {
  if (!segmentResult) return;
  // Paths can contain commas or quotes.
  const quote = (value) => '"' + String(value).replaceAll('"', '""') + '"';
  const header = 'segment,path,time_seconds,duration_seconds,bytes,bitrate_mbps';
  const rows = segmentResult.points.map((point) =>
    [
      point.segment,
      quote(point.path),
      point.time,
      point.duration,
      point.bytes,
      point.bitrate_mbps,
    ].join(','),
  );
  downloadFile([header, ...rows].join('\n'), 'text/csv', 'segment-bitrates.csv');
}

new ResizeObserver(([entry]) => {
  const width = entry.contentRect.width;
  if (!segmentResult || width <= 0 || width === segmentChartWidth) return;
  segmentChartWidth = width;
  drawSegmentChart($('segment-chart'), segmentResult);
}).observe($('segment-chart'));

$('segment-files').addEventListener('change', onFilesSelected);
$('segment-folder').addEventListener('change', onFilesSelected);
$('segment-manifest').addEventListener('change', () => void loadManifest());
$('segment-representation').addEventListener('change', calculate);
$('segment-export').addEventListener('click', exportCsv);
