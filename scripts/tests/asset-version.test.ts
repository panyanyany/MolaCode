import assert from 'node:assert/strict';
import test from 'node:test';

import { handleAssetVersionChangedMessage } from '../../src/ws/asset-version';

test('asset version 更新后回写资源版本并避免同版本重复 reload', () => {
  const win: any = {
    __wcAssetVersions: {},
    __wcAssetVersion: null,
    reloadCount: 0,
    reload() { this.reloadCount += 1; },
  };
  (globalThis as any).window = win;
  (globalThis as any).location = {
    reload: () => win.reloadCount += 1,
  };

  handleAssetVersionChangedMessage({ name: 'app.next.js', version: 'v2' });
  assert.equal(win.__wcAssetVersions['app.next.js'], 'v2');
  assert.equal(win.__wcAssetVersion, 'v2');
  assert.equal(win.reloadCount, 1);

  handleAssetVersionChangedMessage({ name: 'app.next.js', version: 'v2' });
  assert.equal(win.reloadCount, 1);

  handleAssetVersionChangedMessage({ name: 'tw.css', version: 'css-2' });
  assert.equal(win.__wcAssetVersions['tw.css'], 'css-2');
  assert.equal(win.__wcAssetVersion, 'v2');
  assert.equal(win.reloadCount, 2);

  delete (globalThis as any).window;
  delete (globalThis as any).location;
});
