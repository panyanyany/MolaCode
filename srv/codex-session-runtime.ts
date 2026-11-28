import {
  getNativeProviders,
  normalizeSessionProvider,
} from '../src/shared/provider-directory';

// 保留既有服务端导入边界；新代码可直接使用共享纯函数模块。
export { getNativeProviders, normalizeSessionProvider };

export type CodexRuntimeSource =
  | { mode: 'local' }
  | { mode: 'native_provider'; provider: string };

export type CodexSessionRuntimeResolution =
  | CodexRuntimeSource
  | { error: string };

export type NativeProviderDirectory = {
  nativeProviders?: readonly unknown[];
  readError?: {
    message?: string;
  } | null;
} | null | undefined;

/** 判断已 normalize 的会话 Provider 是否仍存在于本机 Codex 配置。 */
export function isNativeProviderAvailable(
  provider: string,
  directory: NativeProviderDirectory,
): boolean {
  return getNativeProviders(directory).includes(provider);
}

/**
 * 解析 Codex 会话实际使用的渠道：会话覆盖优先，没有覆盖一律走本机默认（local）。
 * 全局「Codex 渠道」已移除，因此本函数只依赖会话自身与本机 provider 目录。
 * 会话覆盖指向已消失 Provider 时返回显式 error，不允许调用方静默回退本机默认。
 */
export function resolveCodexSessionRuntimeSource(
  session: { agent?: unknown; codexProviderOverride?: unknown } | null | undefined,
  providerDirectory?: NativeProviderDirectory,
): CodexSessionRuntimeResolution {
  const provider = normalizeSessionProvider(session?.codexProviderOverride);
  if (session?.agent === 'codex' && provider) {
    if (providerDirectory?.readError) {
      return { error: `Codex 原生 Provider 配置不可读: ${providerDirectory.readError.message || '未知错误'}` };
    }
    if (!isNativeProviderAvailable(provider, providerDirectory)) {
      return { error: `原生 Provider 不存在: ${provider}` };
    }
    return { mode: 'native_provider', provider };
  }
  return { mode: 'local' };
}

/** 稳定表示 runtime 渠道；app-server 用它判断下一轮是否需要重启进程。 */
export function codexRuntimeSourceSignature(source: CodexSessionRuntimeResolution | null): string {
  return JSON.stringify(source || { mode: 'local' });
}
