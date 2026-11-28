import type { SessionDiagnosticsRuntime } from './session-diagnostics-runtime';

let installed: SessionDiagnosticsRuntime | null = null;

/** 调试面板只观察无副作用注册表，不能反向加载认证状态及数据库运行时。 */
export function getSessionDiagnosticsRuntime(): SessionDiagnosticsRuntime | null { return installed; }

/** 只有应用运行时负责安装和移除，面板不能创建第二个实例。 */
export function setSessionDiagnosticsRuntime(runtime: SessionDiagnosticsRuntime | null): void { installed = runtime; }
