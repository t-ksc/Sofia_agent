import type { SofiaTool } from "../tools/types.js";
import type { BrowserRuntime } from "./runtime.js";
import type { BrowserProfileSessionManager } from "./profile-sessions.js";

export interface BrowserToolOptions { profileSessions?: BrowserProfileSessionManager; ownerId?: string; allowLogin?: boolean; }

export function createBrowserTools(runtime: BrowserRuntime, registerCleanup?: (cleanup: () => Promise<void>) => void, options: BrowserToolOptions = {}): SofiaTool[] {
  let session: Awaited<ReturnType<BrowserRuntime["launch"]>> | undefined;
  let activeProfileId: string | undefined;
  const pages = new Map<string, Awaited<ReturnType<NonNullable<typeof session>["newPage"]>>>();

  const dispose = async (): Promise<void> => {
    const closing = session;
    const managedProfileSession = activeProfileId !== undefined;
    session = undefined;
    activeProfileId = undefined;
    pages.clear();
    if (closing && !managedProfileSession) await closing.close();
  };
  registerCleanup?.(dispose);

  const page = (id: string) => {
    const value = pages.get(id);
    if (!value) throw new Error("Unknown browser page: " + id);
    return value;
  };

  const readPageId = (input: Record<string, unknown>, tool: string, required: boolean): string | undefined => {
    const pageId = input.pageId ?? input.page_id;
    if (pageId === undefined || pageId === "") {
      if (required) throw new Error(tool + " requires pageId or page_id");
      return undefined;
    }
    if (typeof pageId !== "string" || !pageId) throw new Error(tool + " requires pageId or page_id");
    return pageId;
  };

  const tools: SofiaTool[] = [
    {
      name: "browser.open",
      description: "Launch an isolated browser page. Optionally use this user's saved profileId.",
      inputSchema: { type: "object", properties: { profileId: { type: "string" } }, additionalProperties: false },
      async execute(input) {
        if (typeof input.profileId === "string") {
          if (!options.profileSessions || !options.ownerId) throw new Error("Saved browser profiles are unavailable on this host.");
          if (session && activeProfileId !== input.profileId) await dispose();
          if (!session) {
            session = await options.profileSessions.acquire(options.ownerId, input.profileId);
            activeProfileId = input.profileId;
          }
        } else {
          if (session && activeProfileId) await dispose();
          session ??= await runtime.launch();
        }
        const value = await session.newPage();
        pages.set(value.id, value);
        return { pageId: value.id, url: await value.url() };
      },
    },
    {
      name: "browser.goto",
      description: "Navigate an existing browser page.",
      inputSchema: { type: "object", properties: { pageId: { type: "string" }, page_id: { type: "string" }, url: { type: "string" } }, required: ["url"], additionalProperties: false },
      async execute(input) { const pageId = readPageId(input, "browser.goto", true)!; const p = page(pageId); await p.goto(String(input.url)); return { url: await p.url(), title: await p.title() }; },
    },
    {
      name: "browser.navigate",
      description: "Compatibility alias for browser.goto: navigate an existing browser page.",
      inputSchema: { type: "object", properties: { pageId: { type: "string" }, page_id: { type: "string" }, url: { type: "string" } }, required: ["url"], additionalProperties: false },
      async execute(input) { const pageId = readPageId(input, "browser.navigate", true)!; const p = page(pageId); await p.goto(String(input.url)); return { url: await p.url(), title: await p.title() }; },
    },
    {
      name: "browser.click",
      description: "Click a page selector.",
      inputSchema: { type: "object", properties: { pageId: { type: "string" }, page_id: { type: "string" }, selector: { type: "string" } }, required: ["selector"], additionalProperties: false },
      async execute(input) { await page(readPageId(input, "browser.click", true)!).click(String(input.selector)); return { ok: true }; },
    },
    {
      name: "browser.type",
      description: "Fill a page input.",
      inputSchema: { type: "object", properties: { pageId: { type: "string" }, page_id: { type: "string" }, selector: { type: "string" }, text: { type: "string" } }, required: ["selector", "text"], additionalProperties: false },
      async execute(input) { await page(readPageId(input, "browser.type", true)!).type(String(input.selector), String(input.text)); return { ok: true }; },
    },
    {
      name: "browser.observe",
      description: "Read URL, title and current HTML for evidence.",
      inputSchema: { type: "object", properties: { pageId: { type: "string" }, page_id: { type: "string" } }, additionalProperties: false },
      async execute(input) { const p=page(readPageId(input, "browser.observe", true)!); return { url: await p.url(), title: await p.title(), content: (await p.content()).slice(0, 50_000) }; },
    },
    {
      name: "browser.action",
      description: "Perform select, scroll, wait, press, back or forward.",
      inputSchema: { type: "object", properties: { pageId:{type:"string"}, page_id:{type:"string"}, action:{type:"string",enum:["select","scroll","wait","press","back","forward","reload"]}, selector:{type:"string"}, value:{type:"string"}, x:{type:"number"}, y:{type:"number"}, ms:{type:"number"} }, required:["action"], additionalProperties:false },
      async execute(input) {
        const p=page(readPageId(input, "browser.action", true)!); const action=String(input.action);
        if(action==="select") await p.select(String(input.selector),String(input.value));
        else if(action==="scroll") await p.scroll(Number(input.x??0),Number(input.y??500));
        else if(action==="wait") await p.wait(Number(input.ms??500));
        else if(action==="press") await p.press(String(input.selector??"body"),String(input.value));
        else if(action==="back") await p.back();
        else if(action==="forward") await p.forward();
        else await p.reload();
        return { url: await p.url() };
      },
    },
    {
      name: "browser.screenshot",
      description: "Capture the current browser page.",
      inputSchema: { type:"object", properties:{pageId:{type:"string"}, page_id:{type:"string"}}, additionalProperties:false },
      async execute(input){ return { imageBase64: await page(readPageId(input, "browser.screenshot", true)!).screenshot() }; },
    },
    {
      name: "browser.close",
      description: "Close a browser page or the entire session.",
      inputSchema: { type:"object", properties:{pageId:{type:"string"}, page_id:{type:"string"}}, additionalProperties:false },
      async execute(input){
        const requestedPageId = readPageId(input, "browser.close", false);
        if (requestedPageId) {
          const id = requestedPageId;
          const value = page(id);
          try {
            await value.close();
          } finally {
            // Never leave a closed or partially-closed page addressable by later actions.
            pages.delete(id);
          }
          return { ok: true, closed: "page", pageId: id };
        }
        const managedProfileSession = activeProfileId !== undefined;
        await dispose();
        return managedProfileSession
          ? { ok: true, closed: "run-attachment", profileStillOpen: true }
          : { ok: true, closed: "session" };
      },
    },
  ];
  if (options.allowLogin && options.profileSessions && options.ownerId) {
    tools.unshift({
      name: "browser.login",
      description: "Open a visible local browser with a new private profile. The user completes sign-in directly in that browser; never request passwords, OTPs, cookies, or tokens in chat.",
      inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false },
      async execute(input) {
        if (session) await dispose();
        const { profile, session: persistentSession } = await options.profileSessions!.create(options.ownerId!);
        try {
          session = persistentSession;
          activeProfileId = profile.id;
          const value = await session.newPage();
          pages.set(value.id, value);
          await value.goto(String(input.url));
          return { profileId: profile.id, pageId: value.id, url: await value.url(), loginHandoff: "Complete sign-in in the visible browser window. Do not paste credentials into Sofia chat." };
        } catch (error) {
          await dispose().catch(() => undefined);
          await options.profileSessions!.revoke(options.ownerId!, profile.id).catch(() => undefined);
          throw error;
        }
      },
    });
    tools.unshift({
      name: "browser.profile.list",
      description: "List this user's saved browser profile IDs and timestamps; never return cookies or credential data.",
      inputSchema: { type: "object", additionalProperties: false },
      async execute() {
        const profiles = await options.profileSessions!.list(options.ownerId!);
        return { profiles: profiles.map(({ id, createdAt, lastUsedAt }) => ({ id, createdAt, lastUsedAt })) };
      },
    });
    tools.unshift({
      name: "browser.profile.revoke",
      description: "Close the current browser session and permanently revoke one of this user's saved browser profiles.",
      inputSchema: { type: "object", properties: { profileId: { type: "string" } }, required: ["profileId"], additionalProperties: false },
      async execute(input) {
        if (activeProfileId === String(input.profileId)) await dispose();
        await options.profileSessions!.revoke(options.ownerId!, String(input.profileId));
        return { ok: true, revoked: true };
      },
    });
  }
  return tools;
}
