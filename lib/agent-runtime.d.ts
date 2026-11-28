export function createAgentRuntime(deps: any): {
  buildClaudeSpawnSpec: (session: any, options?: any) => any;
  buildCodexSpawnSpec: (session: any, options?: any) => any;
  processRuntimeEvent: (entry: any, event: any, sessionId: string) => void;
};
