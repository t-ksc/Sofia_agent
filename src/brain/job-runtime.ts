import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import type { BrainRunInput, SofiaBrain } from "./executor.js";
import type { BrainRunSnapshot } from "./run-state.js";
import type { RunStore } from "./run-store.js";
import { sofiaStateDirectory } from "../platform/state-directory.js";
import { jobLeaseMs } from "./inference-limits.js";
import { redactSecrets } from "../security/guard.js";
import { dedupeDiagnosticText, isIdempotentRetryableCall } from "./tool-retry.js";
import { logSofia } from "./runtime-log.js";
import { clearJobImages, loadJobImages, saveJobImages } from "../media/job-images.js";
import type { ChatImage } from "../models/types.js";

export type JobStatus = "queued" | "running" | "reconciling" | "completed" | "failed" | "cancelled";

const MAX_AUTOMATIC_RESUME_ATTEMPTS = 3;
export interface JobRecord {
  id: string;
  status: JobStatus;
  createdAt: string;
  updatedAt: string;
  task: string;
  modelRouteId?: string;
  ownerKeyId?: string;
  /** Destination used only for post-restart Discord job recovery notices. */
  notificationChannelId?: string;
  /** Opaque per-user/per-channel key; never shared across Discord principals. */
  sessionKey?: string;
  /** Original user task before historical session context is appended. */
  sessionTask?: string;
  /** Prior conversation context supplied at submission; restored when the job resumes after a restart. */
  context?: string;
  notificationDelivered?: boolean;
  /** How many times this job was automatically resumed after a process restart. */
  autoResumeAttempts?: number;
  /** Separate from completion delivery so a restart notice does not hide the final result. */
  recoveryNoticeDelivered?: boolean;
  leaseOwnerToken?: string;
  leaseExpiresAt?: string;
  heartbeatAt?: string;
  snapshot?: BrainRunSnapshot;
  result?: Awaited<ReturnType<SofiaBrain["run"]>>;
  error?: string;
}
async function renameStateFile(source: string, destination: string): Promise<void> {
  // Windows can transiently deny replacement while another local process has a
  // short-lived read handle open. Keep the lock and retry only those transient
  // sharing violations; never delete the destination to force a non-atomic write.
  const attempts = process.platform === "win32" ? 50 : 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await fs.rename(source, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || (code !== "EPERM" && code !== "EBUSY") || attempt === attempts - 1) {
        throw error;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
  }
}

function isJobCancelled(record: JobRecord): boolean { return record.status === "cancelled"; }

function hasUnresolvedSideEffects(record: JobRecord): boolean {
  const inFlight = record.snapshot?.inFlightStepIds ?? [];
  if (inFlight.length === 0) return false;
  const steps = record.snapshot?.plan?.steps ?? [];
  return inFlight.some((stepId) => {
    const step = steps.find((candidate) => candidate.id === stepId);
    if (!step) return true;
    return !isIdempotentRetryableCall(step.call.tool, step.call.input);
  });
}

function unsuccessfulJobStatus(record: JobRecord, aborted: boolean): JobStatus {
  if (aborted || isJobCancelled(record)) return "cancelled";
  return hasUnresolvedSideEffects(record) ? "reconciling" : "failed";
}

function unsuccessfulJobError(record: JobRecord, fallback: string): string {
  if (!hasUnresolvedSideEffects(record)) return fallback;
  const steps = record.snapshot?.inFlightStepIds?.join(", ") ?? "";
  return dedupeDiagnosticText([
    "Uncertain side effects require reconciliation before this job can continue" +
    (steps ? " (" + steps + ")" : "") +
    ". Automatic retry is blocked. " + fallback,
  ]);
}

function redactJobRecord(record: JobRecord): JobRecord {
  return {
    ...record,
    // Preserve leaseOwnerToken and lease timestamps in storage: these are runtime
    // fencing metadata, not user content, and redacting them would break worker claims.
    task: String(redactSecrets(record.task)),
    ...(record.sessionTask ? { sessionTask: String(redactSecrets(record.sessionTask)) } : {}),
    ...(record.context ? { context: String(redactSecrets(record.context)) } : {}),
    ...(record.snapshot ? { snapshot: redactSecrets(record.snapshot) as BrainRunSnapshot } : {}),
    ...(record.result ? { result: redactSecrets(record.result) as JobRecord["result"] } : {}),
    ...(record.error ? { error: String(redactSecrets(record.error)) } : {}),
  };
}

function publicJobRecord(record: JobRecord): JobRecord {
  const safe = redactJobRecord(record);
  // Lease ownership is an internal concurrency capability and must never be returned
  // to API/Discord clients, even though it remains in the durable store.
  delete safe.leaseOwnerToken;
  return safe;
}


export interface JobRuntime {
  submit(input: Omit<BrainRunInput, "signal" | "resume"> & { ownerKeyId?: string; notificationChannelId?: string; sessionKey?: string; sessionTask?: string }): Promise<JobRecord>;
  get(id: string): Promise<JobRecord | undefined>;
  resume(id: string, signal?: AbortSignal): Promise<JobRecord>;
  cancel(id: string): Promise<boolean>;
  list(): Promise<JobRecord[]>;
  markNotificationDelivered?(id: string): Promise<void>;
  markRecoveryNoticeDelivered?(id: string): Promise<void>;
  recoverInterruptedJobs?(): Promise<JobRecord[]>;
  prepareForShutdown?(): Promise<string[]>;
}

async function isExclusiveFileCollision(error: unknown, file: string): Promise<boolean> {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "EEXIST") return true;
  // Windows may report ERROR_ACCESS_DENIED as EPERM for open(..., "wx")
  // when another process already created the path. Confirm the path exists
  // before treating this as lock contention; genuine permission errors fail closed.
  if (code !== "EPERM" || process.platform !== "win32") return false;
  try {
    await fs.stat(file);
    return true;
  } catch (statError) {
    if ((statError as NodeJS.ErrnoException).code === "ENOENT") {
      // Another process may have removed the lock between open(..., "wx")
      // returning EPERM and this stat. Treat it as a transient collision so
      // the bounded acquisition loop retries; persistent permission failures
      // still time out and fail closed.
      return true;
    }
    throw statError;
  }
}

class FileJobStateStore {
  private readonly file: string;
  private readonly lockFile: string;
  private writes: Promise<void> = Promise.resolve();

  constructor(namespace: string, root = sofiaStateDirectory("jobs")) {
    this.file = path.join(root, createHash("sha256").update(namespace).digest("hex") + ".json");
    this.lockFile = this.file + ".lock";
  }

  private async withFileLock<T>(operation: () => Promise<T>): Promise<T> {
    const token = randomUUID();
    const owner = { token, pid: process.pid, hostname: os.hostname(), createdAt: Date.now() };
    const deadline = Date.now() + 10_000;
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;

    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    await fs.chmod(path.dirname(this.file), 0o700);

    while (!handle) {
      try {
        handle = await fs.open(this.lockFile, "wx", 0o600);
        await handle.writeFile(JSON.stringify(owner), "utf8");
        await handle.close();
        handle = undefined;
        break;
      } catch (error) {
        const createdLock = handle !== undefined;
        await handle?.close().catch(() => undefined);
        handle = undefined;
        if (createdLock) {
          // If writing the owner record fails after exclusive creation, do not
          // leave a malformed lock behind to block every future writer.
          await fs.rm(this.lockFile, { force: true }).catch(() => undefined);
          throw error;
        }
        if (!(await isExclusiveFileCollision(error, this.lockFile))) throw error;

        let stale = false;
        let foreignHost = false;
        let observedToken: string | undefined;
        try {
          const lock = JSON.parse(await fs.readFile(this.lockFile, "utf8")) as {
            token?: unknown; pid?: unknown; hostname?: unknown; createdAt?: unknown;
          };
          observedToken = typeof lock.token === "string" ? lock.token : undefined;
          const age = Date.now() - (typeof lock.createdAt === "number" ? lock.createdAt : 0);
          if (lock.hostname === os.hostname() && Number.isSafeInteger(lock.pid) && Number(lock.pid) > 0) {
            try {
              process.kill(Number(lock.pid), 0);
            } catch (probeError) {
              stale = (probeError as NodeJS.ErrnoException).code === "ESRCH";
            }
          } else if (typeof lock.hostname === "string" && lock.hostname !== os.hostname()) {
            // Railway mounts this state volume to the replacement replica only after
            // the previous deployment releases it. A foreign-host lock older than
            // the bounded file-operation window is therefore an orphan from the
            // stopped replica, not a live owner. Keep fresh foreign locks fail-closed
            // so this file store is never treated as a multi-host coordination store.
            stale = age > 120_000;
            foreignHost = !stale;
          } else if (age > 120_000) {
            stale = true;
          }
          if (!observedToken && age > 120_000 && !foreignHost) stale = true;
        } catch (readError) {
          if ((readError as NodeJS.ErrnoException).code === "ENOENT") continue;
          // A newly-created lock can be observed before its JSON payload is fully
          // written. Treat malformed/partial contents as busy until the file is old.
          try {
            const lockStat = await fs.stat(this.lockFile);
            stale = Date.now() - lockStat.mtimeMs > 120_000;
          } catch (statError) {
            if ((statError as NodeJS.ErrnoException).code === "ENOENT") continue;
            throw statError;
          }
        }

        if (foreignHost) {
          throw new Error("File-backed job state lock belongs to another host; use a transactional shared store for multi-host workers");
        }

        if (stale) {
          // Serialize stale-lock reclamation itself. A token recheck alone is not
          // atomic with unlink: two reclaimers could both observe the old token,
          // then the slower one could delete a replacement owner's lock.
          const reclaimFile = this.lockFile + ".reclaim";
          let reclaimHandle: Awaited<ReturnType<typeof fs.open>> | undefined;
          const reclaimToken = randomUUID();
          try {
            reclaimHandle = await fs.open(reclaimFile, "wx", 0o600);
            await reclaimHandle.writeFile(JSON.stringify({
              token: reclaimToken,
              pid: process.pid,
              hostname: os.hostname(),
              createdAt: Date.now(),
            }), "utf8");
            await reclaimHandle.close();
            reclaimHandle = undefined;
          } catch (reclaimError) {
            const createdReclaimFile = reclaimHandle !== undefined;
            await reclaimHandle?.close().catch(() => undefined);
            if (createdReclaimFile) await fs.rm(reclaimFile, { force: true }).catch(() => undefined);
            if (await isExclusiveFileCollision(reclaimError, reclaimFile)) {
              if (Date.now() >= deadline) throw new Error("Timed out waiting for durable job-state stale-lock reclamation");
              await new Promise<void>((resolve) => setTimeout(resolve, 20));
              continue;
            }
            throw reclaimError;
          }

          try {
            // Re-evaluate the current lock while holding the single reclaimer
            // slot. Do not trust the stale observation made before acquiring it.
            try {
              const latest = JSON.parse(await fs.readFile(this.lockFile, "utf8")) as {
                token?: unknown; pid?: unknown; hostname?: unknown; createdAt?: unknown;
              };
              const latestToken = typeof latest.token === "string" ? latest.token : undefined;
              const latestAge = Date.now() - (typeof latest.createdAt === "number" ? latest.createdAt : 0);
              let latestStale = false;
              if (latest.hostname === os.hostname() && Number.isSafeInteger(latest.pid) && Number(latest.pid) > 0) {
                try {
                  process.kill(Number(latest.pid), 0);
                } catch (probeError) {
                  latestStale = (probeError as NodeJS.ErrnoException).code === "ESRCH";
                }
              } else if (typeof latest.hostname === "string" && latest.hostname !== os.hostname()) {
                // Recheck the orphan age while holding the single reclaimer slot.
                // Fresh foreign-host locks remain protected.
                latestStale = latestAge > 120_000;
              } else if (latestAge > 120_000) {
                latestStale = true;
              }
              if (!latestToken && latestAge > 120_000 && !(typeof latest.hostname === "string" && latest.hostname !== os.hostname())) latestStale = true;
              if (latestStale && latestToken === observedToken) {
                await fs.rm(this.lockFile, { force: true });
              }
            } catch (recheckError) {
              if ((recheckError as NodeJS.ErrnoException).code === "ENOENT") {
                // Another process already removed the stale lock.
              } else {
                // Only reclaim malformed locks after rechecking their current age
                // while all cooperating reclaimers are serialized.
                let lockStat;
                try {
                  lockStat = await fs.stat(this.lockFile);
                } catch (statError) {
                  if ((statError as NodeJS.ErrnoException).code === "ENOENT") continue;
                  throw statError;
                }
                if (Date.now() - lockStat.mtimeMs > 120_000) {
                  await fs.rm(this.lockFile, { force: true });
                }
              }
            }
          } finally {
            try {
              const currentReclaimer = JSON.parse(await fs.readFile(reclaimFile, "utf8")) as { token?: unknown };
              if (currentReclaimer.token === reclaimToken) await fs.rm(reclaimFile, { force: true });
            } catch (cleanupError) {
              if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") throw cleanupError;
            }
          }
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error("Timed out waiting for durable job-state file lock");
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      }
    }

    // The exclusive lock is now ours. Re-read under the lock before every
    // read-modify-write so concurrent Node.js workers cannot overwrite each
    // other's job records. The lock is intentionally limited to this local
    // file store; multi-host coordination requires a shared transactional store.
    try {
      const current = JSON.parse(await fs.readFile(this.lockFile, "utf8")) as { token?: unknown };
      if (current.token !== token) throw new Error("Lost durable job-state file lock");
      return await operation();
    } finally {
      try {
        const current = JSON.parse(await fs.readFile(this.lockFile, "utf8")) as { token?: unknown };
        if (current.token === token) await fs.rm(this.lockFile, { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }

  private async write(records: JobRecord[]): Promise<void> {
    const temporary = this.file + "." + randomUUID() + ".tmp";
    try {
      await fs.writeFile(temporary, JSON.stringify(records.map(redactJobRecord), null, 2), { encoding: "utf8", mode: 0o600 });
      await renameStateFile(temporary, this.file);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  async claim(id: string, ownerToken: string, leaseMs: number): Promise<JobRecord | undefined> {
    return this.withFileLock(async () => {
      const records = await this.read();
      const record = records.find((item) => item.id === id);
      if (!record || record.status === "completed" || record.status === "cancelled") return undefined;
      const now = Date.now();
      const expires = record.leaseExpiresAt ? Date.parse(record.leaseExpiresAt) : 0;
      if (record.status === "running" && Number.isFinite(expires) && expires > now) return undefined;
      record.status = "running";
      record.leaseOwnerToken = ownerToken;
      record.heartbeatAt = new Date(now).toISOString();
      record.leaseExpiresAt = new Date(now + leaseMs).toISOString();
      record.updatedAt = new Date(now).toISOString();
      record.error = undefined;
      await this.write(records);
      return { ...record };
    });
  }

  async heartbeat(id: string, ownerToken: string, leaseMs: number): Promise<boolean> {
    return this.withFileLock(async () => {
      const records = await this.read();
      const record = records.find((item) => item.id === id);
      if (!record || record.status !== "running" || record.leaseOwnerToken !== ownerToken) return false;
      const currentExpiry = record.leaseExpiresAt ? Date.parse(record.leaseExpiresAt) : 0;
      if (!Number.isFinite(currentExpiry) || currentExpiry <= Date.now()) return false;
      const now = Date.now();
      record.heartbeatAt = new Date(now).toISOString();
      record.leaseExpiresAt = new Date(now + leaseMs).toISOString();
      record.updatedAt = new Date(now).toISOString();
      await this.write(records);
      return true;
    });
  }

  async markInterruptedIfExpired(id: string): Promise<JobRecord | undefined> {
    return this.withFileLock(async () => {
      const records = await this.read();
      const record = records.find((item) => item.id === id);
      if (!record || record.status !== "running") return record ? { ...record } : undefined;
      const expires = record.leaseExpiresAt ? Date.parse(record.leaseExpiresAt) : 0;
      if (Number.isFinite(expires) && expires > Date.now()) return { ...record };
      if (hasUnresolvedSideEffects(record)) {
        record.status = "reconciling";
        record.error = "Job lease expired while a tool outcome was still unconfirmed; reconcile the saved snapshot before any retry.";
      } else if ((record.autoResumeAttempts ?? 0) < MAX_AUTOMATIC_RESUME_ATTEMPTS) {
        // Keep the job resumable so startup recovery can continue from the checkpoint,
        // or restart the original request when the interruption happened before the
        // first checkpoint was saved, instead of presenting a terminal failure.
        record.status = "queued";
        record.error = "Job interrupted by a process restart; automatic resume is pending.";
      } else {
        record.status = "failed";
        record.error = record.snapshot
          ? "Job lease expired after a worker stopped heartbeating; resume it from the saved snapshot."
          : "Job lease expired before a resumable snapshot was saved.";
      }
      record.leaseOwnerToken = undefined;
      record.leaseExpiresAt = undefined;
      record.updatedAt = new Date().toISOString();
      await this.write(records);
      return { ...record };
    });
  }

  /**
   * Graceful shutdown (SIGTERM/SIGINT during a deploy): release this process's running
   * jobs immediately so the next process can resume them without waiting for the lease,
   * and mark them resumable even when no step checkpoint exists yet.
   */
  async markOwnedJobsInterruptedForShutdown(): Promise<string[]> {
    return this.withFileLock(async () => {
      const records = await this.read();
      const changed: string[] = [];
      for (const record of records) {
        if (record.status !== "running") continue;
        if (hasUnresolvedSideEffects(record)) {
          record.status = "reconciling";
          record.error = "Job interrupted by a process restart while a tool outcome was still unconfirmed; reconcile the saved snapshot before any retry.";
        } else if ((record.autoResumeAttempts ?? 0) < MAX_AUTOMATIC_RESUME_ATTEMPTS) {
          record.status = "queued";
          record.error = "Job interrupted by a process restart; automatic resume is pending.";
        } else {
          continue;
        }
        record.leaseOwnerToken = undefined;
        record.leaseExpiresAt = undefined;
        record.updatedAt = new Date().toISOString();
        changed.push(record.id);
      }
      if (changed.length) await this.write(records);
      return changed;
    });
  }

  async cancel(id: string): Promise<JobRecord | undefined> {
    return this.withFileLock(async () => {
      const records = await this.read();
      const record = records.find((item) => item.id === id);
      if (!record || record.status === "completed" || record.status === "failed" || record.status === "cancelled") {
        return undefined;
      }
      // reconciling jobs are idle but not terminal; cancellation remains allowed.
      record.status = "cancelled";
      record.error ??= "Job cancelled by caller.";
      record.updatedAt = new Date().toISOString();
      await this.write(records);
      return { ...record };
    });
  }

  private async read(): Promise<JobRecord[]> {
    try {
      const records = JSON.parse(await fs.readFile(this.file, "utf8")) as JobRecord[];
      return records.map(redactJobRecord);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  async save(record: JobRecord): Promise<boolean> {
    const operation = this.writes.then(() => this.withFileLock(async () => {
      const records = await this.read();
      const index = records.findIndex((item) => item.id === record.id);
      if (index >= 0) {
        const current = records[index]!;
        if (current.leaseOwnerToken !== record.leaseOwnerToken) return false;
        if (current.status === "cancelled" && record.status !== "cancelled") return false;
        records[index] = {
          ...record,
          ...(record.status === "running" && current.status === "running"
            ? { leaseExpiresAt: current.leaseExpiresAt, heartbeatAt: current.heartbeatAt }
            : {}),
        };
      } else {
        records.push({ ...record });
      }
      await this.write(records);
      return true;
    }));
    this.writes = operation.then(() => undefined, () => undefined);
    return operation;
  }

  async list(): Promise<JobRecord[]> {
    return this.read();
  }

  async get(id: string): Promise<JobRecord | undefined> {
    return (await this.read()).find((record) => record.id === id);
  }
}

export type JobChangeListener = (record: JobRecord) => void;

export class DurableJobRuntime implements JobRuntime {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly resuming = new Set<string>();
  private readonly starting = new Set<string>();
  private recoveringInterrupted = false;
  private readonly listeners = new Set<JobChangeListener>();
  private readonly state: FileJobStateStore;

  constructor(
    private readonly brainFactory: (options: {
      signal?: AbortSignal;
      maxSteps?: number;
      onRunSnapshot?: (snapshot: BrainRunSnapshot) => void | Promise<void>;
      modelRouteId?: string;
    }) => SofiaBrain,
    private readonly runStore?: RunStore,
    namespace = process.cwd(),
  ) {
    this.state = new FileJobStateStore(namespace);
  }

  onChange(listener: JobChangeListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async waitUntil(
    id: string,
    predicate: (record: JobRecord) => boolean,
    timeoutMs = 15_000,
  ): Promise<JobRecord> {
    const current = await this.get(id);
    if (current && predicate(current)) return current;

    return await new Promise<JobRecord>((resolve, reject) => {
      let settled = false;
      const finish = (complete: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        complete();
      };
      const timer = setTimeout(() => {
        finish(() => reject(new Error("Timed out waiting for job " + id)));
      }, timeoutMs);
      const unsubscribe = this.onChange((record) => {
        if (record.id === id && predicate(record)) finish(() => resolve(record));
      });
      void this.get(id).then((record) => {
        if (record && predicate(record)) finish(() => resolve(record));
      }, (error: unknown) => {
        finish(() => reject(error instanceof Error ? error : new Error(String(error))));
      });
    });
  }

  private emit(record: JobRecord): void {
    const snapshot = publicJobRecord(record);
    for (const listener of this.listeners) listener(snapshot);
  }

  async submit(input: Omit<BrainRunInput, "signal" | "resume"> & { ownerKeyId?: string; notificationChannelId?: string; sessionKey?: string; sessionTask?: string }): Promise<JobRecord> {
    const id = randomUUID();
    const now = new Date().toISOString();
    const record: JobRecord = {
      id, status: "queued", createdAt: now, updatedAt: now, task: input.task,
      ...(input.modelRouteId !== undefined ? { modelRouteId: input.modelRouteId } : {}),
      ...(input.ownerKeyId ? { ownerKeyId: input.ownerKeyId } : {}),
      ...(input.notificationChannelId ? { notificationChannelId: input.notificationChannelId } : {}),
      ...(input.sessionKey ? { sessionKey: input.sessionKey } : {}),
      ...(input.sessionTask ? { sessionTask: input.sessionTask } : {}),
      ...(input.context ? { context: input.context } : {}),
      notificationDelivered: false,
    };
    this.jobs.set(id, record);
    await this.state.save(record);
    if (input.images?.length) {
      await saveJobImages(id, { images: input.images }).catch(() => undefined);
    }
    this.emit(record);
    logSofia("job.submitted", { jobId: id, task: String(input.task).slice(0, 200) });
    void this.execute(record, input);
    return publicJobRecord(record);
  }

  private async recoverInterrupted(record: JobRecord): Promise<JobRecord> {
    if (record.status === "running" && !this.controllers.has(record.id)) {
      const expires = record.leaseExpiresAt ? Date.parse(record.leaseExpiresAt) : 0;
      if (!Number.isFinite(expires) || expires <= Date.now()) {
        const recovered = await this.state.markInterruptedIfExpired(record.id);
        if (recovered) {
          Object.assign(record, recovered);
          this.emit(record);
        }
      }
    }
    return record;
  }

  async get(id: string): Promise<JobRecord | undefined> {
    const existing = this.jobs.get(id);
    // Keep the canonical record stable while a local worker is atomically claiming it.
    // After startup, non-local reads refresh from disk to observe cancellation/expiry.
    if (existing && (this.controllers.has(id) || this.starting.has(id))) return publicJobRecord(existing);

    const stored = await this.state.get(id);
    if (!stored) return existing ? publicJobRecord(existing) : undefined;
    const loadedSnapshot = stored.snapshot?.runId && this.runStore
      ? await this.runStore.load(stored.snapshot.runId)
      : undefined;
    // Older versions may have persisted snapshots before job-level redaction was
    // added. Sanitize on read too, before returning or resuming historical state.
    const snapshot = loadedSnapshot ? redactSecrets(loadedSnapshot) as BrainRunSnapshot : undefined;
    const hydrated = { ...stored, ...(snapshot ? { snapshot } : {}) };
    await this.recoverInterrupted(hydrated);
    this.jobs.set(id, hydrated);
    return publicJobRecord(hydrated);
  }

  async markNotificationDelivered(id: string): Promise<void> {
    const record = this.jobs.get(id) ?? await this.get(id);
    if (!record) return;
    const canonical = this.jobs.get(id) ?? record;
    canonical.notificationDelivered = true;
    canonical.updatedAt = new Date().toISOString();
    await this.state.save(canonical);
    this.emit(canonical);
  }

  async markRecoveryNoticeDelivered(id: string): Promise<void> {
    const record = this.jobs.get(id) ?? await this.get(id);
    if (!record) return;
    const canonical = this.jobs.get(id) ?? record;
    canonical.recoveryNoticeDelivered = true;
    canonical.updatedAt = new Date().toISOString();
    await this.state.save(canonical);
    this.emit(canonical);
  }

  private shuttingDown = false;

  /** Persist resumable state for in-flight jobs before the process exits. */
  async prepareForShutdown(): Promise<string[]> {
    this.shuttingDown = true;
    const changed = await this.state.markOwnedJobsInterruptedForShutdown();
    for (const id of changed) {
      const record = this.jobs.get(id);
      const stored = await this.state.get(id);
      if (record && stored) {
        Object.assign(record, stored);
        this.emit(record);
      }
      this.controllers.get(id)?.abort(new Error("Job interrupted by process shutdown"));
      logSofia("job.interrupted_for_shutdown", { jobId: id, status: stored?.status ?? "unknown", checkpoint: Boolean(stored?.snapshot) });
    }
    return changed;
  }

  async recoverInterruptedJobs(): Promise<JobRecord[]> {
    if (this.recoveringInterrupted) return [];
    this.recoveringInterrupted = true;
    try {
      return await this.recoverInterruptedJobsUnlocked();
    } finally {
      this.recoveringInterrupted = false;
    }
  }

  private async recoverInterruptedJobsUnlocked(): Promise<JobRecord[]> {
    const listed = await this.list();
    const resumed: JobRecord[] = [];
    for (const job of listed) {
      const record = this.jobs.get(job.id);
      if (!record) continue;
      // A reconciling job with a durable snapshot is safe to resume: Brain first
      // observes the external system and reconciles the uncertain step; it does
      // not replay the original non-idempotent action. Jobs without a snapshot
      // remain blocked because their side effect cannot be established safely.
      const needsReconciliation = record.status === "reconciling" &&
        hasUnresolvedSideEffects(record) && Boolean(record.snapshot);
      if (hasUnresolvedSideEffects(record) && !needsReconciliation) continue;
      const attempts = record.autoResumeAttempts ?? 0;
      const retryLimit = MAX_AUTOMATIC_RESUME_ATTEMPTS;
      if (attempts >= retryLimit) continue;
      const interrupted = record.status === "queued" && /automatic resume is pending|process restart/i.test(record.error ?? "");
      const legacyFailed = record.status === "failed" && /lease expired|interrupted|resume it from the saved snapshot/i.test(record.error ?? "");
      if (!needsReconciliation && !interrupted && !legacyFailed) continue;
      record.autoResumeAttempts = attempts + 1;
      record.updatedAt = new Date().toISOString();
      await this.state.save(record);
      this.emit(record);
      logSofia("job.auto_resume", { jobId: record.id, attempt: record.autoResumeAttempts });
      void this.resume(record.id).catch(async (error) => {
        record.status = "failed";
        record.error = error instanceof Error ? error.message : String(error);
        record.updatedAt = new Date().toISOString();
        await this.state.save(record);
        this.emit(record);
      });
      resumed.push(publicJobRecord(record));
    }
    return resumed;
  }

  async list(): Promise<JobRecord[]> {
    const stored = await this.state.list();
    for (const persisted of stored) {
      if (this.controllers.has(persisted.id) || this.starting.has(persisted.id)) continue;
      const loadedSnapshot = persisted.snapshot?.runId && this.runStore
        ? await this.runStore.load(persisted.snapshot.runId)
        : undefined;
      // Keep legacy snapshots from bypassing redaction when listing persisted jobs.
      const snapshot = loadedSnapshot ? redactSecrets(loadedSnapshot) as BrainRunSnapshot : undefined;
      const hydrated = { ...persisted, ...(snapshot ? { snapshot } : {}) };
      await this.recoverInterrupted(hydrated);
      this.jobs.set(hydrated.id, hydrated);
    }
    return [...this.jobs.values()].map(publicJobRecord);
  }

  async resume(id: string, signal?: AbortSignal): Promise<JobRecord> {
    // Reserve the resume slot before the first await. Otherwise two callers can both
    // pass the guard while get() is pending and race to resume the same checkpoint.
    if (this.resuming.has(id)) throw new Error("Job is already being resumed");
    this.resuming.add(id);
    try {
      const fetched = await this.get(id);
      if (!fetched) throw new Error("Unknown job");
      // get() returns a defensive copy; mutations must target the canonical live record.
      const record = this.jobs.get(id) ?? fetched;
      if (record.status === "completed") return publicJobRecord(record);
      if (record.status === "cancelled") throw new Error("Cancelled jobs cannot be resumed");
      // Without a step checkpoint the job restarts from its original request below.
      // A terminal status may be persisted just before the previous worker's finally block
      // removes its controller. Only the canonical status determines whether resume is blocked.
      if (record.status === "running") throw new Error("Job is already running");
      // reconciling jobs resume only through Brain snapshot reconciliation; the
      // original in-flight tool call is never replayed by the job runtime.
      // A resumed job needs a fresh completion notice; do not inherit the prior
      // attempt's delivery marker if this attempt later finishes after a restart.
      record.notificationDelivered = false;
      const saved = await this.state.save(record);
      if (!saved) throw new Error("Job state changed before resume could be scheduled");
      this.emit(record);
      await this.execute(
        record,
        {
          task: record.task,
          ...(record.context ? { context: record.context } : {}),
          ...(record.modelRouteId ? { modelRouteId: record.modelRouteId } : {}),
          ...(record.snapshot ? { acceptanceCriteria: record.snapshot.acceptanceCriteria } : {}),
          ...((await loadJobImages(record.id))?.images?.length ? { images: (await loadJobImages(record.id))!.images } : {}),
        },
        signal,
        record.snapshot,
      );
      return publicJobRecord(record);
    } finally {
      this.resuming.delete(id);
    }
  }

  async cancel(id: string): Promise<boolean> {
    const controller = this.controllers.get(id);
    const persisted = await this.state.cancel(id);
    if (!persisted || persisted.status !== "cancelled") return false;
    const record = this.jobs.get(id);
    if (record) Object.assign(record, persisted);
    this.emit(record ?? persisted);
    controller?.abort(new Error("Job cancelled by caller"));
    return true;
  }

  private async execute(
    record: JobRecord,
    input: Omit<BrainRunInput, "signal" | "resume">,
    externalSignal?: AbortSignal,
    resume?: BrainRunSnapshot,
  ): Promise<void> {
    if (record.status === "cancelled" || record.status === "completed") return;
    const leaseToken = randomUUID();
    const leaseMs = jobLeaseMs();
    this.starting.add(record.id);
    let claimed: JobRecord | undefined;
    try {
      claimed = await this.state.claim(record.id, leaseToken, leaseMs);
    } finally {
      this.starting.delete(record.id);
    }
    if (!claimed) {
      const latest = await this.state.get(record.id);
      if (latest) {
        Object.assign(record, latest);
        this.emit(record);
      }
      return;
    }
    Object.assign(record, claimed);
    this.emit(record);

    // Register cancellation before the first await so cancel() cannot miss startup.
    const controller = new AbortController();
    this.controllers.set(record.id, controller);
    const heartbeat = setInterval(() => {
      void this.state.heartbeat(record.id, leaseToken, leaseMs).then((ok) => {
        if (!ok) controller.abort(new Error("Job execution lease was lost"));
      }).catch(() => {
        // A transient store error is not proof of lease loss; a later heartbeat retries.
      });
    }, Math.max(1_000, Math.min(5_000, Math.floor(leaseMs / 3))));
    heartbeat.unref?.();
    let onExternalAbort: (() => void) | undefined;
    if (externalSignal) {
      onExternalAbort = () => controller.abort(externalSignal.reason);
      if (externalSignal.aborted) onExternalAbort();
      else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const onSnapshot = async (snapshot: BrainRunSnapshot): Promise<void> => {
      // The separate RunStore persists snapshots independently of the redacted job
      // record. Sanitize before either persistence path so credentials cannot bypass
      // redaction through the checkpoint store and reappear after a restart.
      const safeSnapshot = redactSecrets(snapshot) as BrainRunSnapshot;
      record.snapshot = safeSnapshot;
      record.updatedAt = new Date().toISOString();
      try {
        await this.runStore?.save(safeSnapshot);
      } catch {
        // The job record also embeds its snapshot. Persist that fallback even when
        // the dedicated snapshot store is temporarily unavailable.
      }
      const saved = await this.state.save(record);
      if (!saved) controller.abort(new Error("Job execution lease was lost or cancelled"));
      else this.emit(record);
    };

    try {
      const latest = await this.state.get(record.id);
      if (!latest || latest.status !== "running" || latest.leaseOwnerToken !== leaseToken) {
        if (latest) Object.assign(record, latest);
        controller.abort(new Error("Job execution lease was lost or cancelled before dispatch"));
        return;
      }
      if (controller.signal.aborted || isJobCancelled(record)) {
        if (!isJobCancelled(record)) {
          record.status = "cancelled";
          record.error ??= "Job cancelled by caller.";
          record.updatedAt = new Date().toISOString();
          await this.state.save(record);
          this.emit(record);
        }
        return;
      }

      logSofia("job.started", { jobId: record.id, resume: Boolean(resume) });
      const brain = this.brainFactory({ signal: controller.signal, onRunSnapshot: onSnapshot, ...(record.modelRouteId ?? input.modelRouteId ? { modelRouteId: record.modelRouteId ?? input.modelRouteId } : {}) });
      const storedImages = input.images?.length ? input.images : (await loadJobImages(record.id))?.images;
      const result = await brain.run({
        ...input,
        ...(record.ownerKeyId ? { principalId: record.ownerKeyId } : {}),
        ...(storedImages?.length ? { images: storedImages as ChatImage[] } : {}),
        signal: controller.signal,
        resume,
      });
      const resultState: string = result.state;
      if (controller.signal.aborted || resultState === "cancelled" || isJobCancelled(record)) {
        // Cancellation is terminal: discard any result that arrives after abort.
        record.status = "cancelled";
        record.error ??= "Job cancelled.";
        record.result = undefined;
      } else {
        record.result = result;
        if (result.completed) {
          record.status = "completed";
          record.error = undefined;
          logSofia("job.completed", { jobId: record.id });
        } else {
          // A Brain can return a structured failed CompletionReport instead of
          // throwing. Preserve its diagnosis; otherwise Discord/API callers only
          // see the generic "Sofia job failed." fallback and cannot troubleshoot.
          const diagnostics = [
            result.summary,
            ...(Array.isArray(result.remainingRisks) ? result.remainingRisks : []),
            ...(Array.isArray(result.verification) ? result.verification : []).filter((item) => !item.passed).map(
              (item) => item.criterionId + ": " + item.detail,
            ),
          ].map((item) => String(item ?? "").trim()).filter(Boolean);
          const detail = dedupeDiagnosticText(diagnostics);
          const fallback = detail || (
            "Brain returned an unsuccessful result (state=" + result.state +
            ", steps=" + result.usage.steps +
            ", toolCalls=" + result.usage.toolCalls +
            ", modelCalls=" + result.usage.modelCalls + ")."
          );
          record.status = unsuccessfulJobStatus(record, false);
          record.error = unsuccessfulJobError(record, fallback);
          logSofia(record.status === "reconciling" ? "job.reconciling" : "job.failed", {
            jobId: record.id,
            status: record.status,
            error: String(record.error ?? "").slice(0, 500),
            inFlightStepIds: record.snapshot?.inFlightStepIds ?? [],
          });
        }
      }
      record.updatedAt = new Date().toISOString();
      await this.state.save(record);
      this.emit(record);
    } catch (error) {
      if (record.status !== "cancelled") {
        const fallback = error instanceof Error ? error.message : String(error);
        record.status = unsuccessfulJobStatus(record, controller.signal.aborted);
        record.error = record.status === "reconciling" ? unsuccessfulJobError(record, fallback) : fallback;
        record.updatedAt = new Date().toISOString();
        logSofia(record.status === "reconciling" ? "job.reconciling" : "job.failed", {
          jobId: record.id,
          status: record.status,
          error: String(record.error ?? fallback).slice(0, 500),
          inFlightStepIds: record.snapshot?.inFlightStepIds ?? [],
        });
      }
      await this.state.save(record);
      this.emit(record);
    } finally {
      clearInterval(heartbeat);
      if (externalSignal && onExternalAbort) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
      if (this.controllers.get(record.id) === controller) this.controllers.delete(record.id);
      if (record.status === "completed" || record.status === "cancelled") {
        void clearJobImages(record.id);
      }
      this.emit(record);
    }
  }

}
