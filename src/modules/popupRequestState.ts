/** 悬停弹窗的串行请求状态。旧请求完成时必须释放锁，再决定是否换到 pending 新词。 */
export function finishPopupRequest<T extends { word: string }>(
  popup: any,
  completedWord: string,
): T | null {
  popup.__hteTranslating = false;
  const pending = popup.__htePending as T | null | undefined;
  popup.__htePending = null;
  return pending && pending.word !== completedWord ? pending : null;
}
