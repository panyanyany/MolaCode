// @ts-nocheck

import fs from 'node:fs';
import crypto from 'node:crypto';

export function setupAuth(deps) {
  const {
    authConfigPath,
    authAttemptByIp,
    activeTokens,
    authTokenTtlMs,
    authLockWindowMs,
    authMaxFailures,
    passwordHashBytes,
    passwordSaltBytes,
    readCachedJsonConfig,
    writeCachedJsonConfig,
    plog,
    sendConnectionDebug,
  } = deps;

  function timingSafeStringEqual(left, right) {
    const leftBuf = Buffer.from(String(left ?? ''), 'utf8');
    const rightBuf = Buffer.from(String(right ?? ''), 'utf8');
    const maxLen = Math.max(leftBuf.length, rightBuf.length, 1);
    const paddedLeft = Buffer.alloc(maxLen);
    const paddedRight = Buffer.alloc(maxLen);
    leftBuf.copy(paddedLeft);
    rightBuf.copy(paddedRight);
    return crypto.timingSafeEqual(paddedLeft, paddedRight) && leftBuf.length === rightBuf.length;
  }

  function generateRandomPassword(length = 12) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const bytes = crypto.randomBytes(length);
    let result = '';
    for (let i = 0; i < length; i += 1) result += chars[bytes[i] % chars.length];
    return result;
  }

  function hashPassword(password) {
    const salt = crypto.randomBytes(passwordSaltBytes).toString('hex');
    const hash = crypto.scryptSync(String(password || ''), salt, passwordHashBytes).toString('hex');
    return `scrypt:${salt}:${hash}`;
  }

  function isPasswordHashFormat(stored) {
    const parts = String(stored || '').split(':');
    return parts.length === 3 && parts[0] === 'scrypt' && parts[1] && /^[a-f0-9]+$/i.test(parts[2]);
  }

  function verifyPasswordHash(password, stored) {
    if (!isPasswordHashFormat(stored)) return false;
    try {
      const [, salt, expectedHex] = String(stored).split(':');
      const derivedHex = crypto.scryptSync(String(password || ''), salt, passwordHashBytes).toString('hex');
      return timingSafeStringEqual(derivedHex, expectedHex);
    } catch {
      return false;
    }
  }

  function normalizeAuthConfig(raw) {
    const mustChange = !!raw?.mustChange;
    if (isPasswordHashFormat(raw?.passwordHash)) return { passwordHash: String(raw.passwordHash), mustChange };
    if (typeof raw?.password === 'string' && raw.password) return { passwordHash: hashPassword(raw.password), mustChange };
    return null;
  }

  function saveAuthConfig(config) {
    const normalized = normalizeAuthConfig(config);
    if (!normalized) return;
    writeCachedJsonConfig(authConfigPath, normalized);
  }

  function loadAuthConfig() {
    try {
      if (fs.existsSync(authConfigPath)) {
        const rawConfig = JSON.parse(fs.readFileSync(authConfigPath, 'utf8'));
        const normalized = normalizeAuthConfig(rawConfig);
        if (normalized) {
          if (!isPasswordHashFormat(rawConfig?.passwordHash) || rawConfig?.password) {
            saveAuthConfig(normalized);
            plog('INFO', 'auth_password_migrated_to_hash', {});
          }
          return normalized;
        }
      }
    } catch {}

    const envPw = process.env.CC_WEB_PASSWORD;
    if (envPw && envPw !== 'changeme') {
      const config = { passwordHash: hashPassword(envPw), mustChange: false };
      saveAuthConfig(config);
      return config;
    }

    const pw = generateRandomPassword(12);
    const config = { passwordHash: hashPassword(pw), mustChange: true };
    saveAuthConfig(config);
    console.log('========================================');
    console.log('  自动生成初始密码: ' + pw);
    console.log('  首次登录后将要求修改密码');
    console.log('========================================');
    return config;
  }

  function validatePasswordStrength(pw) {
    if (!pw || pw.length < 8) return { valid: false, message: '密码长度至少 8 位' };
    let types = 0;
    if (/[a-z]/.test(pw)) types += 1;
    if (/[A-Z]/.test(pw)) types += 1;
    if (/[0-9]/.test(pw)) types += 1;
    if (/[^a-zA-Z0-9]/.test(pw)) types += 1;
    if (types < 2) return { valid: false, message: '密码需包含至少 2 种字符类型（大写/小写/数字/特殊字符）' };
    return { valid: true, message: '' };
  }

  function hasConfiguredPassword(passwordHash) {
    return !!passwordHash;
  }

  function verifyConfiguredPassword(inputPassword, passwordHash) {
    return !!passwordHash && verifyPasswordHash(inputPassword, passwordHash);
  }

  function getAuthLockState(ip, now = Date.now()) {
    const state = authAttemptByIp.get(ip);
    if (!state) return { locked: false, remainingMs: 0, count: 0 };
    if (state.lockedUntil && state.lockedUntil > now) {
      return { locked: true, remainingMs: state.lockedUntil - now, count: state.count || 0 };
    }
    if (state.lockedUntil && state.lockedUntil <= now) authAttemptByIp.delete(ip);
    return { locked: false, remainingMs: 0, count: 0 };
  }

  function clearAuthFailures(ip) {
    if (!ip) return;
    authAttemptByIp.delete(ip);
  }

  function recordAuthFailure(ip, now = Date.now()) {
    const prev = authAttemptByIp.get(ip) || { count: 0, firstAt: now, lockedUntil: 0 };
    const count = prev.firstAt + authLockWindowMs < now ? 1 : prev.count + 1;
    const firstAt = prev.firstAt + authLockWindowMs < now ? now : prev.firstAt;
    const lockedUntil = count >= authMaxFailures ? now + authLockWindowMs : 0;
    const next = { count, firstAt, lockedUntil };
    authAttemptByIp.set(ip, next);
    return { locked: lockedUntil > now, remainingMs: lockedUntil > now ? lockedUntil - now : 0, count };
  }

  function rememberActiveToken(token, now = Date.now()) {
    if (!token) return null;
    activeTokens.set(token, now + authTokenTtlMs);
    return token;
  }

  function hasActiveToken(token, now = Date.now()) {
    if (!token) return false;
    const expiresAt = activeTokens.get(token);
    if (!expiresAt) return false;
    if (expiresAt <= now) {
      activeTokens.delete(token);
      return false;
    }
    activeTokens.set(token, now + authTokenTtlMs);
    return true;
  }

  function handleAuthMessage(ws, msg, context) {
    const { clientIp, authConfig, passwordHash, wsSend, issueToken } = context;
    if (!hasConfiguredPassword(passwordHash)) {
      wsSend(ws, { type: 'auth_result', success: false, error: '服务器密码未配置' });
      return { authConfig, passwordHash, handled: true };
    }
    const tokenValid = hasActiveToken(msg.token);
    if (tokenValid) {
      clearAuthFailures(clientIp);
      const nextAuthToken = msg.token;
      rememberActiveToken(nextAuthToken);
      ws.isAuthenticated = true;
      ws.authToken = nextAuthToken;
      wsSend(ws, { type: 'auth_result', success: true, serverTime: Date.now(), token: nextAuthToken, mustChangePassword: !!authConfig.mustChange });
      sendConnectionDebug?.(ws, 'auth-validated', { method: 'token' });
      return { authConfig, passwordHash, handled: true, authenticated: true };
    }
    const lockState = getAuthLockState(clientIp);
    if (lockState.locked) {
      wsSend(ws, {
        type: 'auth_result',
        success: false,
        error: `登录失败次数过多，请 ${Math.ceil(lockState.remainingMs / 1000)} 秒后重试`,
      });
      return { authConfig, passwordHash, handled: true };
    }
    const passwordValid = verifyConfiguredPassword(String(msg.password || ''), passwordHash);
    if (passwordValid) {
      clearAuthFailures(clientIp);
      const nextAuthToken = issueToken();
      rememberActiveToken(nextAuthToken);
      ws.isAuthenticated = true;
      ws.authToken = nextAuthToken;
      wsSend(ws, { type: 'auth_result', success: true, serverTime: Date.now(), token: nextAuthToken, mustChangePassword: !!authConfig.mustChange });
      sendConnectionDebug?.(ws, 'auth-validated', { method: 'password' });
      return { authConfig, passwordHash, handled: true, authenticated: true };
    }
    const authState = recordAuthFailure(clientIp);
    ws.isAuthenticated = false;
    ws.authToken = null;
    wsSend(ws, {
      type: 'auth_result',
      success: false,
      error: authState.locked ? `登录失败次数过多，请 ${Math.ceil(authState.remainingMs / 1000)} 秒后重试` : '认证失败',
    });
    return { authConfig, passwordHash, handled: true };
  }

  function handleChangePassword(ws, msg, context) {
    let nextAuthConfig = context.authConfig;
    let nextPasswordHash = context.passwordHash;
    const currentPassword = String(msg?.currentPassword || '');
    const newPassword = String(msg?.newPassword || '');
    if (!nextAuthConfig?.mustChange) {
      if (!currentPassword) {
        context.wsSend(ws, { type: 'password_changed', success: false, message: '请输入当前密码' });
        return { authConfig: nextAuthConfig, passwordHash: nextPasswordHash };
      }
      if (!verifyConfiguredPassword(currentPassword, nextPasswordHash)) {
        context.wsSend(ws, { type: 'password_changed', success: false, message: '当前密码错误' });
        return { authConfig: nextAuthConfig, passwordHash: nextPasswordHash };
      }
    }
    const strength = validatePasswordStrength(newPassword);
    if (!strength.valid) {
      context.wsSend(ws, { type: 'password_changed', success: false, message: strength.message });
      return { authConfig: nextAuthConfig, passwordHash: nextPasswordHash };
    }
    nextAuthConfig = { passwordHash: hashPassword(newPassword), mustChange: false };
    saveAuthConfig(nextAuthConfig);
    nextPasswordHash = nextAuthConfig.passwordHash;
    activeTokens.clear();
    const newToken = context.issueToken();
    rememberActiveToken(newToken);
    ws.authToken = newToken;
    ws.isAuthenticated = true;
    context.wsSend(ws, { type: 'password_changed', success: true, token: newToken, message: '密码修改成功' });
    return { authConfig: nextAuthConfig, passwordHash: nextPasswordHash };
  }

  return {
    clearAuthFailures,
    getAuthLockState,
    handleAuthMessage,
    handleChangePassword,
    hasActiveToken,
    hasConfiguredPassword,
    hashPassword,
    loadAuthConfig,
    normalizeAuthConfig,
    recordAuthFailure,
    rememberActiveToken,
    saveAuthConfig,
    validatePasswordStrength,
    verifyConfiguredPassword,
  };
}
