import { createHash, randomUUID } from "node:crypto";
import { promises as fs, readFileSync } from "node:fs";
import path from "node:path";
import type { FailureCategory, Strategy } from "./types.js";
import type { LearnedSkillCandidate, SkillLedger } from "./learning.js";
import { containsPromptInjection, redactSecrets } from "../security/guard.js";
import { sofiaStateDirectory } from "../platform/state-directory.js";
import { createRustCoreBridge } from "../rust-core/bridge.js";

const FAILURE_CATEGORIES = new Set<FailureCategory>(["syntax_error","type_error","runtime_error","dependency_error","permission_error","network_error","tool_error","wrong_assumption","incomplete_solution","environment_error","unknown"]);
const STRATEGIES = new Set<Strategy>(["initial","inspect-evidence","fix-implementation","fix-environment","alternative-tool"]);

function normalizeLearnedSkillCandidate(value: unknown): LearnedSkillCandidate | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.name !== "string" || typeof candidate.trigger !== "string" ||
      typeof candidate.category !== "string" || !FAILURE_CATEGORIES.has(candidate.category as FailureCategory) ||
      typeof candidate.strategy !== "string" || !STRATEGIES.has(candidate.strategy as Strategy) ||
      !Array.isArray(candidate.procedure) || !Array.isArray(candidate.verification) ||
      !Array.isArray(candidate.evidenceIds)) return undefined;
  const strings = (items: unknown[], maxItems: number, maxLength: number): string[] | undefined => {
    if (items.length === 0 || items.length > maxItems || items.some(item => typeof item !== "string")) return undefined;
    const sanitized = items.map(item => String(redactSecrets(item)).slice(0, maxLength));
    if (sanitized.some(item => !item.trim() || containsPromptInjection(item))) return undefined;
    return sanitized;
  };
  const name = String(redactSecrets(candidate.name)).slice(0, 120);
  const trigger = String(redactSecrets(candidate.trigger)).slice(0, 240);
  const procedure = strings(candidate.procedure, 20, 240);
  const verification = strings(candidate.verification, 40, 200);
  const evidenceIds = strings(candidate.evidenceIds, 40, 200);
  if (!name.trim() || !trigger.trim() || containsPromptInjection(name) || containsPromptInjection(trigger) ||
      !procedure || !verification || !evidenceIds) return undefined;
  return { name, trigger, category: candidate.category as FailureCategory, strategy: candidate.strategy as Strategy, procedure, verification, evidenceIds };
}

export interface ProjectMemoryEntry {
  id: string; project: string; kind: "convention" | "repair" | "decision"; content: string;
  source?: string; confidence: number; createdAt: string; updatedAt: string; uses: number;
}
export interface ProjectMemoryStore {
  save(entry: ProjectMemoryEntry): Promise<void>;
  list(): Promise<ProjectMemoryEntry[]>;
  find(query: string): Promise<ProjectMemoryEntry[]>;
}

export class FileProjectMemoryStore implements ProjectMemoryStore {
  private readonly file: string;
  constructor(project: string, root = sofiaStateDirectory("memory")) {
    const key = createHash("sha256").update(project).digest("hex"); this.file = path.join(root, key + ".json");
  }
  private async read(): Promise<ProjectMemoryEntry[]> {
    try { return JSON.parse(await fs.readFile(this.file, "utf8")) as ProjectMemoryEntry[]; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  }
  async save(entry: ProjectMemoryEntry): Promise<void> {
    if (containsPromptInjection(entry.content)) throw new Error("Memory entry rejected by prompt-injection guard.");
    const safeEntry = {
      ...entry,
      content: String(redactSecrets(entry.content)).slice(0, 4000),
      source: entry.source === undefined
        ? undefined
        : String(redactSecrets(entry.source)).slice(0, 500),
    };
    const entries=await this.read(); const i=entries.findIndex(x=>x.id===safeEntry.id); if(i>=0) entries[i]=safeEntry; else entries.push(safeEntry);
    const directory = path.dirname(this.file);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.chmod(directory, 0o700);
    const temporary = this.file + "." + randomUUID() + ".tmp";
    try {
      await fs.writeFile(temporary, JSON.stringify(entries, null, 2), { encoding: "utf8", mode: 0o600 });
      await fs.rename(temporary, this.file);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }
  async list(){return (await this.read()).filter(entry=>!containsPromptInjection(entry.content));}
  async find(query: string) {
    const terms = [...new Set(query.toLocaleLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [])];
    if (terms.length === 0) return [];

    // Rust is an optional ranking accelerator only. The persistent TypeScript
    // store remains authoritative; every returned ID is resolved back to it.
    if (process.env.SOFIA_RUST_MEMORY_SEARCH_ENABLED === "true") {
      try {
        const entries = await this.list();
        const response = await createRustCoreBridge().memorySearch<{
          hits: Array<{ id: string; score: number }>;
        }>({
          query,
          records: entries.map((entry) => ({
            id: entry.id,
            text: entry.content,
            tags: [entry.project, entry.kind],
          })),
          limit: 12,
        });
        const hits = response.result?.hits;
        if (
          Array.isArray(hits) &&
          hits.length <= 12 &&
          hits.every((hit) =>
            hit &&
            typeof hit.id === "string" &&
            Number.isFinite(hit.score)
          )
        ) {
          const byId = new Map(entries.map((entry) => [entry.id, entry]));
          const ranked = hits
            .map((hit) => byId.get(hit.id))
            .filter((entry): entry is ProjectMemoryEntry => entry !== undefined);
          if (ranked.length === hits.length) return ranked;
        }
      } catch {
        // Fail open to the established TypeScript lexical search. Rust is advisory.
      }
    }

    const phrase = terms.join(" ");
    return (await this.list())
      .map((entry) => {
        const content = entry.content.toLocaleLowerCase();
        const contentTerms = new Set(content.match(/[\p{L}\p{N}_-]+/gu) ?? []);
        const kindTerms = new Set(entry.kind.toLocaleLowerCase().split(/[-_\s]+/));
        const matched = terms.reduce(
          (count, term) => count + (contentTerms.has(term) ? 1 : 0),
          0,
        );
        const kindMatches = terms.reduce(
          (count, term) => count + (kindTerms.has(term) ? 1 : 0),
          0,
        );
        const confidence = Number.isFinite(entry.confidence)
          ? Math.max(0, Math.min(1, entry.confidence))
          : 0;
        const phraseBonus = phrase.length > 2 && content.includes(phrase) ? 3 : 0;
        return {
          entry,
          score: matched * 2 + kindMatches + phraseBonus + confidence * 0.25,
          matched,
        };
      })
      .filter((item) => item.matched > 0)
      .sort((a, b) =>
        b.score - a.score ||
        b.entry.updatedAt.localeCompare(a.entry.updatedAt),
      )
      .map((item) => item.entry)
      .slice(0, 12);
  }
  readSync(): ProjectMemoryEntry[] {
    try { const entries=JSON.parse(readFileSync(this.file,"utf8")) as ProjectMemoryEntry[]; return entries.filter(entry=>!containsPromptInjection(entry.content)); }
    catch { return []; }
  }
}

export class PersistentSkillLedger implements SkillLedger {
  private cache: LearnedSkillCandidate[];
  constructor(private readonly store: ProjectMemoryStore) {
    const syncStore = store as FileProjectMemoryStore;
    this.cache = typeof syncStore.readSync === "function"
      ? syncStore.readSync().filter(e=>e.kind==="repair"&&e.project==="skill")
        .map(e=>{try{return normalizeLearnedSkillCandidate(JSON.parse(e.content))}catch{return undefined}})
        .filter((e):e is LearnedSkillCandidate=>Boolean(e))
      : [];
  }
  record(candidate: LearnedSkillCandidate): void {
    // Treat candidates entering the persistent ledger as untrusted runtime data.
    // Normalize every free-form field before caching or writing it to disk.
    const safeCandidate: LearnedSkillCandidate = {
      name: String(redactSecrets(candidate.name)).slice(0, 120),
      trigger: String(redactSecrets(candidate.trigger)).slice(0, 240),
      category: candidate.category,
      strategy: candidate.strategy,
      procedure: Array.isArray(candidate.procedure)
        ? candidate.procedure.slice(0, 20).map((step) => String(redactSecrets(step)).slice(0, 240))
        : [],
      verification: Array.isArray(candidate.verification)
        ? candidate.verification.slice(0, 40).map((item) => String(redactSecrets(item)).slice(0, 200))
        : [],
      evidenceIds: Array.isArray(candidate.evidenceIds)
        ? candidate.evidenceIds.slice(0, 40).map((id) => String(redactSecrets(id)).slice(0, 200))
        : [],
    };
    if (!safeCandidate.name || !safeCandidate.trigger ||
        safeCandidate.procedure.length === 0 || safeCandidate.verification.length === 0 ||
        safeCandidate.evidenceIds.length === 0) return;
    if (!this.cache.some((x) => x.name === safeCandidate.name &&
        x.category === safeCandidate.category && x.trigger === safeCandidate.trigger)) {
      this.cache.push(safeCandidate);
    }
    const now = new Date().toISOString();
    const id = createHash("sha256").update(JSON.stringify({
      category: safeCandidate.category,
      strategy: safeCandidate.strategy,
      trigger: safeCandidate.trigger,
      procedure: safeCandidate.procedure,
    })).digest("hex");
    // Persistence is best-effort, but must not leak rejected writes as unhandled
    // promise rejections into the agent runtime.
    void this.store.save({
      id, project: "skill", kind: "repair", content: JSON.stringify(safeCandidate),
      source: safeCandidate.evidenceIds.join(","), confidence: 0.8,
      createdAt: now, updatedAt: now, uses: 0,
    }).catch(() => {});
  }
  list(): readonly LearnedSkillCandidate[] { return [...this.cache]; }
}

export function memoryEntryFromConvention(project:string,content:string,source="project-context"):ProjectMemoryEntry{
  const now=new Date().toISOString(); return {id:createHash("sha256").update(project+"\n"+content).digest("hex"),project,kind:"convention",content:content.slice(0,4000),source,confidence:0.9,createdAt:now,updatedAt:now,uses:0};
}
export function memoryEntryFromRepair(project:string,category:FailureCategory,strategy:Strategy,message:string):ProjectMemoryEntry{
  const now=new Date().toISOString(); return {id:createHash("sha256").update(project+category+strategy+message).digest("hex"),project,kind:"repair",content:`Failure: ${category}\nStrategy: ${strategy}\nResolution: ${message.slice(0,1200)}`,source:"brain-recovery",confidence:0.75,createdAt:now,updatedAt:now,uses:0};
}
