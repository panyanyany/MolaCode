// 可热重载静态资源的版本通知；从消息分发器中独立出来，避免 handlers 文件继续增长。

const RELOADABLE_ASSET_NAMES = new Set(['app.next.js', 'tw.css', 'style.css', 'msg-meta-bar.css']);

export function handleAssetVersionChangedMessage(msg: any): void {
  const win = window as any;
  if (!RELOADABLE_ASSET_NAMES.has(msg?.name)) return;
  if (!msg?.version) return;
  if (!win.__wcAssetVersions) win.__wcAssetVersions = {};
  const currentVersion = win.__wcAssetVersions[msg?.name];
  if (currentVersion === msg.version) return;
  console.info('[wc-next] asset version changed', {
    name: msg.name,
    from: currentVersion,
    to: msg.version,
  });
  // 错误示范：只设置 __wcAssetVersion 而不回写 __wcAssetVersions，会让同名资源的版本状态停在旧值。
  win.__wcAssetVersions[msg.name] = msg.version;
  win.__wcAssetVersion = msg.name === 'app.next.js' ? msg.version : win.__wcAssetVersion;
  location.reload();
}
