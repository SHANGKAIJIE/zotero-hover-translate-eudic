/** MutationObserver relevance filters shared by reader and highlight observers. */

function isElement(node: Node | null): node is Element {
  return !!node && node.nodeType === 1;
}

function containsIframe(node: Node | null): boolean {
  if (!isElement(node)) return false;
  if (node.tagName.toLowerCase() === "iframe") return true;
  // 叶子元素不可能包含 iframe。React 提交会产生大量小节点（span/div 叶子），
  // 对每个节点做 querySelector("iframe") 全子树搜索会在阅读器挂载时阻塞主线程。
  if (node.childElementCount === 0) return false;
  return !!node.querySelector?.("iframe");
}

/** Reader window collection only changes when an iframe enters/leaves the tree. */
export function mutationsContainIframe(mutations: MutationRecord[]): boolean {
  for (const mutation of mutations) {
    for (const node of [
      ...Array.from(mutation.addedNodes),
      ...Array.from(mutation.removedNodes),
    ]) {
      if (containsIframe(node)) return true;
    }
  }
  return false;
}

/**
 * Return true only for external page mutations. Removing our own highlight is
 * ignored, but a text-layer rebuild (our highlight + PDF nodes) still heals.
 */
export function hasExternalHighlightMutation(
  mutations: MutationRecord[],
  highlightClass: string,
  overlayId: string,
): boolean {
  const isOwnElement = (node: Node | null): boolean => {
    if (!isElement(node)) return false;
    return (
      node.id === overlayId ||
      node.classList.contains(highlightClass) ||
      !!node.closest?.(`.${highlightClass}, #${overlayId}`)
    );
  };
  for (const mutation of mutations) {
    const mutationTarget = mutation.target;
    const target = mutationTarget
      ? isElement(mutationTarget)
        ? mutationTarget
        : mutationTarget.parentElement
      : null;
    if (target && isOwnElement(target)) continue;
    for (const node of [
      ...Array.from(mutation.addedNodes),
      ...Array.from(mutation.removedNodes),
    ]) {
      if (!isOwnElement(node)) return true;
    }
  }
  return false;
}
