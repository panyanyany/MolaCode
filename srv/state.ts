// @ts-nocheck

export const jsonConfigCache = new Map();
export const authAttemptByIp = new Map();
export const activeTokens = new Map();
export const wsSessionMap = new Map();
export const activeProcesses = new Map();
export const sessionListCache = {
  expiresAt: 0,
  sessions: [],
};
