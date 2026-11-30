// Composer 会话控制：权限模式、思考强度和 Codex Provider 的工具栏面板。

import type { AgySessionOptionsMessage } from '../shared/agy-session-options';
import { MODE_CONTROL_OPTIONS } from '../constants';
import {
  getClaudeProviders,
  getNativeProviders,
  getSessionProviderOverride,
  setSessionProviderOverride,
} from '../shared/provider-directory';
import {
  formatOpencodeModelRef,
  getOpencodeEffortVariants,
  getOpencodeProviders,
  normalizeOpencodeModelRef,
} from '../shared/opencode-directory';
import type { OpencodeProviderDirectory } from '../shared/opencode-directory';
import {
  agentSupportsReasoningEffort,
  isOpencodeEffortAvailable,
  reasoningEffortLabel,
  reasoningEffortOptions,
} from '../shared/reasoning-effort';

type SessionControlSession = {
  currentSessionId?: string | null;
  currentAgent?: string | null;
  currentMode?: string | null;
  modeBlockedReason?: string;
  currentModel?: string | null;
  reasoningEffort?: string | null;
  agyOptionsResponse?: AgySessionOptionsMessage;
  codexProviderOverride?: string | null;
  claudeProviderOverride?: string | null;
};

type ProviderDirectory = {
  nativeProviders?: readonly unknown[];
  claudeProviders?: readonly unknown[];
  readError?: { message?: string } | null;
  claudeProvidersReadError?: { message?: string } | null;
} | null | undefined;

/** 计算按钮文案、可用性和菜单项；DOM 只消费这个状态契约。 */
export function getComposerSessionControlState(
  session: SessionControlSession,
  // 两份目录必传：漏传会让按钮文案与面板选项不一致，靠编译期强制而不是注释约定。
  providerDirectory: ProviderDirectory,
  opencodeDirectory: OpencodeProviderDirectory,
) {
  const hasSession = !!session?.currentSessionId;
  const agent = String(session?.currentAgent || '');
  const isCodex = agent === 'codex';
  const isClaude = agent === 'claude';
  const isOpencode = agent === 'opencode';
  // codex 与 claude 共用同一份原生 provider 目录，只是接入协议不同（responses / Anthropic messages）。
  const supportsNativeProvider = isCodex || isClaude;
  // Codex 与 OpenCode 都支持会话级思考强度；claude 等 Agent 继续显示「不支持」。
  const isAgy = agent === 'agy';
  const agyOptions = session?.agyOptionsResponse;
  const agyEffort = agyOptions?.options?.effort;
  const effortSupported = hasSession && (isAgy || agentSupportsReasoningEffort(agent));
  const baseReason = !hasSession ? '先进入会话' : (effortSupported ? '' : '当前 Agent 不支持');
  const currentEffort = (isAgy ? agyEffort?.current : session?.reasoningEffort) || null;
  // OpenCode 的 Max 需要模型在 opencode.json 里声明 variants.max；未声明就置灰，
  // 因为 opencode CLI 对不存在的变体是静默忽略，允许点选等于骗用户。
  // 「实际生效模型」由 shared 层统一解析（会话模型 ?? 配置默认模型），不要在这里自己拼。
  const hasOpencodeEffort = (value: string) => (
    !isOpencode || isOpencodeEffortAvailable(value, getOpencodeEffortVariants(opencodeDirectory, session?.currentModel))
  );
  const effortOptions = isAgy ? agyEffort?.choices ?? [] : reasoningEffortOptions(agent).map((option) => {
    if (!option.value) return { ...option, disabled: false };
    return hasOpencodeEffort(option.value)
      ? { ...option, disabled: false }
      : { ...option, label: `${option.label}（需配置）`, disabled: true };
  });
  // 已保存但当前不可用（例如配置被删）时必须显式标注，否则工具栏显示 Max、面板显示不可用，自相矛盾。
  const currentEffortUnavailable = !!currentEffort && effortSupported && !hasOpencodeEffort(currentEffort);
  // 恢复/切回会话时，档位可能已因配置变化失效；面板里要给出可操作的处理方式，
  // 而不是让用户对着「Max（未生效）」猜为什么。
  const reason = currentEffortUnavailable
    ? '已保存的档位在当前模型未声明，实际按 Default 运行；请重新选择或改回 Default'
    : isAgy && hasSession
      ? (agyOptions?.error || (agyEffort?.choices.length ? '' : (agyOptions?.options ? '原生会话未公布可选思考强度。' : '正在读取 Antigravity 思考强度选项…')))
      : baseReason;
  // 字段名与读写规则由 shared 层统一决定，这里不判断「哪个 agent 用哪个字段」。
  const providerOverride = getSessionProviderOverride(session, agent);
  const nativeProviderReadError = providerDirectory?.readError
    ? `Codex Provider 配置不可读：${providerDirectory.readError.message || '未知错误'}`
    : '';
  const claudeProviderReadError = providerDirectory?.claudeProvidersReadError
    ? `Claude Provider 档案不可读：${providerDirectory.claudeProvidersReadError.message || '未知错误'}`
    : '';
  const nativeProviders = getNativeProviders(providerDirectory);
  // claude 的 Provider 是 ~/.claude/settings.<id>.json 档案，与 codex 的原生 provider 目录无关。
  const claudeProviders = getClaudeProviders(providerDirectory);
  const providerList = isClaude ? claudeProviders : nativeProviders;
  const providerReadError = isClaude ? claudeProviderReadError : nativeProviderReadError;
  const providerMissing = !!providerOverride && !providerList.includes(providerOverride);
  // OpenCode 没有独立的 provider 开关：provider 就是会话模型 `provider/model` 的前缀。
  const opencodeProviders = getOpencodeProviders(opencodeDirectory);
  const opencodeReadError = opencodeDirectory?.readError
    ? `OpenCode 配置不可读：${opencodeDirectory.readError.message || '未知错误'}`
    : '';
  const opencodeModelRef = normalizeOpencodeModelRef(session?.currentModel);
  const opencodeProviderId = opencodeModelRef?.provider || null;
  const opencodeProvider = opencodeProviders.find((provider) => provider.id === opencodeProviderId) || null;
  const opencodeProviderMissing = !!opencodeProviderId && !opencodeProvider;
  const providerEnabled = hasSession && (
    (isCodex)
    || (isClaude && claudeProviders.length > 0)
    || (isOpencode && opencodeProviders.length > 0)
  );
  const providerOptions = isOpencode
    ? [
      { value: null, label: '跟随 OpenCode 默认' },
      ...opencodeProviders.map((provider) => ({ value: provider.id, label: provider.name })),
      ...(opencodeProviderMissing ? [{ value: opencodeProviderId, label: `${opencodeProviderId}（缺失）`, disabled: true }] : []),
    ]
    : [
      { value: null, label: isClaude ? '跟随 Claude 设置' : '本机默认' },
      ...providerList.map((provider) => ({ value: provider, label: provider })),
      ...(providerMissing ? [{ value: providerOverride, label: `${providerOverride}（缺失）`, disabled: true }] : []),
    ];
  // 工具栏已有图标承载控件含义；按钮文本只显示当前值，避免移动端横向挤压。
  const modeDisplayValue = labelMode(session?.currentMode || 'yolo');
  const effortDisplayValue = !hasSession
    ? reason
    : effortSupported
      ? (isAgy ? (agyEffort?.choices.find(choice => choice.value === currentEffort)?.label || currentEffort || '选择') : `${labelEffort(currentEffort, agent)}${currentEffortUnavailable ? '（未生效）' : ''}`)
      : '不支持';
  const nativeProviderDisplayValue = providerReadError
    ? '配置不可读'
    : (providerMissing
        ? `${providerOverride}（缺失）`
        : (providerOverride || (isClaude ? '跟随 Claude 设置' : '本机默认')));
  const opencodeProviderDisplayValue = opencodeReadError
    ? '配置不可读'
    : (opencodeProviderMissing ? `${opencodeProviderId}（缺失）` : (opencodeProvider?.name || '跟随默认'));
  const providerDisplayValue = !hasSession
    ? (isOpencode ? '先进入 OpenCode 会话' : (isClaude ? '先进入 Claude 会话' : '先进入 Codex 会话'))
    : isOpencode
      ? (opencodeProviders.length > 0 ? opencodeProviderDisplayValue : '无 Provider')
      : (supportsNativeProvider ? nativeProviderDisplayValue : '当前 Agent 不支持');
  const providerReason = !hasSession
    ? (isOpencode ? '先进入 OpenCode 会话' : (isClaude ? '先进入 Claude 会话' : '先进入 Codex 会话'))
    : isOpencode
      ? (opencodeReadError || (opencodeProviders.length > 0 ? '' : '未找到 OpenCode Provider'))
      : (providerReadError
        || (isClaude
          ? (claudeProviders.length > 0 || providerOverride ? '' : '未找到 Claude Provider 档案')
          : (isCodex ? '' : '当前 Agent 不支持')));
  const providerPanelTitle = isOpencode ? 'OpenCode Provider' : (isClaude ? 'Claude Provider' : 'Codex Provider');
  // 错误示范：不要把“Provider: Xcode”这类前缀塞回 displayValue；
  // 控件名语境必须放在 ariaLabel，否则移动端按钮会被前缀挤宽。
  const effortAriaLabel = `思考强度：${effortDisplayValue}`;
  const providerAriaLabel = `${providerPanelTitle}：${providerDisplayValue}`;
  const modeAriaLabel = `权限模式：${modeDisplayValue}`;

  return {
    mode: {
      enabled: !session?.modeBlockedReason,
      reason: session?.modeBlockedReason || '',
      displayValue: modeDisplayValue,
      ariaLabel: modeAriaLabel,
      options: MODE_CONTROL_OPTIONS,
      currentValue: session?.currentMode || 'yolo',
    },
    effort: {
      enabled: effortSupported,
      reason,
      displayValue: effortDisplayValue,
      ariaLabel: effortAriaLabel,
      options: effortOptions,
      currentValue: currentEffort,
    },
    provider: {
      enabled: providerEnabled && !providerReadError,
      reason: providerReason,
      panelTitle: providerPanelTitle,
      displayValue: providerDisplayValue,
      ariaLabel: providerAriaLabel,
      options: providerOptions,
      currentValue: isOpencode ? opencodeProviderId : providerOverride,
      missing: isOpencode ? opencodeProviderMissing : providerMissing,
      nativeProviders,
      claudeProviders,
      opencodeProviders,
    },
  };
}

function labelMode(value: string): string {
  return MODE_CONTROL_OPTIONS.find((option) => option.value === value)?.label || value;
}

function labelEffort(value: string | null, agent: string): string {
  return reasoningEffortLabel(value, agent);
}

type ComposerControlDeps = {
  sessionModelOptions?: Pick<ReturnType<typeof import('./session-model-options').createSessionModelOptions>, 'refresh' | 'select'>;
  modeButton: HTMLElement | null;
  modeLabel: HTMLElement | null;
  modePanel: HTMLElement | null;
  effortButton: HTMLElement | null;
  effortLabel: HTMLElement | null;
  effortPanel: HTMLElement | null;
  providerButton?: HTMLElement | null;
  providerLabel?: HTMLElement | null;
  providerPanel?: HTMLElement | null;
  providerDirectory?: ProviderDirectory | (() => ProviderDirectory);
  opencodeProviderDirectory?: OpencodeProviderDirectory | (() => OpencodeProviderDirectory);
  sessionState: SessionControlSession;
  send: (payload: any) => void;
  onModeChange: (mode: string) => void;
  onBeforeToggle?: (panelId: 'mode' | 'effort' | 'provider') => void;
  /** 面板展开时按需重新拉取 opencode 目录，让刚改的 variants 立刻可见。 */
  onRequestOpencodeDirectory?: () => void;
};

export type ComposerSessionControlsApi = {
  update: () => void;
  applyServerReasoningEffort: (sessionId: string | null, effort: string | null) => boolean;
  applyServerProvider: (sessionId: string | null, provider: string | null) => boolean;
  closePanel: (panelId: 'mode' | 'effort' | 'provider') => void;
  closePanels: () => void;
};

/** 创建三个互斥面板；Provider 不做本地乐观更新。 */
export function createComposerSessionControls(deps: ComposerControlDeps): ComposerSessionControlsApi {
  function getProviderDirectory(): ProviderDirectory {
    return typeof deps.providerDirectory === 'function' ? deps.providerDirectory() : deps.providerDirectory;
  }

  function getOpencodeDirectory(): OpencodeProviderDirectory {
    return typeof deps.opencodeProviderDirectory === 'function'
      ? deps.opencodeProviderDirectory()
      : deps.opencodeProviderDirectory;
  }

  function renderPanel(
    panel: HTMLElement | null,
    title: string,
    options: ReadonlyArray<{ value: any; label: string; disabled?: boolean }>,
    currentValue: any,
    enabled: boolean,
    reason = '',
    attr = '',
    onClick?: (value: any) => void,
  ): void {
    if (!panel) return;
    // Provider 名称来自外部 Codex 配置；这里必须用 textContent 渲染，禁止回退到 innerHTML 拼接。
    const header = document.createElement('div');
    header.className = 'quick-message-panel-header';
    const titleElement = document.createElement('span');
    titleElement.className = 'quick-message-panel-title';
    titleElement.textContent = title;
    header.appendChild(titleElement);

    const optionsElement = document.createElement('div');
    optionsElement.className = `composer-session-options${enabled ? '' : ' disabled'}`;
    for (const option of options) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `quick-message-chip composer-session-option${option.value === currentValue ? ' active' : ''}`;
      // 缺失项在面板里直接置灰，避免「点击后静默无反馈」。
      button.disabled = !enabled || option.disabled === true;
      button.setAttribute(attr, String(option.value));
      const label = document.createElement('span');
      label.className = 'model-option-label';
      label.textContent = `${option.label}${option.value === currentValue ? ' ✓' : ''}`;
      button.appendChild(label);
      if (enabled && !option.disabled) {
        button.addEventListener('click', (event) => {
          event.stopPropagation();
          const raw = button.getAttribute(attr);
          onClick?.(raw === 'null' || raw === '' ? null : raw);
          closePanel(panel);
        });
      }
      optionsElement.appendChild(button);
    }
    if (!enabled) {
      const disabledReason = document.createElement('div');
      disabledReason.className = 'composer-session-disabled-reason';
      disabledReason.textContent = reason;
      optionsElement.appendChild(disabledReason);
    }

    const hint = document.createElement('div');
    hint.className = 'quick-message-panel-hint';
    // reason 在可用时也可能承载「已保存但未生效」这类恢复提示，不能只在 disabled 时展示。
    hint.textContent = enabled ? (reason || '选择后立即生效 · Esc 关闭') : reason;
    panel.replaceChildren(header, optionsElement, hint);
  }

  function closePanel(panel: HTMLElement | null): void {
    if (panel) panel.hidden = true;
  }

  function isOpen(panel: HTMLElement | null): boolean {
    return !!panel && !panel.hidden;
  }

  function renderModePanel(): void {
    const state = getComposerSessionControlState(deps.sessionState, null, null);
    renderPanel(
      deps.modePanel,
      '权限模式',
      state.mode.options,
      state.mode.currentValue,
      state.mode.enabled,
      state.mode.reason,
      'data-mode-value',
      (mode) => deps.onModeChange(String(mode)),
    );
  }

  function renderEffortPanel(): void {
    // OpenCode 的档位可用性取决于模型声明的 variants，这里必须传目录，
    // 否则面板会把 Max 误判为未配置（与工具栏文案不一致）。
    const state = getComposerSessionControlState(deps.sessionState, null, getOpencodeDirectory());
    renderPanel(
      deps.effortPanel,
      '思考强度',
      state.effort.options,
      state.effort.currentValue,
      state.effort.enabled,
      state.effort.reason,
      'data-effort-value',
      (effort) => {
        if (!deps.sessionState.currentSessionId) return;
        if (deps.sessionState.currentAgent === 'agy') {
          deps.sessionModelOptions?.select('effort', effort);
          return;
        }
        // 不做乐观更新；只有服务端 reasoning_effort_changed 回显后才允许按钮变值。
        deps.send({
          type: 'set_session_reasoning_effort',
          sessionId: deps.sessionState.currentSessionId,
          agent: deps.sessionState.currentAgent || 'codex',
          reasoningEffort: effort,
        });
      },
    );
  }

  function renderProviderPanel(): void {
    const state = getComposerSessionControlState(deps.sessionState, getProviderDirectory(), getOpencodeDirectory());
    renderPanel(
      deps.providerPanel,
      state.provider.panelTitle,
      state.provider.options,
      state.provider.currentValue,
      state.provider.enabled,
      state.provider.reason,
      'data-provider-value',
      (provider) => {
        if (!deps.sessionState.currentSessionId) return;
        // OpenCode 的 provider 就是模型前缀：选中 provider 后落到该 provider 的首个声明模型。
        if (String(deps.sessionState.currentAgent || '') === 'opencode') {
          // 「跟随 OpenCode 默认」清空会话模型，由 opencode 自己的配置决定模型。
          if (provider === null) {
            deps.send({
              type: 'set_session_model',
              sessionId: deps.sessionState.currentSessionId,
              agent: 'opencode',
              model: 'default',
            });
            return;
          }
          const target = getOpencodeProviders(getOpencodeDirectory())
            .find((item) => item.id === provider);
          // 缺失项已在面板禁用；目录在渲染与点击之间被外部改写时才可能找不到。
          if (!target) return;
          const nextModel = formatOpencodeModelRef(target.id, target.models[0]);
          // 投影层保证 id 与 models[0] 非空；这里防御的是投影规则被改坏的回归。
          if (!nextModel) return;
          deps.send({
            type: 'set_session_model',
            sessionId: deps.sessionState.currentSessionId,
            agent: 'opencode',
            model: nextModel,
          });
          return;
        }
        // 不做乐观更新；只有 codex_provider_changed 权威回显后才改变按钮值。
        deps.send({
          type: 'set_session_provider',
          sessionId: deps.sessionState.currentSessionId,
          agent: deps.sessionState.currentAgent || 'codex',
          provider,
        });
      },
    );
  }

  function update(): void {
    // 错误示范：这里漏传目录会让按钮文案/禁用态与面板选项不一致（OpenCode 会话曾显示成「无 Provider」）。
    const state = getComposerSessionControlState(deps.sessionState, getProviderDirectory(), getOpencodeDirectory());
    if (deps.modeLabel) deps.modeLabel.textContent = state.mode.displayValue;
    if (deps.effortLabel) deps.effortLabel.textContent = state.effort.displayValue;
    if (deps.providerLabel) deps.providerLabel.textContent = state.provider.displayValue;
    deps.modeButton?.setAttribute('aria-label', state.mode.ariaLabel);
    deps.effortButton?.setAttribute('aria-label', state.effort.ariaLabel);
    deps.providerButton?.setAttribute('aria-label', state.provider.ariaLabel);
    if (deps.effortButton) {
      const button = deps.effortButton as HTMLButtonElement;
      button.disabled = !state.effort.enabled;
      button.setAttribute('aria-disabled', String(!state.effort.enabled));
      button.title = state.effort.enabled ? '选择思考强度' : `思考强度：${state.effort.reason}`;
      button.classList.toggle('control-disabled', !state.effort.enabled);
    }
    if (deps.providerButton) {
      const button = deps.providerButton as HTMLButtonElement;
      button.disabled = !state.provider.enabled;
      button.setAttribute('aria-disabled', String(!state.provider.enabled));
      button.title = state.provider.enabled
        ? `选择当前会话 ${state.provider.panelTitle}`
        : `${state.provider.panelTitle}：${state.provider.reason}`;
      button.classList.toggle('control-disabled', !state.provider.enabled);
    }
    if (isOpen(deps.modePanel)) renderModePanel();
    if (isOpen(deps.effortPanel)) renderEffortPanel();
    if (isOpen(deps.providerPanel)) renderProviderPanel();
  }

  function closePanels(): void {
    closePanel(deps.modePanel);
    closePanel(deps.effortPanel);
    closePanel(deps.providerPanel);
  }

  deps.modeButton?.addEventListener('click', (event) => {
    event.stopPropagation();
    deps.onBeforeToggle?.('mode');
    if (isOpen(deps.modePanel)) {
      closePanels();
    } else {
      closePanels();
      renderModePanel();
      if (deps.modePanel) deps.modePanel.hidden = false;
    }
  });

  deps.effortButton?.addEventListener('click', (event) => {
    event.stopPropagation();
    if (!getComposerSessionControlState(deps.sessionState, null, null).effort.enabled) return;
    deps.onBeforeToggle?.('effort');
    if (isOpen(deps.effortPanel)) {
      closePanels();
    } else {
      closePanels();
      // 目录只在认证时拉过一次；用户刚在 opencode.json 里加完 variants 时，必须重新拉取才看得到。
      // 这是异步请求，首帧会用旧目录渲染一次，响应到达后 update() 再纠正。
      if (deps.sessionState.currentAgent === 'agy') {
        deps.sessionModelOptions?.refresh();
      } else if (deps.sessionState.currentAgent === 'opencode') deps.onRequestOpencodeDirectory?.();
      renderEffortPanel();
      if (deps.effortPanel) deps.effortPanel.hidden = false;
    }
  });

  deps.providerButton?.addEventListener('click', (event) => {
    event.stopPropagation();
    if (!getComposerSessionControlState(deps.sessionState, getProviderDirectory(), getOpencodeDirectory()).provider.enabled) return;
    deps.onBeforeToggle?.('provider');
    if (isOpen(deps.providerPanel)) {
      closePanels();
    } else {
      closePanels();
      renderProviderPanel();
      if (deps.providerPanel) deps.providerPanel.hidden = false;
    }
  });

  document.addEventListener('click', (event) => {
    const target = event.target as Node | null;
    if (!target) return;
    for (const [button, panel] of [
      [deps.modeButton, deps.modePanel],
      [deps.effortButton, deps.effortPanel],
      [deps.providerButton, deps.providerPanel],
    ] as const) {
      if (!isOpen(panel)) continue;
      if (panel?.contains(target) || button?.contains(target)) continue;
      closePanel(panel);
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closePanels();
  });

  return {
    update,
    closePanel(panelId: 'mode' | 'effort' | 'provider'): void {
      if (panelId === 'mode') closePanel(deps.modePanel);
      if (panelId === 'effort') closePanel(deps.effortPanel);
      if (panelId === 'provider') closePanel(deps.providerPanel);
    },
    closePanels,
    applyServerReasoningEffort(sessionId: string | null, effort: string | null): boolean {
      if (!sessionId || sessionId !== deps.sessionState.currentSessionId) return false;
      deps.sessionState.reasoningEffort = effort;
      update();
      return true;
    },
    applyServerProvider(sessionId: string | null, provider: string | null): boolean {
      if (!sessionId || sessionId !== deps.sessionState.currentSessionId) return false;
      setSessionProviderOverride(deps.sessionState, String(deps.sessionState.currentAgent || ''), provider);
      update();
      return true;
    },
  };
}
