/** 原生生图是独立的可见产物，不能和普通工具日志一起折叠或截断。 */
export function isImageGenerationKind(kind: unknown): boolean {
  return kind === 'imageGeneration' || kind === 'image_generation';
}

/** 只暴露会话和工具身份；磁盘路径及认证 token 均不进入图片 URL。 */
export function generatedImageUrl(sessionId: string, toolId: string): string {
  return `/api/generated-images/${encodeURIComponent(sessionId)}/${encodeURIComponent(toolId)}`;
}
