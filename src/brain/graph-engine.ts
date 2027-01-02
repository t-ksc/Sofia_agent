export interface GraphNodeLike {
  id: string;
  dependencies: readonly string[];
}

export interface GraphExecutionOptions<T extends GraphNodeLike> {
  nodes: readonly T[];
  completedNodeIds?: ReadonlySet<string>;
  /** Nodes whose side effects may have started but were not durably marked complete. */
  inFlightNodeIds?: ReadonlySet<string>;
  signal: AbortSignal;
  /** Persist an in-flight marker before invoking the node side effect. */
  beforeExecute?(node: T, inFlightNodeIds: ReadonlySet<string>, completedNodeIds: ReadonlySet<string>): Promise<void>;
  execute(node: T): Promise<void>;
  checkpoint?(node: T, completedNodeIds: ReadonlySet<string>, inFlightNodeIds: ReadonlySet<string>): Promise<void>;
  /** When execute() throws, keep the in-flight marker only for uncertain non-idempotent effects. */
  retainInFlightOnFailure?(node: T, error: unknown): boolean;
  /** Resume may replay in-flight nodes whose tools are read-only or idempotent. */
  canReplayInFlight?(node: T): boolean;
  /** Only explicitly classified safe nodes may share a concurrent execution batch. */
  canRunInParallel?(node: T): boolean;
  /** Upper bound for safe parallel batches. Defaults to 4. */
  maxConcurrency?: number;
}

/** Stable, deterministic topological ordering. Rejects malformed DAGs before side effects. */
export function orderGraph<T extends GraphNodeLike>(nodes: readonly T[]): T[] {
  const byId = new Map<string, T>();
  for (const node of nodes) {
    if (!node.id.trim() || byId.has(node.id)) throw new Error("Graph contains an empty or duplicate node id");
    byId.set(node.id, node);
  }

  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const node of nodes) {
    const unique = new Set(node.dependencies);
    if (unique.size !== node.dependencies.length) throw new Error("Graph node has duplicate dependencies: " + node.id);
    indegree.set(node.id, unique.size);
    for (const dependency of unique) {
      if (!byId.has(dependency)) throw new Error("Graph dependency does not exist: " + dependency);
      const children = dependents.get(dependency) ?? [];
      children.push(node.id);
      dependents.set(dependency, children);
    }
  }

  const ready = nodes.filter((node) => indegree.get(node.id) === 0).map((node) => node.id);
  const ordered: T[] = [];
  for (let cursor = 0; cursor < ready.length; cursor += 1) {
    const id = ready[cursor]!;
    ordered.push(byId.get(id)!);
    for (const child of dependents.get(id) ?? []) {
      const next = indegree.get(child)! - 1;
      indegree.set(child, next);
      if (next === 0) ready.push(child);
    }
  }
  if (ordered.length !== nodes.length) throw new Error("Graph contains a dependency cycle");
  return ordered;
}

/** Executes independent, explicitly safe nodes concurrently; all other nodes remain sequential. */
export async function executeGraph<T extends GraphNodeLike>(
  options: GraphExecutionOptions<T>,
): Promise<Set<string>> {
  const ordered = orderGraph(options.nodes);
  const completed = new Set(options.completedNodeIds ?? []);
  const inFlight = new Set(options.inFlightNodeIds ?? []);
  const known = new Set(options.nodes.map((node) => node.id));
  const byId = new Map(ordered.map((node) => [node.id, node]));
  for (const id of completed) {
    if (!known.has(id)) throw new Error("Completed graph node is not present in this plan: " + id);
    const node = byId.get(id)!;
    for (const dependency of node.dependencies) {
      if (!completed.has(dependency)) throw new Error("Completed graph node has an incomplete dependency: " + id + " -> " + dependency);
    }
  }
  for (const id of [...inFlight]) {
    if (!known.has(id)) throw new Error("In-flight graph node is not present in this plan: " + id);
    const node = byId.get(id)!;
    if (options.canReplayInFlight?.(node)) inFlight.delete(id);
    else throw new Error("Graph node has an uncertain in-flight outcome and requires reconciliation before resume: " + id);
  }

  const concurrency = options.maxConcurrency ?? 4;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    throw new Error("Invalid graph maxConcurrency");
  }
  const pending = new Set(ordered.filter((node) => !completed.has(node.id)).map((node) => node.id));

  const executeOne = async (node: T): Promise<void> => {
    options.signal.throwIfAborted();
    const nextInFlight = new Set(inFlight);
    nextInFlight.add(node.id);
    await options.beforeExecute?.(node, nextInFlight, new Set(completed));
    inFlight.add(node.id);
    try {
      await options.execute(node);
      completed.add(node.id);
      inFlight.delete(node.id);
      await options.checkpoint?.(node, new Set(completed), new Set(inFlight));
    } catch (error) {
      if (!completed.has(node.id)) {
        const retain = options.retainInFlightOnFailure?.(node, error) ?? true;
        if (!retain) {
          inFlight.delete(node.id);
          await options.checkpoint?.(node, new Set(completed), new Set(inFlight));
        }
      }
      throw error;
    }
    options.signal.throwIfAborted();
  };

  while (pending.size > 0) {
    options.signal.throwIfAborted();
    const ready = ordered.filter((node) =>
      pending.has(node.id) && node.dependencies.every((dependency) => completed.has(dependency)),
    );
    if (ready.length === 0) throw new Error("Graph execution stalled: no dependency-ready nodes");

    const first = ready[0]!;
    const batch = options.canRunInParallel?.(first)
      ? ready.filter((node) => options.canRunInParallel?.(node) === true).slice(0, concurrency)
      : [first];

    if (batch.length === 1) {
      await executeOne(first);
      pending.delete(first.id);
      continue;
    }

    // Persist every intent before starting any member of the batch. Serialize
    // checkpoint writes so concurrent workers cannot overwrite one another.
    for (const node of batch) {
      const next = new Set(inFlight);
      for (const item of batch) next.add(item.id);
      await options.beforeExecute?.(node, next, new Set(completed));
    }
    for (const node of batch) inFlight.add(node.id);

    const results = await Promise.allSettled(batch.map((node) => options.execute(node)));
    let firstFailure: unknown;
    for (let index = 0; index < batch.length; index += 1) {
      const node = batch[index]!;
      const result = results[index]!;
      if (result.status === "fulfilled") {
        completed.add(node.id);
        inFlight.delete(node.id);
        await options.checkpoint?.(node, new Set(completed), new Set(inFlight));
        pending.delete(node.id);
      } else {
        const retain = options.retainInFlightOnFailure?.(node, result.reason) ?? true;
        if (!retain) inFlight.delete(node.id);
        if (firstFailure === undefined) firstFailure = result.reason;
      }
    }
    // Persist all settled outcomes, including retained uncertain markers.
    if (firstFailure !== undefined) {
      const failedNode = batch[results.findIndex((result) => result.status === "rejected")]!;
      await options.checkpoint?.(failedNode, new Set(completed), new Set(inFlight));
      throw firstFailure;
    }
    options.signal.throwIfAborted();
  }
  return completed;
}
