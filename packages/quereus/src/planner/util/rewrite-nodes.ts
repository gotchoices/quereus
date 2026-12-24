import type { PlanNode } from '../nodes/plan-node.js';

/**
 * `root` with `replace` applied to every node under it (itself included), children
 * first. `replace` receives the node as it stood in `root` and that node over its
 * already-rewritten children (the same object when no child changed), and returns
 * whichever node should stand in its place.
 *
 * Only the ancestors of a replaced node are re-minted, each once, so a subtree shared
 * by several parents (a CTE body) stays shared; `root` itself comes back when nothing
 * was replaced. Iterative post-order, so a deep plan cannot overflow the native stack.
 */
export function rewriteNodes(
	root: PlanNode,
	replace: (original: PlanNode, rebuilt: PlanNode) => PlanNode,
): PlanNode {
	const rewritten = new Map<PlanNode, PlanNode>();
	const stack: Array<{ node: PlanNode; expanded: boolean }> = [{ node: root, expanded: false }];
	while (stack.length > 0) {
		const top = stack[stack.length - 1];
		if (rewritten.has(top.node)) {
			stack.pop();
			continue;
		}
		const children = top.node.getChildren();
		if (!top.expanded) {
			top.expanded = true;
			for (const child of children) {
				if (!rewritten.has(child)) stack.push({ node: child, expanded: false });
			}
			continue;
		}
		stack.pop();
		const newChildren = children.map(child => rewritten.get(child) ?? child);
		const rebuilt = newChildren.some((child, i) => child !== children[i])
			? top.node.withChildren(newChildren)
			: top.node;
		rewritten.set(top.node, replace(top.node, rebuilt));
	}
	return rewritten.get(root)!;
}
