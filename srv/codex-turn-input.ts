/** 已由附件存储校验解析的本地图片，不能直接使用浏览器传入的路径。 */
export type CodexResolvedImage = { path: string };

/** 回合请求用具名字段跨层传递，避免图片参数漏传或错位。 */
export type CodexTurnRequest = {
  text: string;
  clientMessageId: string;
  attachments: CodexResolvedImage[];
  skills?: { name: string; path: string }[];
  carryover?: {
    messages: Array<{ role: 'user' | 'assistant'; content: string }>;
    fallbackText: string;
  };
};

/** 只投影服务端目录解析出的名称和路径，保留用户文字里的可见引用。 */
export function buildCodexSkillInputs(skills: CodexTurnRequest['skills']) {
  return (skills || []).map(({ name, path }) => ({ type: 'skill', name, path }));
}

/** 图片与文字共享原生协议输入；纯图片不需要空文字项。 */
export function buildCodexTurnInput(request: CodexTurnRequest) {
  return [
    ...(request.text ? [{ type: 'text', text: request.text, textElements: [] }] : []),
    ...request.attachments.map(({ path }) => ({ type: 'localImage', path })),
    ...buildCodexSkillInputs(request.skills),
  ];
}
