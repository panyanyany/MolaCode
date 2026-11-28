import { sanitizeTrafficData } from '../shared/traffic-recording';

/** 初态由运行入口注入；这里只做凭据清理及缺失声明，不读取生产状态。 */
export function prepareRecordingInitialState(provider: () => unknown, onFailure?: (cause: unknown) => void) {
  try {
    const clean = sanitizeTrafficData(provider());
    const valid = clean.value && typeof clean.value === 'object' && !Array.isArray(clean.value) && Object.keys(clean.value).length;
    const gaps = valid ? (clean.value as { recordingGaps?: unknown }).recordingGaps : undefined;
    return { value: valid ? clean.value : { missing: true }, incomplete: [...clean.incomplete,
      ...(Array.isArray(gaps) ? gaps.filter((gap): gap is string => typeof gap === 'string') : []), ...(!valid ? ['missing-initial-state'] : [])] };
  } catch (cause) {
    onFailure?.(cause);
    return { value: { missing: true }, incomplete: ['initial-state-failed'] };
  }
}
