const URL_ALIASES = ["url", "href", "link"] as const;
const PAGE_ID_ALIASES = ["pageId", "page_id"] as const;
const SELECTOR_ALIASES = ["selector", "ref"] as const;

function firstString(input: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

/** Copy common model aliases onto the canonical browser tool fields. */
export function normalizeBrowserToolInput(toolName: string, input: Record<string, unknown>): Record<string, unknown> {
  if (!(toolName.startsWith("browser.") || toolName === "browser.navigate")) return input;
  const next = { ...input };
  const pageId = firstString(next, PAGE_ID_ALIASES);
  if (pageId) {
    next.pageId = pageId;
    next.page_id = pageId;
  }
  const url = firstString(next, URL_ALIASES);
  if (url) next.url = url;
  const selector = firstString(next, SELECTOR_ALIASES);
  if (selector && (next.selector === undefined || next.selector === "")) next.selector = selector;
  return next;
}

export const BROWSER_URL_PROPERTIES = {
  url: { type: "string" },
  href: { type: "string" },
  link: { type: "string" },
} as const;

export const BROWSER_PAGE_ID_PROPERTIES = {
  pageId: { type: "string" },
  page_id: { type: "string" },
} as const;

export const BROWSER_SELECTOR_PROPERTIES = {
  selector: { type: "string" },
  ref: { type: "string" },
} as const;
