/** 检查会话行常态底色、手机信息区、项目菜单和不同输入设备上的按钮命中区域。 */
async page => {
  const themes = ['molacode-light', 'molacode', 'default', 'localhost'];
  const cases = [[390, true], [728, true], [729, false], [768, false], [820, true], [1440, false]];
  for (const [width, hasTouch] of cases) {
    const context = await page.context().browser().newContext({ viewport: { width, height: 900 }, hasTouch });
    try {
      const view = await context.newPage();
      await view.goto('http://127.0.0.1:8124/sidebar');
      await view.addStyleTag({ content: '* { transition: none !important; }' });
      const row = view.locator('.session-item[data-id="a1"]');
      const projectHeader = view.locator('.project-group[data-project-id="toolbar-old"] .project-group-header');
      for (const theme of themes) {
        await view.mouse.move(width - 2, 700);
        await view.evaluate(theme => {
          document.activeElement.blur();
          document.documentElement.dataset.theme = theme;
          document.querySelector('#sidebar').classList.add('open');
        }, theme);
        // 常态覆盖选中和未选中行，交互态逐个检查按钮中心的实际命中对象（含桌面与移动端项目 ⋯ 按钮）。
        const checkRow = async interacting => {
          const failure = await view.evaluate(interacting => {
            const hit = (button, rect) => button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
            for (const row of document.querySelectorAll('.session-item')) {
              if (interacting && row.dataset.id !== 'a1') continue;
              const button = row.querySelector('.session-item-more-btn');
              const rect = button.getBoundingClientRect();
              const style = getComputedStyle(button);
              const clear = 'rgba(0, 0, 0, 0)';
              if (!interacting && (style.backgroundColor !== clear || style.borderTopColor !== clear || style.boxShadow !== 'none')) return '常态底色、边框或阴影异常';
              if (rect.right > row.getBoundingClientRect().right || !hit(button, rect)) return '更多按钮越界或无法命中';
              if (interacting && innerWidth > 728) {
                const del = row.querySelector('.session-item-btn.delete');
                const action = del.getBoundingClientRect();
                if (action.right > rect.left || !hit(del, action)) return '删除按钮重叠或无法命中';
              } else {
                const meta = row.querySelector('.session-item-updated').getBoundingClientRect();
                if (!meta.width || meta.right > rect.left) return '会话信息被隐藏或遮挡';
              }
            }
          }, interacting);
          if (failure) throw new Error(`${theme} ${width}px interacting=${interacting} ${failure}`);
        };
        const checkProjectMore = async interacting => {
          const failure = await view.evaluate(({ interacting, hasTouch }) => {
            const hit = (button, rect) => button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
            const header = document.querySelector('.project-group[data-project-id="toolbar-old"] .project-group-header');
            const button = header?.querySelector('.project-group-more-btn');
            if (!header || !button) return '缺少项目更多按钮';
            const style = getComputedStyle(button);
            const actionsStyle = getComputedStyle(header.querySelector('.project-group-actions'));
            const expectVisible = interacting || hasTouch || innerWidth <= 728;
            if (!expectVisible) return null;
            if (style.display === 'none' || Number(actionsStyle.opacity) < 1) return '项目更多按钮未显露';
            const rect = button.getBoundingClientRect();
            if (!rect.width || !rect.height || rect.right > header.getBoundingClientRect().right + 1 || !hit(button, rect)) {
              return '项目更多按钮越界或无法命中';
            }
            return null;
          }, { interacting, hasTouch });
          if (failure) throw new Error(`${theme} ${width}px interacting=${interacting} ${failure}`);
        };
        await checkRow(false);
        await checkProjectMore(false);
        if (hasTouch) {
          await projectHeader.locator('.project-group-more-btn').focus();
          await checkProjectMore(true);
          await row.locator('.session-item-more-btn').focus();
        } else {
          await projectHeader.hover();
          await checkProjectMore(true);
          await row.hover();
        }
        await checkRow(true);
      }
      // 在最后一个主题下验证项目菜单能随排序模式从「排在最前」切换为「置顶」。
      if (!hasTouch) await projectHeader.hover();
      await projectHeader.locator('.project-group-more-btn').click();
      const defaultMenuText = await view.locator('.sidebar-ctx-menu').innerText();
      if (!defaultMenuText.includes('排在最前')) throw new Error(`${width}px 默认排序缺少排在最前: ${defaultMenuText}`);
      await view.keyboard.press('Escape');
      await view.locator('#sidebar-settings-btn').click();
      await view.locator('.sidebar-ctx-menu-item', { hasText: '按更新时间排序' }).click();
      if (!hasTouch) await projectHeader.hover();
      await projectHeader.locator('.project-group-more-btn').click();
      const updatedMenuText = await view.locator('.sidebar-ctx-menu').innerText();
      if (!updatedMenuText.includes('置顶')) throw new Error(`${width}px 更新时间排序缺少置顶: ${updatedMenuText}`);
      await view.keyboard.press('Escape');
    } finally { await context.close(); }
  }
  return { themes, cases };
}
