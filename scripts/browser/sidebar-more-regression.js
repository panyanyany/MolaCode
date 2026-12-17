/** 检查会话行常态底色、手机信息区和不同输入设备上的按钮命中区域。 */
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
      for (const theme of themes) {
        await view.mouse.move(width - 2, 700);
        await view.evaluate(theme => {
          document.activeElement.blur();
          document.documentElement.dataset.theme = theme;
          document.querySelector('#sidebar').classList.add('open');
        }, theme);
        // 常态覆盖选中和未选中行，交互态逐个检查两个按钮中心的实际命中对象。
        const check = async interacting => {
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
        await check(false);
        if (hasTouch) await row.locator('.session-item-more-btn').focus();
        else await row.hover();
        await check(true);
      }
    } finally { await context.close(); }
  }
  return { themes, cases };
}
