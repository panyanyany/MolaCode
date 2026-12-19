import type { RuntimeEntryLike } from './process-runner-types';

/** 主动停止的标记和回滚都绑定到同一运行条目与本次请求。 */
export function markUserAbort(entry: RuntimeEntryLike, isCurrent: () => boolean = () => true) {
  const token = {};
  entry.userAbortRequestToken = token;
  entry.userAbortRequested = true;
  return () => {
    if (!isCurrent() || entry.userAbortRequestToken !== token) return;
    entry.userAbortRequested = false;
    delete (entry as any).userAbortRequestToken;
  };
}
