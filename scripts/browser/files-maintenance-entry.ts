import { setupChatFileWorkspace } from '../../src/ui/files/integration';
import { connectionState, sessionState, setProjects } from '../../src/state';
import { renderPlaintextFilePaths } from '../../src/ui/files/path-markup';
import { stampMessageFileContext } from '../../src/ui/files/current-context';

/** 隔离站使用真实面板、上下文订阅和路径工具栏，不连接 Agent 或生产会话。 */
async function main() {
  const config = await (await fetch('/fixture-config')).json();
  connectionState.authToken = 'files-maintenance-test';
  setProjects(config.projects);
  sessionState.sessions = config.projects.map(project => ({ id: project.id, projectId: project.id, agent: 'codex' }));
  const switchProject = (id: string) => {
    sessionState.currentSessionId = id;
    sessionState.currentCwd = config.projects.find(project => project.id === id).path;
  };
  switchProject('one');
  document.getElementById('app').hidden = false;
  document.getElementById('login-overlay').hidden = true;
  const panel = setupChatFileWorkspace();
  const message = document.createElement('div'); message.className = 'msg user'; stampMessageFileContext(message);
  message.innerHTML = renderPlaintextFilePaths('查看 alias/note.ts\n> ```ts\n> alias/excluded.ts\n> ```');
  document.getElementById('messages').replaceChildren(message);
  Object.assign(window, { FilesMaintenance: { ...config, panel, switchProject, setToken(token: string) { connectionState.authToken = token; }, addPaths() {
    const media = document.createElement('div'); media.className = 'msg assistant'; stampMessageFileContext(media);
    media.innerHTML = renderPlaintextFilePaths('`clip.mp4`\n`large-video.mp4`\n`large.txt`');
    document.getElementById('messages').append(media);
  } } });
}
void main();
