/**
 * 工具栏列表项操作菜单的通用能力。
 * 快捷消息和模型面板共用同一套按钮结构、状态与可访问性语义。
 */

export type ToolbarItemAction = {
  id: string;
  label: string;
  danger?: boolean;
};

export type ToolbarItemActionOptions<T> = {
  item: T;
  itemId: string;
  actions: ToolbarItemAction[];
  open: boolean;
  buttonTitle: string;
  onToggle: (itemId: string) => void;
  onAction: (item: T, actionId: string) => void;
};

// 创建和快捷消息现有外观一致的“行 + ⋯ 菜单”，避免各面板重复实现。
export function createToolbarItemActionMenu<T>(options: ToolbarItemActionOptions<T>): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'quick-message-action-wrap';

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'quick-message-action-menu';
  button.textContent = '⋯';
  button.title = options.buttonTitle;
  button.setAttribute('aria-label', options.buttonTitle);
  button.setAttribute('aria-expanded', options.open ? 'true' : 'false');
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    options.onToggle(options.itemId);
  });
  wrap.appendChild(button);

  if (!options.open) return wrap;

  const panel = document.createElement('div');
  panel.className = 'quick-message-action-panel';
  for (const action of options.actions) {
    const actionButton = document.createElement('button');
    actionButton.type = 'button';
    actionButton.className = `quick-message-action-option${action.danger ? ' danger' : ''}`;
    actionButton.textContent = action.label;
    actionButton.addEventListener('click', (event) => {
      event.stopPropagation();
      options.onAction(options.item, action.id);
    });
    panel.appendChild(actionButton);
  }
  wrap.appendChild(panel);
  return wrap;
}
