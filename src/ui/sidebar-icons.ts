/** 侧栏会话与项目共用的状态图标，保持列表和项目头的图形一致。 */
export const SESSION_FLAG_ICON_MARKUP =
  '<svg class="session-item-flag-icon" width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">'
  + '<path d="M3.5 2a.75.75 0 0 1 .75.75v11.5a.75.75 0 0 1-1.5 0V2.75A.75.75 0 0 1 3.5 2Z"/>'
  + '<path d="M4 2.5h9.2L11.1 6.25 13.2 10H4V2.5Z"/>'
  + '</svg>';

/** 置顶图钉与旗子共用投影模块，避免侧栏各区域各自维护图标路径。 */
export const PROJECT_PIN_ICON_MARKUP =
  '<svg class="project-group-pin-icon" width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">'
  + '<path transform="rotate(35 12 12)" d="M16.5 12V4.5h.5a1 1 0 1 0 0-2H7a1 1 0 0 0 0 2h.5V12l-2 2v1.8h5.5V21a1 1 0 1 0 2 0v-5.2H18.5V14l-2-2z"/>'
  + '</svg>';
