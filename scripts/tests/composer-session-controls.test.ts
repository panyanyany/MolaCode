import assert from 'node:assert/strict';
import test from 'node:test';

import { createToolbarPanelCoordinator } from '../../src/ui/toolbar-panel-controller';

type Listener = (event?: any) => void;

class FakeControlElement {
  hidden = false;
  textContent = '';
  title = '';
  disabled = false;
  readonly children: FakeControlElement[] = [];
  classList = {
    contains: (name: string) => this.className.split(/\s+/).includes(name),
    toggle() {},
  };
  className = '';
  private readonly listeners = new Map<string, Listener[]>();
  readonly attributes = new Map<string, string>();

  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) || []), listener]);
  }

  dispatch(type: string) {
    for (const listener of this.listeners.get(type) || []) {
      listener({ stopPropagation() {} });
    }
  }

  set innerHTML(value: string) {
    // renderPanel 后只查询选项；这里保持空列表即可聚焦控制器行为。
    this.renderedHtml = value;
  }

  get innerHTML() {
    return this.renderedHtml;
  }

  private renderedHtml = '';

  querySelectorAll() {
    return this.children.flatMap((child) => (
      child.classList.contains?.('composer-session-option')
        ? [child, ...child.querySelectorAll()]
        : child.querySelectorAll()
    ));
  }

  contains() {
    return false;
  }

  appendChild(child: FakeControlElement) {
    this.children.push(child);
    return child;
  }

  replaceChildren(...children: FakeControlElement[]) {
    this.children.splice(0, this.children.length, ...children);
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
}

function installControlDom() {
  globalThis.document = {
    addEventListener() {},
    removeEventListener() {},
    createElement: () => new FakeControlElement(),
  } as any;
}

test('无会话时模式可用而思考强度置灰', async () => {
  globalThis.location ||= { protocol: 'http:', host: 'localhost' } as Location;
  const { getComposerSessionControlState } = await import('../../src/ui/composer-session-controls');
  const state = getComposerSessionControlState({ currentSessionId: null }, null, null);

  assert.equal(state.effort.enabled, false);
  assert.equal(state.effort.reason, '先进入会话');
  assert.equal(state.effort.displayValue, '先进入会话');
  assert.equal(state.effort.ariaLabel, '思考强度：先进入会话');
});

test('不支持思考强度的 Agent 显示不可用原因', async () => {
  globalThis.location ||= { protocol: 'http:', host: 'localhost' } as Location;
  const { getComposerSessionControlState } = await import('../../src/ui/composer-session-controls');
  const state = getComposerSessionControlState({
    currentSessionId: 'session-1',
    currentAgent: 'claude',
    reasoningEffort: 'high',
  }, null, null);

  assert.equal(state.effort.enabled, false);
  assert.equal(state.effort.reason, '当前 Agent 不支持');
  assert.equal(state.effort.displayValue, '不支持');
  assert.equal(state.effort.ariaLabel, '思考强度：不支持');
});

test('OpenCode 会话提供四档强度，未声明的 Max 置灰', async () => {
  globalThis.location ||= { protocol: 'http:', host: 'localhost' } as Location;
  const { getComposerSessionControlState } = await import('../../src/ui/composer-session-controls');
  const directory = {
    providers: [{ id: 'deepseek', name: 'DeepSeek', models: ['deepseek-flash'] }],
    modelVariants: {},
  };
  const state = getComposerSessionControlState({
    currentSessionId: 'session-1',
    currentAgent: 'opencode',
    currentModel: 'deepseek/deepseek-flash',
    reasoningEffort: 'high',
  }, null, directory);

  assert.equal(state.effort.enabled, true);
  assert.equal(state.effort.displayValue, 'High');
  assert.deepEqual(state.effort.options.map((option: any) => option.value), [null, 'low', 'high', 'max']);
  // 未声明 variants.max 时 opencode CLI 会静默忽略该值，因此面板必须置灰并说明原因。
  const max = state.effort.options.find((option: any) => option.value === 'max') as any;
  assert.equal(max.disabled, true);
  assert.equal(max.label, 'Max（需配置）');

  const declared = getComposerSessionControlState({
    currentSessionId: 'session-1',
    currentAgent: 'opencode',
    currentModel: 'deepseek/deepseek-flash',
    reasoningEffort: 'max',
  }, null, { ...directory, modelVariants: { 'deepseek/deepseek-flash': ['max'] } });
  assert.equal(declared.effort.displayValue, 'Max');
  assert.equal((declared.effort.options.find((option: any) => option.value === 'max') as any).disabled, false);
});

// RE-01：会话选择「跟随默认」时，档位可用性必须按配置里的默认模型判断。
// 错误示范：空 model 直接查表得空 variants → Max 被误置灰（服务端随后却能保存），两侧结论不一致。
test('OpenCode 跟随默认模型时按默认模型声明判断档位', async () => {
  globalThis.location ||= { protocol: 'http:', host: 'localhost' } as Location;
  const { getComposerSessionControlState } = await import('../../src/ui/composer-session-controls');
  const directory = {
    providers: [{ id: 'deepseek', name: 'DeepSeek', models: ['deepseek-flash'] }],
    defaultModel: 'deepseek/deepseek-flash',
    modelVariants: { 'deepseek/deepseek-flash': ['max'] },
  };
  const state = getComposerSessionControlState({
    currentSessionId: 'session-1',
    currentAgent: 'opencode',
    currentModel: null,
    reasoningEffort: 'max',
  }, null, directory);

  assert.equal(state.effort.displayValue, 'Max');
  assert.equal((state.effort.options.find((option: any) => option.value === 'max') as any).disabled, false);
});

// RE-05：配置被删后，已保存档位仍留在会话里；工具栏必须显式标注，不能继续显示成「正在生效」。
test('已保存但当前不可用的档位标注未生效', async () => {
  globalThis.location ||= { protocol: 'http:', host: 'localhost' } as Location;
  const { getComposerSessionControlState } = await import('../../src/ui/composer-session-controls');
  const state = getComposerSessionControlState({
    currentSessionId: 'session-1',
    currentAgent: 'opencode',
    currentModel: 'deepseek/deepseek-flash',
    reasoningEffort: 'max',
  }, null, {
    providers: [{ id: 'deepseek', name: 'DeepSeek', models: ['deepseek-flash'] }],
    modelVariants: {},
  });

  assert.equal(state.effort.displayValue, 'Max（未生效）');
  assert.equal((state.effort.options.find((option: any) => option.value === 'max') as any).disabled, true);
});

test('Codex 会话回显服务端思考强度', async () => {
  globalThis.location ||= { protocol: 'http:', host: 'localhost' } as Location;
  const { getComposerSessionControlState } = await import('../../src/ui/composer-session-controls');
  const state = getComposerSessionControlState({
    currentSessionId: 'session-1',
    currentAgent: 'codex',
    reasoningEffort: 'medium',
  }, null, null);

  assert.equal(state.effort.enabled, true);
  assert.equal(state.effort.displayValue, 'Medium');
  assert.equal(state.effort.ariaLabel, '思考强度：Medium');
  assert.deepEqual(state.effort.options.map((option: any) => option.value), [null, 'low', 'medium', 'high']);
  assert.deepEqual(state.effort.options.map((option: any) => option.label), ['Default', 'Low', 'Medium', 'High']);
});

test('Provider 控件对 codex / claude 可用并回显会话覆盖', async () => {
  globalThis.location ||= { protocol: 'http:', host: 'localhost' } as Location;
  const { getComposerSessionControlState } = await import('../../src/ui/composer-session-controls');
  const providerDirectory = {
    nativeProviders: ['Oneleaf', 'Xcode'],
    claudeProviders: ['necoapi', 'xcode'],
  };

  const noSession = getComposerSessionControlState({ currentSessionId: null }, providerDirectory, null);
  assert.equal(noSession.provider.enabled, false);
  assert.equal(noSession.provider.displayValue, '先进入 Codex 会话');
  assert.equal(noSession.provider.ariaLabel, 'Codex Provider：先进入 Codex 会话');

  // claude 的选项来自 ~/.claude/settings.<id>.json 档案，与 codex 的原生目录相互独立。
  const claude = getComposerSessionControlState({
    currentSessionId: 'session-1',
    currentAgent: 'claude',
  }, providerDirectory, null);
  assert.equal(claude.provider.enabled, true);
  assert.equal(claude.provider.displayValue, '跟随 Claude 设置');
  assert.equal(claude.provider.ariaLabel, 'Claude Provider：跟随 Claude 设置');
  assert.deepEqual(claude.provider.options.map((option: any) => option.value), [null, 'necoapi', 'xcode']);

  const claudeWithOverride = getComposerSessionControlState({
    currentSessionId: 'session-1',
    currentAgent: 'claude',
    claudeProviderOverride: 'xcode',
  }, providerDirectory, null);
  assert.equal(claudeWithOverride.provider.displayValue, 'xcode');
  assert.equal(claudeWithOverride.provider.ariaLabel, 'Claude Provider：xcode');
  // 两个 Agent 的覆盖值与选项互不串台：codex 的 provider 名不会出现在 claude 菜单里。
  assert.equal(claudeWithOverride.provider.currentValue, 'xcode');
  assert.equal(claudeWithOverride.provider.options.some((option: any) => option.value === 'Oneleaf'), false);

  // 没有任何档案时给出明确原因，而不是列出一堆用不了的项。
  const claudeWithoutProfiles = getComposerSessionControlState({
    currentSessionId: 'session-1',
    currentAgent: 'claude',
  }, { nativeProviders: ['Oneleaf', 'Xcode'] }, null);
  assert.equal(claudeWithoutProfiles.provider.enabled, false);
  assert.equal(claudeWithoutProfiles.provider.reason, '未找到 Claude Provider 档案');

  const unsupported = getComposerSessionControlState({
    currentSessionId: 'session-1',
    currentAgent: 'hermes',
  }, providerDirectory, null);
  assert.equal(unsupported.provider.enabled, false);
  assert.equal(unsupported.provider.displayValue, '当前 Agent 不支持');

  const codex = getComposerSessionControlState({
    currentSessionId: 'session-1',
    currentAgent: 'codex',
    codexProviderOverride: 'Xcode',
  }, providerDirectory, null);
  assert.equal(codex.provider.enabled, true);
  assert.equal(codex.provider.displayValue, 'Xcode');
  assert.equal(codex.provider.ariaLabel, 'Codex Provider：Xcode');
  assert.deepEqual(codex.provider.options.map((option: any) => option.value), [null, 'Oneleaf', 'Xcode']);
});

test('OpenCode 会话按模型前缀回显 Provider，并标记缺失与空目录', async () => {
  globalThis.location ||= { protocol: 'http', host: 'localhost' } as Location;
  const { getComposerSessionControlState } = await import('../../src/ui/composer-session-controls');
  const opencodeDirectory = {
    providers: [{ id: 'zai', name: 'Z.AI', models: ['glm-5.3-flash'] }],
  };

  const state = getComposerSessionControlState({
    currentSessionId: 'session-open',
    currentAgent: 'opencode',
    currentModel: 'zai/glm-5.3-flash',
  }, { nativeProviders: ['Oneleaf'] }, opencodeDirectory);
  assert.equal(state.provider.enabled, true);
  assert.equal(state.provider.panelTitle, 'OpenCode Provider');
  assert.equal(state.provider.displayValue, 'Z.AI');
  assert.equal(state.provider.currentValue, 'zai');
  assert.equal(state.provider.ariaLabel, 'OpenCode Provider：Z.AI');

  // 没有目录时置灰并给出原因，而不是显示成 Codex 的「仅 Codex」。
  const noDirectory = getComposerSessionControlState({
    currentSessionId: 'session-open',
    currentAgent: 'opencode',
  }, null, { providers: [] });
  assert.equal(noDirectory.provider.enabled, false);
  assert.equal(noDirectory.provider.reason, '未找到 OpenCode Provider');

  // 会话保存的 provider 已从本机配置消失时显式标记，不静默改写模型。
  const missing = getComposerSessionControlState({
    currentSessionId: 'session-open',
    currentAgent: 'opencode',
    currentModel: 'ghost/ghost-model',
  }, null, opencodeDirectory);
  assert.equal(missing.provider.displayValue, 'ghost（缺失）');
  assert.equal(missing.provider.missing, true);
  assert.deepEqual(missing.provider.options.at(-1), { value: 'ghost', label: 'ghost（缺失）', disabled: true });
});

test('缺失的 Provider 覆盖保留并显式标记', async () => {
  globalThis.location ||= { protocol: 'http:', host: 'localhost' } as Location;
  const { getComposerSessionControlState } = await import('../../src/ui/composer-session-controls');
  const state = getComposerSessionControlState({
    currentSessionId: 'session-1',
    currentAgent: 'codex',
    codexProviderOverride: 'Missing',
  }, { nativeProviders: ['Oneleaf'] }, null);

  assert.equal(state.provider.enabled, true);
  assert.equal(state.provider.displayValue, 'Missing（缺失）');
  assert.equal(state.provider.ariaLabel, 'Codex Provider：Missing（缺失）');
  assert.equal(state.provider.missing, true);
  assert.deepEqual(state.provider.options.at(-1), { value: 'Missing', label: 'Missing（缺失）', disabled: true });
});

test('Provider 菜单将外部配置名渲染为纯文本', async () => {
  installControlDom();
  const { createComposerSessionControls } = await import('../../src/ui/composer-session-controls');
  const malicious = '<img src=x onerror="alert(1)">';
  const providerPanel = new FakeControlElement() as any;
  const controls = createComposerSessionControls({
    modeButton: new FakeControlElement() as any,
    modeLabel: new FakeControlElement() as any,
    modePanel: new FakeControlElement() as any,
    effortButton: new FakeControlElement() as any,
    effortLabel: new FakeControlElement() as any,
    effortPanel: new FakeControlElement() as any,
    providerButton: new FakeControlElement() as any,
    providerLabel: new FakeControlElement() as any,
    providerPanel,
    providerDirectory: { nativeProviders: [malicious] },
    sessionState: {
      currentSessionId: 'session-1',
      currentAgent: 'codex',
      currentMode: 'yolo',
      codexProviderOverride: malicious,
    },
    send: () => {},
    onModeChange: () => {},
  });

  providerPanel.hidden = false;
  controls.update();
  const option = providerPanel.children[1].children[1];
  const label = option.children[0];

  assert.equal(option.getAttribute('data-provider-value'), malicious);
  assert.equal(label.textContent, `${malicious} ✓`);
  assert.ok(option.type === 'button');
});

test('OpenCode 会话的 Provider 控件来自 opencode 目录并按模型前缀回显', async () => {
  installControlDom();
  const { createComposerSessionControls } = await import('../../src/ui/composer-session-controls');
  const sent: any[] = [];
  const providerPanel = new FakeControlElement() as any;
  const providerLabel = new FakeControlElement() as any;
  const providerButton = new FakeControlElement() as any;
  const controls = createComposerSessionControls({
    modeButton: new FakeControlElement() as any,
    modeLabel: new FakeControlElement() as any,
    modePanel: new FakeControlElement() as any,
    effortButton: new FakeControlElement() as any,
    effortLabel: new FakeControlElement() as any,
    effortPanel: new FakeControlElement() as any,
    providerButton,
    providerLabel,
    providerPanel,
    providerDirectory: { nativeProviders: ['Oneleaf'] },
    opencodeProviderDirectory: {
      providers: [
        { id: 'zai', name: 'Z.AI', models: ['glm-5.3', 'glm-5.3-flash'] },
        { id: 'deepseek', name: 'DeepSeek', models: ['deepseek-flash'] },
      ],
    },
    sessionState: {
      currentSessionId: 'session-open',
      currentAgent: 'opencode',
      currentMode: 'yolo',
      currentModel: 'zai/glm-5.3-flash',
    },
    send: (payload) => { sent.push(payload); },
    onModeChange: () => {},
  });

  providerPanel.hidden = false;
  controls.update();
  const options = providerPanel.children[1].children;

  // 回归：按钮文案和禁用态必须走同一份目录，否则会显示成「无 Provider」。
  assert.equal(providerLabel.textContent, 'Z.AI');
  assert.equal(providerButton.disabled, false);
  assert.equal(providerButton.getAttribute('aria-label'), 'OpenCode Provider：Z.AI');

  // 选项来自 opencode 目录：首项是「跟随 OpenCode 默认」，其余是 provider 显示名。
  assert.deepEqual(options.map((option: any) => option.getAttribute('data-provider-value')), ['null', 'zai', 'deepseek']);
  assert.deepEqual(options.map((option: any) => option.children[0].textContent.replace(' ✓', '')), ['跟随 OpenCode 默认', 'Z.AI', 'DeepSeek']);

  // 选中 deepseek 后只发 set_session_model，不发 Codex 的 set_session_provider。
  options[2].dispatch('click');
  assert.deepEqual(sent, [{
    type: 'set_session_model',
    sessionId: 'session-open',
    agent: 'opencode',
    model: 'deepseek/deepseek-flash',
  }]);
});

test('思考强度回显切换会话后不沿用旧会话值', async () => {
  installControlDom();
  const { createComposerSessionControls } = await import('../../src/ui/composer-session-controls');
  const element = () => new FakeControlElement() as any;
  const sessionState: any = {
    currentSessionId: 'session-a',
    currentAgent: 'codex',
    currentMode: 'yolo',
    reasoningEffort: null,
  };
  const buttons = { mode: element(), effort: element() };
  const labels = { mode: element(), effort: element() };
  const controls = createComposerSessionControls({
    modeButton: buttons.mode,
    modeLabel: labels.mode,
    modePanel: element(),
    effortButton: buttons.effort,
    effortLabel: labels.effort,
    effortPanel: element(),
    sessionState,
    send: () => {},
    onModeChange: () => {},
  });

  controls.applyServerReasoningEffort('session-a', 'high');
  assert.equal(sessionState.reasoningEffort, 'high');

  // 模拟权威 session_info：用户切到另一个 Codex 会话。
  sessionState.currentSessionId = 'session-b';
  sessionState.reasoningEffort = 'low';
  controls.update();

  assert.equal(labels.effort.textContent, 'Low');
  assert.equal(buttons.mode.getAttribute('aria-label'), '权限模式：YOLO');
  assert.equal(buttons.effort.getAttribute('aria-label'), '思考强度：Low');
});

test('模式与思考强度按钮都通知统一面板协调器', async () => {
  installControlDom();
  const { createComposerSessionControls } = await import('../../src/ui/composer-session-controls');
  const beforeToggle: string[] = [];
  const modePanel = new FakeControlElement() as any;
  const effortPanel = new FakeControlElement() as any;
  const modeButton = new FakeControlElement() as any;
  const effortButton = new FakeControlElement() as any;
  createComposerSessionControls({
    modeButton,
    modeLabel: new FakeControlElement() as any,
    modePanel,
    effortButton,
    effortLabel: new FakeControlElement() as any,
    effortPanel,
    sessionState: {
      currentSessionId: 'session-a',
      currentAgent: 'codex',
      currentMode: 'yolo',
      reasoningEffort: null,
    },
    send: () => {},
    onModeChange: () => {},
    onBeforeToggle: (panelId) => beforeToggle.push(panelId),
  });

  modeButton.dispatch('click');
  effortButton.dispatch('click');

  assert.deepEqual(beforeToggle, ['mode', 'effort']);
  assert.equal(modePanel.hidden, true);
  assert.equal(effortPanel.hidden, false);
});

test('统一协调器下再次点击模式按钮只关闭面板', async () => {
  installControlDom();
  const { createComposerSessionControls } = await import('../../src/ui/composer-session-controls');
  const coordinatorRef: { current?: ReturnType<typeof createToolbarPanelCoordinator> } = {};
  const modePanel = new FakeControlElement() as any;
  const effortPanel = new FakeControlElement() as any;
  const providerPanel = new FakeControlElement() as any;
  modePanel.hidden = true;
  effortPanel.hidden = true;
  providerPanel.hidden = true;
  const modeButton = new FakeControlElement() as any;
  const controls = createComposerSessionControls({
    modeButton,
    modeLabel: new FakeControlElement() as any,
    modePanel,
    effortButton: new FakeControlElement() as any,
    effortLabel: new FakeControlElement() as any,
    effortPanel,
    providerButton: new FakeControlElement() as any,
    providerLabel: new FakeControlElement() as any,
    providerPanel,
    providerDirectory: { nativeProviders: ['A'] },
    sessionState: {
      currentSessionId: 'session-a',
      currentAgent: 'codex',
      currentMode: 'yolo',
      reasoningEffort: null,
    },
    send: () => {},
    onModeChange: () => {},
    onBeforeToggle: (panelId) => coordinatorRef.current?.closeOthers(panelId),
  });

  // 复刻 composer bindings 的真实装配：每个面板条目都通过 session controls 关闭。
  const coordinator = createToolbarPanelCoordinator({
    mode: {
      closePanel: () => controls.closePanel('mode'),
      isPanelOpen: () => !modePanel.hidden,
    },
    effort: {
      closePanel: () => controls.closePanel('effort'),
      isPanelOpen: () => !effortPanel.hidden,
    },
    provider: {
      closePanel: () => controls.closePanel('provider'),
      isPanelOpen: () => !providerPanel.hidden,
    },
  });

  coordinatorRef.current = coordinator;

  modeButton.dispatch('click');
  assert.equal(modePanel.hidden, false);

  modeButton.dispatch('click');

  assert.equal(modePanel.hidden, true);
  assert.equal(effortPanel.hidden, true);
  assert.equal(providerPanel.hidden, true);
});
