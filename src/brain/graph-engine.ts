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

/**
 * Executes a validated DAG sequentially through the caller's existing execution
 * gateway. Completed nodes are skipped on resume. A successful side effect is
 * marked complete and passed to the checkpoint callback before cancellation is
 * observed. Durability depends on the host checkpoint implementation; callers
 * must not assume persistence succeeded unless that implementation confirms it.
 */
export async function executeGraph<T extends GraphNodeLike>(
  options: GraphExecutionOptions<T>,
): Promise<Set<string>> {
  const ordered = orderGraph(options.nodes);
  const completed = new Set(options.completedNodeIds ?? []);
  const inFlight = new Set(options.inFlightNodeIds ?? []);
  const known = new Set(options.nodes.map((node) => node.id));
  for (const id of completed) {
    if (!known.has(id)) throw new Error("Completed graph node is not present in this plan: " + id);
    const node = ordered.find((candidate) => candidate.id === id)!;
    for (const dependency of node.dependencies) {
      if (!completed.has(dependency)) {
        throw new Error("Completed graph node has an incomplete dependency: " + id + " -> " + dependency);
      }
    }
  }
  for (const id of [...inFlight]) {
    if (!known.has(id)) throw new Error("In-flight graph node is not present in this plan: " + id);
    const node = ordered.find((candidate) => candidate.id === id)!;
    if (options.canReplayInFlight?.(node)) {
      inFlight.delete(id);
      continue;
    }
    throw new Error("Graph node has an uncertain in-flight outcome and requires reconciliation before resume: " + id);
  }

  for (const node of ordered) {
    if (completed.has(node.id)) continue;
    options.signal.throwIfAborted();
    for (const dependency of node.dependencies) {
      if (!completed.has(dependency)) {
        throw new Error("Graph dependency was not completed: " + dependency);
      }
    }
    const nextInFlight = new Set(inFlight);
    nextInFlight.add(node.id);
    await options.beforeExecute?.(node, nextInFlight, new Set(completed));
    inFlight.add(node.id);
    try {
      await options.execute(node);
    } catch (error) {
      const retain = options.retainInFlightOnFailure?.(node, error) ?? true;
      if (!retain) {
        inFlight.delete(node.id);
        await options.checkpoint?.(node, new Set(completed), new Set(inFlight));
      }
      throw error;
    }
    completed.add(node.id);
    inFlight.delete(node.id);
    await options.checkpoint?.(node, new Set(completed), new Set(inFlight));
    options.signal.throwIfAborted();
  }
  return completed;
}
