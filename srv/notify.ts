// @ts-nocheck

import https from 'node:https';

export function setupNotify(deps) {
  const {
    notifyConfigPath,
    readCachedJsonConfig,
    writeCachedJsonConfig,
    maskToken,
    plog,
  } = deps;

  function normalizeNotifyConfig(rawConfig) {
    const config = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
    const completionMode = config.completionMode === 'always' ? 'always' : 'background';
    return {
      provider: config.provider || 'off',
      completionMode,
      pushplus: { token: config.pushplus?.token || '' },
      telegram: {
        botToken: config.telegram?.botToken || '',
        chatId: config.telegram?.chatId || '',
      },
      serverchan: { sendKey: config.serverchan?.sendKey || '' },
      feishu: { webhook: config.feishu?.webhook || '' },
      qqbot: { qmsgKey: config.qqbot?.qmsgKey || '' },
    };
  }

  function loadNotifyConfig() {
    const cached = readCachedJsonConfig(notifyConfigPath);
    if (cached) {
      const normalized = normalizeNotifyConfig(cached);
      if (JSON.stringify(normalized) !== JSON.stringify(cached)) {
        writeCachedJsonConfig(notifyConfigPath, normalized);
      }
      return normalized;
    }
    const token = process.env.PUSHPLUS_TOKEN || '';
    const config = normalizeNotifyConfig({
      provider: token ? 'pushplus' : 'off',
      pushplus: { token },
    });
    writeCachedJsonConfig(notifyConfigPath, config);
    return config;
  }

  function saveNotifyConfig(config) {
    writeCachedJsonConfig(notifyConfigPath, normalizeNotifyConfig(config));
  }

  function getNotifyConfigMasked() {
    const config = loadNotifyConfig();
    return {
      provider: config.provider,
      completionMode: config.completionMode,
      pushplus: { token: maskToken(config.pushplus?.token) },
      telegram: { botToken: maskToken(config.telegram?.botToken), chatId: config.telegram?.chatId || '' },
      serverchan: { sendKey: maskToken(config.serverchan?.sendKey) },
      feishu: { webhook: maskToken(config.feishu?.webhook) },
      qqbot: { qmsgKey: maskToken(config.qqbot?.qmsgKey) },
    };
  }

  function validateFeishuWebhook(rawUrl) {
    try {
      const parsed = new URL(String(rawUrl || '').trim());
      if (parsed.protocol !== 'https:') {
        return { ok: false, error: '飞书 Webhook 必须使用 HTTPS' };
      }
      const host = parsed.hostname.toLowerCase();
      const hostAllowed = host === 'feishu.cn'
        || host.endsWith('.feishu.cn')
        || host === 'larksuite.com'
        || host.endsWith('.larksuite.com');
      if (!hostAllowed) {
        return { ok: false, error: '飞书 Webhook 域名不合法' };
      }
      return { ok: true };
    } catch {
      return { ok: false, error: '飞书 Webhook URL 无效' };
    }
  }

  function sendNotification(title, content) {
    const config = loadNotifyConfig();
    if (!config.provider || config.provider === 'off') return Promise.resolve({ ok: true, skipped: true });

    return new Promise((resolve) => {
      let url;
      let data;
      let isFormData = false;
      switch (config.provider) {
        case 'pushplus':
          if (!config.pushplus?.token) return resolve({ ok: false, error: 'PushPlus token 未配置' });
          url = 'https://www.pushplus.plus/send';
          data = JSON.stringify({ token: config.pushplus.token, title, content, template: 'txt' });
          break;
        case 'telegram':
          if (!config.telegram?.botToken || !config.telegram?.chatId) return resolve({ ok: false, error: 'Telegram botToken 或 chatId 未配置' });
          url = `https://api.telegram.org/bot${config.telegram.botToken}/sendMessage`;
          data = JSON.stringify({ chat_id: config.telegram.chatId, text: `${title}\n\n${content}` });
          break;
        case 'serverchan':
          if (!config.serverchan?.sendKey) return resolve({ ok: false, error: 'Server酱 sendKey 未配置' });
          url = `https://sctapi.ftqq.com/${config.serverchan.sendKey}.send`;
          data = JSON.stringify({ title, desp: content });
          break;
        case 'feishu': {
          if (!config.feishu?.webhook) return resolve({ ok: false, error: '飞书 Webhook 未配置' });
          const validation = validateFeishuWebhook(config.feishu.webhook);
          if (!validation.ok) return resolve({ ok: false, error: validation.error });
          url = config.feishu.webhook;
          data = JSON.stringify({ msg_type: 'text', content: { text: `${title}\n\n${content}` } });
          break;
        }
        case 'qqbot':
          if (!config.qqbot?.qmsgKey) return resolve({ ok: false, error: 'Qmsg Key 未配置' });
          url = `https://qmsg.zendee.cn/send/${config.qqbot.qmsgKey}`;
          data = `msg=${encodeURIComponent(`${title}\n\n${content}`)}`;
          isFormData = true;
          break;
        default:
          return resolve({ ok: false, error: `未知通知方式: ${config.provider}` });
      }

      const parsed = new URL(url);
      const req = https.request(parsed, {
        method: 'POST',
        headers: {
          'Content-Type': isFormData ? 'application/x-www-form-urlencoded' : 'application/json',
          'Content-Length': Buffer.byteLength(data),
        },
      }, (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          plog?.('INFO', 'notify_response', { provider: config.provider, status: res.statusCode, body: body.slice(0, 200) });
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: body.slice(0, 200) });
        });
      });
      req.on('error', (error) => {
        plog?.('WARN', 'notify_error', { provider: config.provider, error: error?.message || String(error) });
        resolve({ ok: false, error: error?.message || String(error) });
      });
      req.setTimeout(10000, () => req.destroy(new Error('notification timeout')));
      req.write(data);
      req.end();
    });
  }

  function shouldSendTaskCompletionNotification(options = {}) {
    const config = loadNotifyConfig();
    if (config.completionMode === 'always') return true;
    return !options.hasLiveViewers;
  }

  return {
    getNotifyConfigMasked,
    loadNotifyConfig,
    saveNotifyConfig,
    sendNotification,
    shouldSendTaskCompletionNotification,
  };
}
