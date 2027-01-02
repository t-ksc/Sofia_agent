export function isSearchTask(task: string): boolean {
  return /\b(search|google|bing|duckduckgo|yahoo|brave|weather|forecast)\b/i.test(task) ||
    /(ค้นหา|อากาศ|พยากรณ์|เสิร์ช)/u.test(task);
}

export function isWeatherTask(task: string): boolean {
  return /\b(weather|forecast|temperature)\b/i.test(task) || /(อากาศ|พยากรณ์|อุณหภูมิ)/u.test(task);
}

export function extractSearchQuery(task: string): string {
  const cleaned = task
    .replace(/^(please\s+)?(open|go to|visit)\s+(google|bing|duckduckgo)\s+(and\s+)?/i, "")
    .replace(/^(ช่วย)?(เปิด\s*)?(google|กูเกิล)\s*(แล้ว)?\s*/iu, "")
    .replace(/^(search|ค้นหา|เสิร์ช)\s*(for\s+)?/i, "")
    .trim();
  return cleaned || task.trim();
}

function encode(query: string): string {
  return encodeURIComponent(query);
}

/** Alternate sources tried after the user's requested engine is blocked. Never retries Google. */
export function fallbackSearchUrls(task: string): string[] {
  const query = extractSearchQuery(task);
  const q = encode(query);
  const urls = [
    "https://html.duckduckgo.com/html/?q=" + q,
    "https://www.bing.com/search?q=" + q,
    "https://search.brave.com/search?q=" + q,
    "https://search.yahoo.com/search?p=" + q,
  ];
  if (isWeatherTask(task)) {
    const place = encode(query.replace(/\b(weather|forecast|temperature|อากาศ|พยากรณ์|อุณหภูมิ)\b/gi, "").trim() || query);
    urls.push(
      "https://www.tmd.go.th/en",
      "https://open-meteo.com/",
      "https://weather.com/search?q=" + place,
      "https://www.accuweather.com/en/search-locations?query=" + place,
      "https://www.windy.com/",
    );
  }
  return urls;
}

export function allBlockedAnswer(task: string, tried: readonly string[]): string {
  const thai = /[\u0E00-\u0E7F]/u.test(task);
  const sources = tried.slice(0, 8).join(", ");
  return thai
    ? "ไม่สามารถอ่านผลได้ เพราะเว็บแสดงหน้าตรวจสอบบอทหรือแคปต์ชา และไม่ได้พยายามแก้หรือข้ามแคปต์ชา ลองแล้ว: " + sources
    : "I could not read the results because the sites showed a bot-check or CAPTCHA page. I did not try to solve or bypass the CAPTCHA. Tried: " + sources;
}
