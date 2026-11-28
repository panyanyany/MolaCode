/** 工具栏主面板的最小生命周期接口。 */
export type ToolbarPanelController = {
  closePanel: () => void;
  isPanelOpen: () => boolean;
};

/** 统一关闭除目标面板外的其他面板，保证工具栏只保留一个主面板。 */
export function createToolbarPanelCoordinator(
  panels: Record<string, ToolbarPanelController>,
) {
  return {
    closeOthers(activePanel: string): void {
      Object.entries(panels).forEach(([name, controller]) => {
        if (name !== activePanel) controller.closePanel();
      });
    },
  };
}
