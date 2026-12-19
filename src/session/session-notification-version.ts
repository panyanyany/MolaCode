/** 判断另一个来源的通知版是否证明当前正文已过期。 */
export function isSessionBodyNotificationVersionStale(bodyVersion: unknown, confirmedVersion: unknown): boolean {
  if (!Number.isSafeInteger(confirmedVersion)) return false;
  const knownBodyVersion = Number.isSafeInteger(bodyVersion) ? Number(bodyVersion) : 0;
  return Number(confirmedVersion) > knownBodyVersion;
}

/** 旧 peer 缺字段时兼容原协议；peer 有通知版而旧缓存无版本时必须重取正文。 */
export function matchesConfirmedSessionNotificationVersion(bodyVersion: unknown, confirmedVersion: unknown): boolean {
  if (!Number.isSafeInteger(confirmedVersion)) return true;
  if (!Number.isSafeInteger(bodyVersion)) return false;
  return Number(bodyVersion) === Number(confirmedVersion);
}
