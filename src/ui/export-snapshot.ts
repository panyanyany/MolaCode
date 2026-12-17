/** 非当前会话从认证快照和历史页拼装，绝不切换 viewer 或写入当前聊天缓存。 */
export async function fetchExportSnapshot(sessionId: string, getToken: () => string | null) {
  const token = getToken();
  const url = '/api/sessions/' + encodeURIComponent(sessionId);
  const failed = () => new Error('导出会话不可用或已更新，请重试');
  async function get(suffix: string) {
    if (!token || token !== getToken()) throw failed();
    const response = await fetch(url + suffix, {
      headers: { Authorization: 'Bearer ' + token }, cache: 'no-store', signal: AbortSignal.timeout(45_000),
    });
    if (!response.ok) throw failed();
    const body = await response.json();
    if (token !== getToken()) throw failed();
    return body;
  }

  const { snapshot } = await get('/snapshot?reason=export');
  if (snapshot?.sessionId !== sessionId || !Array.isArray(snapshot.messages) || snapshot.projection) throw failed();
  const pages = [snapshot.messages];
  let before = snapshot.historyTotal - snapshot.messages.length;
  if (!Number.isSafeInteger(before) || before < 0) throw failed();
  while (before > 0) {
    const page = await get('/export-history?before=' + before);
    // 若导出期间发生截断或消息更新，宁可提示重试，也不把两个版本拼成一个文件。
    if (page.sessionId !== sessionId || page.updated !== snapshot.updated ||
        page.eventSequence !== snapshot.eventSequence || page.end !== before ||
        !Number.isSafeInteger(page.start) || page.start < 0 || page.start >= before ||
        !Array.isArray(page.messages) || page.messages.length !== before - page.start) throw failed();
    pages.push(page.messages);
    before = page.start;
  }
  return { ...snapshot, messages: pages.reverse().flat(), historyPending: false, historyBuffered: snapshot.historyTotal, complete: true };
}
