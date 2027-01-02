import assert from "node:assert/strict";
import test from "node:test";
import { deflateSync } from "node:zlib";
import { readFileSync, readdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compactEvidenceText, compactEvidenceValue, EVIDENCE_MAX_CHARS } from "./evidence-compact.js";
import { isBlankPng, decodePng } from "../browser/png-blank.js";
import { BrowserScreenshotStore } from "../browser/screenshot-store.js";
import { fenceUntrustedOutput } from "../security/untrusted.js";

const OPEN_METEO = JSON.stringify({
  latitude: 12.68,
  longitude: 101.27,
  current_units: { temperature_2m: "°C", weather_code: "wmo code", cloud_cover: "%", wind_speed_10m: "km/h" },
  current: { time: "2027-01-02T16:00", temperature_2m: 32.4, weather_code: 3, cloud_cover: 45, wind_speed_10m: 6.7 },
  hourly: {
    time: Array.from({ length: 48 }, (_, index) => "2027-01-02T" + String(index % 24).padStart(2, "0") + ":00"),
    precipitation_probability: Array.from({ length: 48 }, (_, index) => index % 30),
  },
  daily_units: { precipitation_probability_max: "%" },
  daily: { time: ["2027-01-02", "2027-01-03"], precipitation_probability_max: [35, 20], wind_speed_10m_max: [14.8, 18] },
});

test("browser page state keeps full JSON API text instead of a 1,500-char head-cut", () => {
  const source = readFileSync(new URL("../../src/browser/runtime.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /innerText\("body"\)\)\.slice\(0, 1_500\)/);
  const tools = readFileSync(new URL("../../src/browser/tools.ts", import.meta.url), "utf8");
  assert.doesNotMatch(tools, /slice\(0, 50_000\)/);
});

test("Open-Meteo JSON observations keep wind, cloud and precipitation values through the preview chain", () => {
  assert.ok(OPEN_METEO.length > 1_200);
  const pageText = compactEvidenceText(OPEN_METEO);
  const data = { pageId: "page-1", url: "https://api.open-meteo.com/v1/forecast?latitude=12.68&longitude=101.27", title: "", content: pageText.text };
  const preview = compactEvidenceValue(data);
  assert.equal(preview.truncated, false);
  const fenced = fenceUntrustedOutput("browser.goto", preview.text).text;
  const outer = JSON.parse(preview.text) as { content: string };
  const parsed = JSON.parse(outer.content) as typeof data extends never ? never : {
    current: { wind_speed_10m: number; cloud_cover: number; weather_code: number };
    daily: { precipitation_probability_max: number[] };
  };
  assert.equal(parsed.current.wind_speed_10m, 6.7);
  assert.equal(parsed.current.cloud_cover, 45);
  assert.equal(parsed.current.weather_code, 3);
  assert.deepEqual(parsed.daily.precipitation_probability_max, [35, 20]);
  assert.ok(fenced.includes("precipitation_probability_max"));
});

test("oversized JSON compaction keeps every key and reports omitted array items", () => {
  const document = {
    meta: { source: "api" },
    series: Array.from({ length: 400_000 }, (_, index) => index),
    tail_field: "kept",
  };
  const compacted = compactEvidenceValue(document);
  assert.equal(compacted.truncated, true);
  assert.ok(compacted.text.length <= EVIDENCE_MAX_CHARS);
  const parsed = JSON.parse(compacted.text) as { meta: { source: string }; series: unknown[]; tail_field: string };
  assert.equal(parsed.meta.source, "api");
  assert.equal(parsed.tail_field, "kept");
  assert.equal(parsed.series[0], 0);
  assert.equal(parsed.series.at(-1), 399_999);
});

test("oversized HTML drops script and style boilerplate but keeps the end of the page", () => {
  const html = "<html><head><style>" + ".x{color:red}".repeat(20_000) + "</style><script>" + "var a=1;".repeat(20_000) + "</script></head><body><h1>หัวข้อ</h1>"
    + "<p>เนื้อหากลาง</p>".repeat(30_000) + "<p>ค่ารายวัน precipitation_probability_max 35%</p></body></html>";
  const compacted = compactEvidenceText(html);
  assert.ok(compacted.text.length <= EVIDENCE_MAX_CHARS);
  assert.doesNotMatch(compacted.text, /color:red/);
  assert.match(compacted.text, /หัวข้อ/);
  assert.match(compacted.text, /precipitation_probability_max 35%/);
});

function crc32(buffer: Buffer): number {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function makePng(width: number, height: number, paint: (x: number, y: number) => [number, number, number]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 3);
    // Use Sub filter on odd rows to exercise unfiltering.
    const filter = y % 2;
    row[0] = filter;
    let previous: [number, number, number] = [0, 0, 0];
    for (let x = 0; x < width; x += 1) {
      const pixel = paint(x, y);
      for (let c = 0; c < 3; c += 1) {
        const value = pixel[c]!;
        row[1 + x * 3 + c] = filter === 1 ? (value - previous[c]!) & 0xff : value;
      }
      previous = pixel;
    }
    rows.push(row);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("blank PNG detection flags flat white captures and keeps pages with content", () => {
  const white = makePng(64, 48, () => [255, 255, 255]);
  const decoded = decodePng(white);
  assert.equal(decoded?.width, 64);
  assert.equal(isBlankPng(white), true);
  const withText = makePng(64, 48, (x, y) => (y > 10 && y < 20 && x % 5 < 2 ? [0, 0, 0] : [255, 255, 255]));
  assert.equal(isBlankPng(withText), false);
  assert.equal(isBlankPng(Buffer.from("not a png")), false);
});

test("screenshot store restores captures across instances when configured with persistent storage", () => {
  const directory = mkdtempSync(join(tmpdir(), "sofia-screenshots-"));
  try {
    const content = makePng(40, 30, (x) => (x < 10 ? [10, 10, 10] : [255, 255, 255]));
    const first = new BrowserScreenshotStore(8 * 1024 * 1024, directory);
    assert.ok(first.captureFromToolResult("run-persist", "user-a", { imageBase64: content.toString("base64") }));
    const restarted = new BrowserScreenshotStore(8 * 1024 * 1024, directory);
    assert.equal(restarted.peekAll("run-persist", "user-a").length, 1);
    assert.equal(restarted.peekAll("run-persist", "user-b").length, 0);
    assert.deepEqual(restarted.peek("run-persist", "user-a")?.bytes, content);
    restarted.clear("run-persist");
    assert.equal(new BrowserScreenshotStore(8 * 1024 * 1024, directory).peekAll("run-persist").length, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("consuming one principal's screenshots preserves another principal's captures", () => {
  const directory = mkdtempSync(join(tmpdir(), "sofia-screenshot-principals-"));
  try {
    const contentBytes = makePng(40, 30, (x) => (x < 10 ? [10, 10, 10] : [255, 255, 255]));
    const store = new BrowserScreenshotStore(8 * 1024 * 1024, directory);
    assert.ok(store.captureFromToolResult("shared-run", "user-a", { imageBase64: contentBytes.toString("base64") }));
    assert.ok(store.captureFromToolResult("shared-run", "user-b", { imageBase64: contentBytes.toString("base64") }));

    assert.equal(store.takeAll("shared-run", "user-a").length, 1);
    assert.equal(readdirSync(directory).filter((name) => name.endsWith(".png")).length, 1);
    const restarted = new BrowserScreenshotStore(8 * 1024 * 1024, directory);
    assert.equal(restarted.peekAll("shared-run", "user-a").length, 0);
    assert.equal(restarted.peekAll("shared-run", "user-b").length, 1);
    assert.equal(restarted.takeAll("shared-run", "user-b").length, 1);
    assert.equal(readdirSync(directory).filter((name) => name.endsWith(".png")).length, 0);
    assert.equal(new BrowserScreenshotStore(8 * 1024 * 1024, directory).peekAll("shared-run").length, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("screenshot store never keeps a blank screenshot for delivery", () => {
  const store = new BrowserScreenshotStore();
  const white = makePng(40, 30, () => [255, 255, 255]);
  assert.equal(store.captureFromToolResult("run-blank", undefined, { imageBase64: white.toString("base64") }), undefined);
  assert.equal(store.peekAll("run-blank").length, 0);
  const content = makePng(40, 30, (x) => (x < 10 ? [10, 10, 10] : [255, 255, 255]));
  assert.ok(store.captureFromToolResult("run-content", undefined, { imageBase64: content.toString("base64") }));
  assert.equal(store.peekAll("run-content").length, 1);
});
