import { logSessionDebug } from './session-debug';
import { isEventWithinPanel } from './panel-click';
import type { ToolbarPanelController } from './toolbar-panel-controller';
import { createToolbarPanelCoordinator } from './toolbar-panel-controller';
import { createComposerSessionControls } from './composer-session-controls';

type ComposerBindingsOptions = {
  refreshSettings?: () => void;
  newChatBtn: HTMLElement;
  exportSessionBtn: HTMLElement | null;
  sendBtn: HTMLElement;
  abortBtn: HTMLElement;
  voiceInputBtn: HTMLElement | null;
  quickMessageToggle: HTMLElement | null;
  skillToggle: HTMLButtonElement;
  skillMenu: ToolbarPanelController & { open(query?: string): Promise<void> };
  commandToggle: HTMLElement | null;
  modeControlButton: HTMLElement | null;
  modeControlLabel: HTMLElement | null;
  modeControlPanel: HTMLElement | null;
  effortControlButton: HTMLElement | null;
  effortControlLabel: HTMLElement | null;
  effortControlPanel: HTMLElement | null;
  providerControlButton: HTMLElement | null;
  providerControlLabel: HTMLElement | null;
  providerControlPanel: HTMLElement | null;
  saveQuickMessageBtn: HTMLElement | null;
  modelPickerBtn: HTMLElement | null;
  attachBtn: HTMLElement | null;
  imageUploadInput: HTMLInputElement | null;
  inputWrapper: HTMLElement | null;
  modeSelect: HTMLSelectElement;
  msgInput: HTMLTextAreaElement;
  cmdMenu: HTMLElement;
  quickMessagesController: any;
  voiceInputController: any;
  mobileEnterDebug: any;
  sessionExportController: any;
  sessionState: any;
  providerDirectoryProvider: () => any;
  opencodeProviderDirectoryProvider: () => any;
  composeState: any;
  send: (payload: any) => void;
  selectedAgentProvider: () => string;
  isMobileInputMode: () => boolean;
  /** 点 ＋ 时弹出「新建/打开项目 / 导入本地 CLI 会话」菜单。 */
  openNewChatMenu: (anchor: HTMLElement) => void;
  modelPickerController: {
    open: () => void;
    closePanel: () => void;
    isPanelOpen: () => boolean;
  };
  sessionDebugPanelController?: ToolbarPanelController & {
    closeTopmost: () => boolean;
    closePanel: () => void;
    isPanelOpen: () => boolean;
  };
  sendMessage: () => void;
  sendAbort: () => void;
  autoResize: () => void;
  showCmdMenu: (filter: string) => void;
  hideCmdMenu: () => void;
  navigateCmdMenu: (direction: number) => void;
  selectCmdMenuItem: () => void;
  handleSelectedImageFiles: (files: FileList | File[] | null | undefined) => void;
  setMode: (mode: string) => void;
};

export function bindComposerUi(options: ComposerBindingsOptions) {
  // coordinator 在 controller 之后创建；用引用中转，保证按钮回调始终走统一互斥层。
  const panelCoordinatorRef: { current?: ReturnType<typeof createToolbarPanelCoordinator> } = {};
  const sessionControls = createComposerSessionControls({
    modeButton: options.modeControlButton,
    modeLabel: options.modeControlLabel,
    modePanel: options.modeControlPanel,
    effortButton: options.effortControlButton,
    effortLabel: options.effortControlLabel,
    effortPanel: options.effortControlPanel,
    providerButton: options.providerControlButton,
    providerLabel: options.providerControlLabel,
    providerPanel: options.providerControlPanel,
    providerDirectory: options.providerDirectoryProvider,
    opencodeProviderDirectory: options.opencodeProviderDirectoryProvider,
    sessionState: options.sessionState,
    send: options.send,
    refreshSettings: options.refreshSettings,
    onModeChange: options.setMode,
    onBeforeToggle: (panelId) => panelCoordinatorRef.current?.closeOthers(panelId),
    onRequestOpencodeDirectory: () => options.send({ type: 'get_opencode_config' }),
  });
  const panelCoordinator = createToolbarPanelCoordinator({
    quickMessages: {
      closePanel: () => options.quickMessagesController.setPanelOpen(false),
      isPanelOpen: () => options.quickMessagesController.isPanelOpen(),
    },
    skills: options.skillMenu,
    commands: {
      closePanel: options.hideCmdMenu,
      isPanelOpen: () => !options.cmdMenu.hidden,
    },
    model: options.modelPickerController,
    mode: sessionControls ? {
      closePanel: () => sessionControls.closePanel('mode'),
      isPanelOpen: () => !options.modeControlPanel?.hidden,
    } : { closePanel: () => {}, isPanelOpen: () => false },
    effort: sessionControls ? {
      closePanel: () => sessionControls.closePanel('effort'),
      isPanelOpen: () => !options.effortControlPanel?.hidden,
    } : { closePanel: () => {}, isPanelOpen: () => false },
    provider: sessionControls ? {
      closePanel: () => sessionControls.closePanel('provider'),
      isPanelOpen: () => !options.providerControlPanel?.hidden,
    } : { closePanel: () => {}, isPanelOpen: () => false },
    debug: options.sessionDebugPanelController || {
      closePanel: () => {},
      isPanelOpen: () => false,
    },
  });
  panelCoordinatorRef.current = panelCoordinator;
  options.newChatBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    options.openNewChatMenu(options.newChatBtn);
  });
  options.exportSessionBtn?.addEventListener('click', () => options.sessionExportController.showSessionExportModal());
  options.sendBtn.addEventListener('click', () => {
    if (options.isMobileInputMode()) options.mobileEnterDebug.notifyWillSend(options.msgInput);
    options.sendMessage();
  });
  options.abortBtn.addEventListener('click', () => {
    logSessionDebug('stop-debug:abort-click', {
      sessionId: options.sessionState.currentSessionId || null,
      isGenerating: !!options.composeState?.isGenerating,
      abortHidden: !!(options.abortBtn as HTMLElement).hidden,
      abortDisabled: !!(options.abortBtn as HTMLButtonElement).disabled,
      sendHidden: !!(options.sendBtn as HTMLElement).hidden,
    });
    options.sendAbort();
    logSessionDebug('stop-debug:abort-sent', {
      sessionId: options.sessionState.currentSessionId || null,
      isGenerating: !!options.composeState?.isGenerating,
    });
  });
  options.voiceInputBtn?.addEventListener('click', () => options.voiceInputController.toggle());
  options.quickMessageToggle?.addEventListener('click', (e) => {
    e.stopPropagation();
    // 工具栏面板互斥展开，避免快捷消息和指令同时占用输入区。
    panelCoordinator.closeOthers('quickMessages');
    options.sessionDebugPanelController?.closePanel();
    options.quickMessagesController.setPanelOpen(!options.quickMessagesController.isPanelOpen());
  });
  /** 同名消歧和手动打开共用同一互斥入口。 */
  function openSkills(query = '') {
    panelCoordinator.closeOthers('skills');
    void options.skillMenu.open(query);
  }
  options.skillToggle.addEventListener('click', (e) => {
    e.stopPropagation();
    if (options.skillMenu.isPanelOpen()) options.skillMenu.closePanel();
    else openSkills();
  });
  options.commandToggle?.addEventListener('click', (e) => {
    e.stopPropagation();
    // 工具栏面板互斥展开，保持指令菜单与快捷消息的交互一致。
    panelCoordinator.closeOthers('commands');
    if (options.cmdMenu.hidden) options.showCmdMenu('');
    else options.hideCmdMenu();
  });
  options.saveQuickMessageBtn?.addEventListener('click', () => {
    if (options.quickMessagesController.save(options.msgInput.value)) {
      panelCoordinator.closeOthers('quickMessages');
      options.quickMessagesController.setPanelOpen(true);
    }
  });
  options.modelPickerBtn?.addEventListener('click', () => {
    panelCoordinator.closeOthers('model');
    options.modelPickerController.open();
  });

  if (options.attachBtn && options.imageUploadInput) {
    options.attachBtn.addEventListener('click', () => options.imageUploadInput?.click());
    options.imageUploadInput.addEventListener('change', () => {
      options.handleSelectedImageFiles(options.imageUploadInput?.files);
    });
  }

  if (options.inputWrapper) {
    options.inputWrapper.addEventListener('dragover', (e) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      options.inputWrapper?.classList.add('drag-active');
    });
    options.inputWrapper.addEventListener('dragleave', (e) => {
      if (e.target === options.inputWrapper) options.inputWrapper?.classList.remove('drag-active');
    });
    options.inputWrapper.addEventListener('drop', (e) => {
      e.preventDefault();
      options.inputWrapper?.classList.remove('drag-active');
      options.handleSelectedImageFiles(e.dataTransfer?.files);
    });
  }

  options.modeSelect.value = options.sessionState.currentMode;
  sessionControls.update();
  document.querySelectorAll('.mode-tab').forEach((tab) => {
    tab.classList.toggle('active', (tab as HTMLElement).dataset.mode === options.sessionState.currentMode);
  });
  document.querySelectorAll('.mode-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      options.setMode((btn as HTMLElement).dataset.mode || '');
    });
  });
  options.modeSelect.addEventListener('change', () => {
    options.setMode(options.modeSelect.value);
  });

  options.msgInput.addEventListener('input', () => {
    if (options.isMobileInputMode()) options.mobileEnterDebug.logInput(options.msgInput.value);
    options.autoResize();
    options.quickMessagesController.updateSaveButton();
    options.hideCmdMenu();
  });

  options.msgInput.addEventListener('beforeinput', (e) => {
    if (options.isMobileInputMode()) options.mobileEnterDebug.handleBeforeInput(e as InputEvent, options.msgInput.value);
  });

  options.msgInput.addEventListener('keydown', (e) => {
    if (options.isMobileInputMode()) options.mobileEnterDebug.logKeydown(e);
    if (!(options.cmdMenu as HTMLElement).hidden) {
      if (e.key === 'ArrowDown') { e.preventDefault(); options.navigateCmdMenu(1); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); options.navigateCmdMenu(-1); return; }
      if (e.key === 'Tab') { e.preventDefault(); options.selectCmdMenuItem(); return; }
      if (e.key === 'Escape') { options.hideCmdMenu(); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      if (options.isMobileInputMode()) {
        options.mobileEnterDebug.logAction('mobile-enter', {
          action: !(options.cmdMenu as HTMLElement).hidden ? 'allow-enter-with-cmd-menu-open' : 'allow-enter-newline',
          isComposing: !!e.isComposing,
          keyCode: e.keyCode,
        });
        return;
      }

      if (!(options.cmdMenu as HTMLElement).hidden) {
        e.preventDefault();
        options.selectCmdMenuItem();
      } else {
        e.preventDefault();
        options.sendMessage();
      }
    }
  });
  options.msgInput.addEventListener('paste', (e) => {
    const items = Array.from(e.clipboardData?.items || []);
    const files = items
      .filter((item) => item.kind === 'file')
      .map((item) => item.getAsFile())
      .filter(Boolean);
    if (files.length > 0) {
      e.preventDefault();
      options.handleSelectedImageFiles(files as File[]);
    }
  });

  // 支持向输入区直接拖拽任意文件上传，同时拦截页面级默认文件导航避免误拖偏离开会话。
  const dropZone = options.msgInput.closest('.input-area') || options.msgInput;
  let dragDepth = 0;
  const hasDraggedFiles = (dragEvent: DragEvent) => Array.from(dragEvent.dataTransfer?.types || []).includes('Files');
  dropZone.addEventListener('dragenter', (e: Event) => {
    const dragEvent = e as DragEvent;
    if (!hasDraggedFiles(dragEvent)) return;
    dragEvent.preventDefault();
    dragDepth++;
    dropZone.classList.add('is-dragover');
  });
  dropZone.addEventListener('dragover', (e: Event) => {
    const dragEvent = e as DragEvent;
    if (!hasDraggedFiles(dragEvent)) return;
    dragEvent.preventDefault();
    if (dragEvent.dataTransfer) dragEvent.dataTransfer.dropEffect = 'copy';
  });
  dropZone.addEventListener('dragleave', (e: Event) => {
    const dragEvent = e as DragEvent;
    if (!hasDraggedFiles(dragEvent)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropZone.classList.remove('is-dragover');
  });
  dropZone.addEventListener('drop', (e: Event) => {
    const dragEvent = e as DragEvent;
    dragDepth = 0;
    dropZone.classList.remove('is-dragover');
    const files = Array.from(dragEvent.dataTransfer?.files || []);
    if (files.length > 0) {
      dragEvent.preventDefault();
      options.handleSelectedImageFiles(files);
    }
  });
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('dragover', (e: DragEvent) => {
      if (hasDraggedFiles(e)) e.preventDefault();
    });
    window.addEventListener('drop', (e: DragEvent) => {
      if (hasDraggedFiles(e)) e.preventDefault();
    });
  }

  document.addEventListener('keydown', (e) => {
    // Escape 先交给调试面板的子菜单，再依次关闭其他工具栏面板。
    if (e.key !== 'Escape') return;
    if (options.sessionDebugPanelController?.closeTopmost()) {
      e.preventDefault();
      return;
    }
    if (options.skillMenu.isPanelOpen()) {
      options.skillMenu.closePanel();
      options.skillToggle.focus({ preventScroll: true });
      e.preventDefault();
      return;
    }
    if (options.quickMessagesController.isPanelOpen()) {
      options.quickMessagesController.setPanelOpen(false);
      e.preventDefault();
      return;
    }
    if (!options.cmdMenu.hidden) {
      options.hideCmdMenu();
      e.preventDefault();
    }
  });

  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (target.closest('#session-debug-toggle')) {
      // 调试按钮属于同一工具栏，打开它时先关闭其他主面板。
      panelCoordinator.closeOthers('debug');
      return;
    }
    if (options.skillMenu.isPanelOpen()
      && !isEventWithinPanel(e, !!target.closest('#skill-menu-panel'), 'skill-menu-panel')) {
      options.skillMenu.closePanel();
    }
    if (options.quickMessagesController.isPanelOpen()
      && !target.closest('#quick-message-panel')
      && !target.closest('#quick-message-toggle')) {
      options.quickMessagesController.setPanelOpen(false);
    }
    if (!options.cmdMenu.hidden
      && !target.closest('#cmd-menu')
      && !target.closest('#command-toggle')) {
      options.hideCmdMenu();
    }
    // 分组标签点击会同步重建标签条，事件 target 变成游离节点后 closest() 查不到面板祖先，
    // 必须用派发瞬间固定的 composedPath 判定归属，否则点分组会被误判为面板外点击而收起面板。
    const clickedWithinDebugPanel = isEventWithinPanel(
      e,
      target.closest('#session-debug-panel') !== null,
      'session-debug-panel',
    );
    if (options.sessionDebugPanelController?.isPanelOpen() && !clickedWithinDebugPanel) {
      options.sessionDebugPanelController.closePanel();
    }
  });

  options.quickMessagesController.render();
  options.voiceInputController.updateButton();
  return { sessionControls, openSkills };
}
