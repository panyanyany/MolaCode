// 使用真实工具栏与列表渲染，验收排序和搜索交互。
import { setupSidebarToolbar } from '../../src/ui/sidebar-toolbar';
import { setupSidebarHandlers, renderSessionList, setProjectSearchQuery, showSidebarContextMenu } from '../../src/ui/sidebar';
import { connectionState, sessionState } from '../../src/state';
import { handleServerMessage, setupMessageHandlers } from '../../src/ws/handlers';
document.getElementById('app')!.hidden = false;
// 只记录真实侧边栏发出的操作，禁止连接生产 WebSocket 或实际打开会话。
const opened: string[] = [], sent: unknown[] = [];
connectionState.ws = { readyState: WebSocket.OPEN, send: (value: string) => { sent.push(JSON.parse(value)); } } as unknown as WebSocket;

const projects = [{ id:'toolbar-old', name:'Alpha', path:'/tmp/alpha', sortPriority:200 }, {id:'toolbar-new',name:'Beta',path:'/tmp/beta',sortPriority:100}];
const sessions = [{id:'a1',projectId:'toolbar-old',title:'Alpha old',agent:'codex',updated:'2025-01-01T00:00:00Z'}, {id:'a2',projectId:'toolbar-old',title:'Alpha new',agent:'codex',updated:'2025-02-01T00:00:00Z'}, {id:'b1',projectId:'toolbar-new',title:'Beta newest',agent:'codex',updated:'2026-01-01T00:00:00Z'}];
sessionState.sessions = sessions;
sessionState.currentSessionId = 'a1';
// 此夹具仅接收重命名回执；生产接收处理器负责状态、标题和列表更新。
setupMessageHandlers({ sessionState, chatTitle: document.getElementById('chat-title')!, renderSessionList } as Parameters<typeof setupMessageHandlers>[0]);
(window as any).sidebarFixture = { opened, sent,
  refresh: () => handleServerMessage({ type: 'session_renamed', sessionId: 'b1', title: '后台更新' }),
  receiveRename: (sessionId: string, title: string) => handleServerMessage({ type: 'session_renamed', sessionId, title }),
  acknowledge() {
    const message = sent.at(-1) as { type: string; sessionId: string; title: string };
    if (message?.type !== 'rename_session') throw new Error('没有待确认的重命名请求');
    handleServerMessage({ type: 'session_renamed', sessionId: message.sessionId, title: message.title });
  },
  removeSession(id: string) { sessionState.sessions = sessionState.sessions.filter(session => session.id !== id); renderSessionList(); },
};
setupSidebarHandlers({getProjects:()=>projects,getVisibleSessions:()=>sessionState.sessions,getSelectedAgent:()=> 'codex',getSavedModeForAgent:()=> 'yolo',getSkipDeleteConfirm:()=>false,setPendingProjectSaveCallback:()=>{},openSession:id=>{ opened.push(id); },resetChatView:()=>{},renderWorkspaceInsights:()=>{},showDeleteConfirm:()=>{}});
setupSidebarToolbar({onSearchChange:setProjectSearchQuery,onSortChange:renderSessionList,showMenu:showSidebarContextMenu});
renderSessionList();
