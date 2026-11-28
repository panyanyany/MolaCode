import { CUSTOM_MODEL_OPTION_VALUE } from '../constants';
import { createToolbarItemActionMenu } from './toolbar-item-actions';
import type { AgySessionOptionsMessage } from '../shared/agy-session-options';
import { listOpencodeModelRefs } from '../shared/opencode-directory';

export type ModelPickerOption = {
  value: string;
  label: string;
  desc: string;
};

export type CustomModelFormMode = 'add' | 'edit';

export type CustomModelFormState = {
  mode: CustomModelFormMode;
  originalId?: string;
  modelId: string;
  label: string;
  error?: string;
};

type ModelPickerDeps = {
  sessionModelOptions?: Pick<ReturnType<typeof import('./session-model-options').createSessionModelOptions>, 'refresh' | 'select'>;
  button: HTMLElement | null;
  labelEl: HTMLElement | null;
  panel: HTMLElement | null;
  sessionState: any;
  selectedAgentProvider: () => string;
  send: (payload: any) => void;
  getModelConfig: () => any;
  opencodeProviderDirectory?: () => any;
  escapeHtml: (value: any) => string;
  showToast: (message: string) => void;
  onBeforeToggle?: () => void;
};

export type ModelPickerController = {
  open: () => void;
  setLabel: (model?: string) => void;
  closePanel: () => void;
  isPanelOpen: () => boolean;
  renderPanel: () => void;
  applyServerConfig: (config: any) => void;
};

function normalizeAgentValue(agent: unknown): string {
  return String(agent || '').trim().toLowerCase() || 'claude';
}

function normalizeModelValue(model: unknown): string {
  return String(model || '').trim();
}

export function getGlobalCustomModels(config: any): string[] {
  const seen = new Set<string>();
  return (Array.isArray(config?.customModels) ? config.customModels : [])
    .map((model) => normalizeModelValue(model))
    .filter((model) => model && !seen.has(model) && seen.add(model));
}

// 服务端目录是权威数据；标签只作为本机展示增强缓存。
export function normalizeGlobalCustomModels(config: any): string[] {
  return getGlobalCustomModels(config);
}

export function validateCustomModelInput(
  rawModelId: any,
  existingModels: string[],
  excludeModelId?: string,
): { modelId: string; error?: string } {
  const modelId = String(rawModelId || '').trim();
  if (!modelId) return { modelId: '', error: '模型 ID 不能为空' };
  if (modelId.length > 200) return { modelId: '', error: '模型 ID 不能超过 200 个字符' };
  if (/[\s\x00-\x1F\x7F]/.test(modelId)) return { modelId: '', error: '模型 ID 不能包含空白或控制字符' };
  const duplicate = existingModels.some((model) => model === modelId && model !== excludeModelId);
  if (duplicate) return { modelId: '', error: '该模型已存在' };
  return { modelId };
}

const MODEL_LABEL_STORAGE_KEY = 'webcoding-custom-model-labels';

function loadModelLabelOverrides(): Record<string, string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(MODEL_LABEL_STORAGE_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function persistModelLabelOverrides(overrides: Record<string, string>): void {
  try {
    localStorage.setItem(MODEL_LABEL_STORAGE_KEY, JSON.stringify(overrides));
  } catch {
    // 本机标签只是增强信息；目录本身必须继续以服务端为准。
  }
}

function moveLabelOverride(overrides: Record<string, string>, from: string, to: string, fallback: string): Record<string, string> {
  const previous = overrides[from];
  const next = { ...overrides };
  delete next[from];
  next[to] = fallback || previous;
  persistModelLabelOverrides(next);
  return next;
}

export function getSessionModelOptions(agent: string, sessionState: any, modelConfig: any = null): ModelPickerOption[] {
  const normalizedAgent = normalizeAgentValue(agent);
  const seen = new Set<string>();
  const options: ModelPickerOption[] = [];

  function addOption(value: string, label: string, desc: string) {
    const normalizedValue = normalizeModelValue(value);
    const effectiveValue = normalizedValue || 'default';
    if (seen.has(effectiveValue)) return;
    seen.add(effectiveValue);
    options.push({
      value: effectiveValue,
      label,
      desc,
    });
  }

  addOption('default', 'default', '使用当前会话的默认模型配置');

  const currentModel = normalizeModelValue(sessionState?.currentModel);
  if (currentModel) {
    addOption(currentModel, currentModel, '当前会话模型');
  }

  const sessions = Array.isArray(sessionState?.sessions) ? sessionState.sessions : [];
  for (const session of sessions) {
    if (normalizeAgentValue(session?.agent) !== normalizedAgent) continue;
    const model = normalizeModelValue(session?.model);
    if (!model) continue;
    addOption(model, model, session?.id === sessionState?.currentSessionId ? '当前会话已保存模型' : '历史会话模型');
  }

  for (const model of getGlobalCustomModels(modelConfig || sessionState?.modelConfig)) {
    addOption(model, model, '全局自定义模型');
  }

  options.push({
    value: CUSTOM_MODEL_OPTION_VALUE,
    label: '自定义模型…',
    desc: '手动输入一个新的模型 ID',
  });
  return options;
}

export function bindModelPickerButton(deps: ModelPickerDeps): ModelPickerController {
  let panelOpen = false;
  let formState: CustomModelFormState | null = null;
  let openItemMenuId: string | null = null;
  let modelLabelOverrides = loadModelLabelOverrides();
  let pendingCatalog: { models: string[]; labels: Record<string, string>; successMessage: string } | null = null;
  let modelConfigRequestInFlight = false;

  function setButtonDisabled(disabled: boolean): void {
    if (!deps.button) return;
    deps.button.toggleAttribute('disabled', disabled);
    deps.button.setAttribute('aria-disabled', disabled ? 'true' : 'false');
  }

  function agyOptions(): AgySessionOptionsMessage | undefined {
    return deps.sessionState.agyOptionsResponse;
  }

  function isAgy(): boolean {
    return deps.sessionState.currentAgent === 'agy';
  }

  function setLabel(model = ''): void {
    const hasSession = !!deps.sessionState?.currentSessionId;
    if (!deps.labelEl) return;
    if (!hasSession) {
      const displayValue = '先进入会话';
      deps.labelEl.textContent = displayValue;
      deps.button?.setAttribute('aria-label', `会话模型：${displayValue}`);
      setButtonDisabled(true);
      return;
    }
    const normalizedModel = normalizeModelValue(model || deps.sessionState?.currentModel);
    // 错误示范：不要直接显示原始 model id；自定义模型必须复用目录中的显示别名。
    const agyModel = agyOptions()?.options?.model;
    const displayValue = isAgy()
      ? (agyModel?.choices.find(choice => choice.value === agyModel.current)?.label || agyModel?.current || '选择')
      : (normalizedModel ? displayLabel(normalizedModel) : 'default');
    deps.labelEl.textContent = displayValue;
    deps.button?.setAttribute('aria-label', `会话模型：${displayValue}`);
    setButtonDisabled(false);
  }

  function commitSelection(value: string): void {
    if (!deps.sessionState?.currentSessionId) return;
    if (isAgy()) {
      deps.sessionModelOptions?.select('model', value);
      return;
    }
    deps.send({
      type: 'set_session_model',
      sessionId: deps.sessionState.currentSessionId,
      agent: deps.sessionState.currentAgent || deps.selectedAgentProvider(),
      model: value,
    });
  }

  function customModels(): string[] {
    return normalizeGlobalCustomModels(deps.getModelConfig());
  }

  function displayLabel(modelId: string): string {
    const serverLabels = deps.getModelConfig()?.customModelLabels;
    const override = String(serverLabels?.[modelId] || modelLabelOverrides[modelId] || '').trim();
    return override || modelId;
  }

  function syncModelCatalog(models: string[], labels: Record<string, string>, successMessage: string): void {
    // 复用现有全局模型配置协议；不要新增平行的自定义模型服务端存储。
    pendingCatalog = { models, labels, successMessage };
    deps.send({ type: 'save_model_config', config: { customModels: models, customModelLabels: labels } });
  }

  function isCustomModel(value: string): boolean {
    return customModels().includes(value);
  }

  function closePanel(): void {
    panelOpen = false;
    formState = null;
    openItemMenuId = null;
    if (deps.panel) deps.panel.hidden = true;
    deps.button?.setAttribute('aria-expanded', 'false');
  }

  function openPanel(): void {
    panelOpen = true;
    if (isAgy()) {
      deps.sessionModelOptions?.refresh();
    } else if (!deps.getModelConfig() && !modelConfigRequestInFlight) {
      modelConfigRequestInFlight = true;
      deps.send({ type: 'get_model_config' });
    }
    if (deps.panel) deps.panel.hidden = false;
    deps.button?.setAttribute('aria-expanded', 'true');
    renderPanel();
  }

  function isPanelOpen(): boolean {
    return panelOpen;
  }

  function setFormState(state: CustomModelFormState | null): void {
    formState = state;
    openItemMenuId = null;
  }

  function startAddForm(): void {
    setFormState({ mode: 'add', modelId: '', label: '' });
    renderPanel();
    deps.panel?.querySelector<HTMLInputElement>('#model-id-input')?.focus();
  }

  function startEditForm(modelId: string): void {
    setFormState({ mode: 'edit', originalId: modelId, modelId, label: displayLabel(modelId) });
    renderPanel();
    deps.panel?.querySelector<HTMLInputElement>('#model-id-input')?.focus();
  }

  function submitModelForm(): void {
    if (!formState) return;
    const modelIdInput = deps.panel?.querySelector<HTMLInputElement>('#model-id-input');
    const labelInput = deps.panel?.querySelector<HTMLInputElement>('#model-label-input');
    const existing = customModels();
    const validated = validateCustomModelInput(
      modelIdInput?.value ?? formState.modelId,
      existing,
      formState.mode === 'edit' ? formState.originalId : undefined,
    );
    if (validated.error) {
      deps.showToast(validated.error);
      modelIdInput?.focus();
      return;
    }

    const label = String(labelInput?.value ?? formState.label).trim().slice(0, 100);
    modelLabelOverrides = { ...modelLabelOverrides };
    if (formState.mode === 'edit' && formState.originalId) {
      const originalId = formState.originalId;
      const nextModels = existing.map((model) => model === originalId ? validated.modelId : model);
      modelLabelOverrides = moveLabelOverride(modelLabelOverrides, originalId, validated.modelId, label || validated.modelId);
      const labels = { ...modelLabelOverrides };
      syncModelCatalog(nextModels, labels, '已更新自定义模型');
    } else {
      modelLabelOverrides[validated.modelId] = label || validated.modelId;
      persistModelLabelOverrides(modelLabelOverrides);
      syncModelCatalog([...existing, validated.modelId], modelLabelOverrides, '已添加自定义模型');
    }
    setFormState(null);
    renderPanel();
  }

  function removeCustomModel(modelId: string): void {
    if (!window.confirm(`确定删除自定义模型「${displayLabel(modelId)}」？`)) return;
    const nextModels = customModels().filter((model) => model !== modelId);
    modelLabelOverrides = { ...modelLabelOverrides };
    delete modelLabelOverrides[modelId];
    persistModelLabelOverrides(modelLabelOverrides);
    const labels = { ...modelLabelOverrides };
    syncModelCatalog(nextModels, labels, '已删除自定义模型');
    openItemMenuId = null;
    deps.showToast('已删除自定义模型');
    renderPanel();
  }

  function createModelRow(value: string, label: string, desc: string, isCurrent: boolean, custom: boolean): HTMLElement {
    const row = document.createElement('div');
    row.className = 'quick-message-item model-option-row';

    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `quick-message-chip model-option-chip${isCurrent ? ' active' : ''}`;
    chip.dataset.value = value;
    chip.innerHTML = `
      <span class="model-option-label">${deps.escapeHtml(label)}${isCurrent ? ' ✓' : ''}</span>
      <span class="model-option-desc">${deps.escapeHtml(desc)}</span>
    `;
    chip.addEventListener('click', () => {
      commitSelection(value);
      closePanel();
    });
    row.appendChild(chip);

    if (custom) {
      row.appendChild(createToolbarItemActionMenu({
        item: value,
        itemId: value,
        open: openItemMenuId === value,
        buttonTitle: '模型操作',
        actions: [
          { id: 'edit', label: '编辑' },
          { id: 'remove', label: '删除', danger: true },
        ],
        onToggle: (itemId) => {
          openItemMenuId = openItemMenuId === itemId ? null : itemId;
          renderPanel();
        },
        onAction: (itemId, actionId) => {
          openItemMenuId = null;
          if (actionId === 'edit') startEditForm(itemId);
          else if (actionId === 'remove') removeCustomModel(itemId);
          else renderPanel();
        },
      }));
    }
    return row;
  }

  function createModelForm(): HTMLElement {
    const mode = formState!.mode;
    const container = document.createElement('form');
    container.className = 'model-option-form';
    container.noValidate = true;
    container.innerHTML = `
      <div class="model-option-form-title">${mode === 'add' ? '添加自定义模型' : '编辑自定义模型'}</div>
      <label class="model-option-field">
        <span>模型 ID</span>
        <input id="model-id-input" name="modelId" autocomplete="off" spellcheck="false" required>
      </label>
      <label class="model-option-field">
        <span>显示名称（可选）</span>
        <input id="model-label-input" name="label" autocomplete="off" maxlength="100">
      </label>
      <div class="model-option-form-actions">
        <button type="submit" class="quick-message-save-btn">保存</button>
        <button type="button" data-model-form-action="cancel" class="quick-message-group-add-btn">取消</button>
      </div>
    `;
    const modelInput = container.querySelector<HTMLInputElement>('#model-id-input')!;
    const labelInput = container.querySelector<HTMLInputElement>('#model-label-input')!;
    modelInput.value = formState!.modelId;
    labelInput.value = formState!.label;
    modelInput.addEventListener('input', () => {
      if (formState) formState.modelId = modelInput.value;
    });
    labelInput.addEventListener('input', () => {
      if (formState) formState.label = labelInput.value;
    });
    container.addEventListener('submit', (event) => {
      event.preventDefault();
      submitModelForm();
    });
    container.querySelector('[data-model-form-action="cancel"]')?.addEventListener('click', (event) => {
      event.stopPropagation();
      setFormState(null);
      renderPanel();
    });
    return container;
  }

  function renderPanel(): void {
    if (!deps.panel) return;
    if (!panelOpen) {
      deps.panel.hidden = true;
      return;
    }
    deps.panel.hidden = false;
    deps.panel.innerHTML = `
      <div class="quick-message-panel-header">
        <span class="quick-message-panel-title">选择模型</span>
        <div class="quick-message-panel-actions">
          <button type="button" id="add-custom-model-btn" class="quick-message-group-add-btn">+ 添加</button>
        </div>
      </div>
      <div class="model-picker-list quick-message-list"></div>
      <div class="model-picker-hint">点击模型切换 · Esc 关闭</div>
    `;

    const list = deps.panel.querySelector('.model-picker-list')!;
    if (isAgy()) {
      deps.panel.querySelector('#add-custom-model-btn')?.remove();
      const result = agyOptions();
      const option = result?.options?.model;
      for (const choice of option?.choices ?? []) {
        list.appendChild(createModelRow(choice.value, choice.label, '', choice.value === option?.current, false));
      }
      if (!option?.choices.length || result?.error) {
        const status = document.createElement('div');
        status.className = 'quick-message-empty';
        status.textContent = result?.error || (result?.options ? '原生会话未公布可选模型。' : '正在读取 Antigravity 模型选项…');
        list.appendChild(status);
      }
      return;
    }
    if (formState) list.appendChild(createModelForm());

    const defaultHeader = document.createElement('div');
    defaultHeader.className = 'model-picker-section-title';
    defaultHeader.textContent = '默认 / 会话模型';
    list.appendChild(defaultHeader);

    const agent = deps.sessionState.currentAgent || deps.selectedAgentProvider();
    const knownCustomModels = new Set(customModels());
    const options = getSessionModelOptions(agent, deps.sessionState, deps.getModelConfig())
      .filter((option) => option.value !== CUSTOM_MODEL_OPTION_VALUE && !knownCustomModels.has(option.value));
    const currentValue = normalizeModelValue(deps.sessionState.currentModel) || 'default';
    for (const option of options) {
      list.appendChild(createModelRow(option.value, displayLabel(option.value), option.desc, option.value === currentValue, isCustomModel(option.value)));
    }

    // OpenCode 的 provider 体现在模型前缀上，这里单独分组；选中 `provider/model` 即同时确定两者。
    const opencodeModelRefs = normalizeAgentValue(agent) === 'opencode'
      ? listOpencodeModelRefs(deps.opencodeProviderDirectory?.())
      : [];
    if (opencodeModelRefs.length > 0) {
      const providerHeader = document.createElement('div');
      providerHeader.className = 'model-picker-section-title';
      providerHeader.textContent = 'OpenCode Provider 模型';
      list.appendChild(providerHeader);
      for (const ref of opencodeModelRefs) {
        list.appendChild(createModelRow(ref.value, ref.model, ref.desc, ref.value === currentValue, false));
      }
    }

    const customModelsList = customModels();
    if (customModelsList.length > 0) {
      const customHeader = document.createElement('div');
      customHeader.className = 'model-picker-section-title';
      customHeader.textContent = '全局自定义模型';
      list.appendChild(customHeader);
      for (const model of customModelsList) {
        list.appendChild(createModelRow(model, displayLabel(model), '全局自定义模型', model === currentValue, true));
      }
    }

    if (customModelsList.length === 0 && !formState) {
      const empty = document.createElement('div');
      empty.className = 'quick-message-empty';
      empty.textContent = '还没有自定义模型。点击“+ 添加”保留完整的添加、编辑和删除能力。';
      list.appendChild(empty);
    }

    deps.panel.querySelector('#add-custom-model-btn')?.addEventListener('click', (event) => {
      event.stopPropagation();
      startAddForm();
    });
    const activeItem = deps.panel.querySelector('.model-option-chip.active');
    if (activeItem) requestAnimationFrame(() => activeItem.scrollIntoView({ block: 'nearest' }));
  }

  function applyServerConfig(config: any): void {
    // 服务端目录覆盖本地展示列表，但保留本机显示名称缓存。
    const models = normalizeGlobalCustomModels(config);
    modelConfigRequestInFlight = false;
    const labels = config?.customModelLabels && typeof config.customModelLabels === 'object'
      ? config.customModelLabels
      : {};
    if (pendingCatalog) {
      const matches = JSON.stringify(models) === JSON.stringify(pendingCatalog.models)
        && JSON.stringify(labels) === JSON.stringify(pendingCatalog.labels);
      deps.showToast(matches ? pendingCatalog.successMessage : '模型目录保存失败，已恢复服务端状态');
      pendingCatalog = null;
    }
    const known = new Set(models);
    modelLabelOverrides = Object.fromEntries(
      Object.entries(modelLabelOverrides).filter(([modelId]) => known.has(modelId)),
    );
    if (panelOpen) renderPanel();
  }

  function open(): void {
    if (!deps.sessionState?.currentSessionId) {
      setLabel('');
      return;
    }
    deps.onBeforeToggle?.();
    if (panelOpen) closePanel();
    else openPanel();
  }

  document.addEventListener('click', (event) => {
    const target = event.target as Node | null;
    if (!panelOpen || !target) return;
    if (deps.panel?.contains(target) || deps.button?.contains(target)) return;
    closePanel();
  });

  document.addEventListener('keydown', (event) => {
    if (!panelOpen || event.key !== 'Escape') return;
    if (openItemMenuId) {
      openItemMenuId = null;
      renderPanel();
      return;
    }
    if (formState) {
      setFormState(null);
      renderPanel();
      return;
    }
    closePanel();
  });

  setLabel('');

  return {
    open,
    setLabel,
    closePanel,
    isPanelOpen,
    renderPanel,
    applyServerConfig,
  };
}
