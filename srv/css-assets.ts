// @ts-nocheck

import fs from 'node:fs';
import path from 'node:path';

function assetVersion(filePath) {
  try {
    return Math.trunc(fs.statSync(filePath).mtimeMs).toString(36);
  } catch {
    return 'dev';
  }
}

function assetMtimeMs(filePath) {
  try {
    return Math.trunc(fs.statSync(filePath).mtimeMs);
  } catch {
    return 0;
  }
}

function collectLocalImportPaths(css, cssDir, publicRoot) {
  const root = path.resolve(publicRoot);
  const paths = [];
  css.replace(/@import\s+(?:url\(\s*)?(["'])([^"']+)\1\s*\)?\s*;/g, (_match, _quote, rawUrl) => {
    const url = String(rawUrl || '').trim();
    if (!url || /^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('//')) return '';
    const [pathname] = url.split(/[?#]/);
    const assetPath = path.resolve(cssDir, pathname);
    if (assetPath.startsWith(`${root}${path.sep}`)) paths.push(assetPath);
    return '';
  });
  return paths;
}

function versionImportUrl(rawUrl, cssDir, publicRoot) {
  const url = String(rawUrl || '').trim();
  if (!url || /^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('//') || url.includes('?')) return url;
  const [pathname, hash = ''] = url.split('#');
  const assetPath = path.resolve(cssDir, pathname);
  const root = path.resolve(publicRoot);
  if (!assetPath.startsWith(`${root}${path.sep}`) && assetPath !== root) return url;
  const version = assetVersion(assetPath);
  return `${pathname}?v=${encodeURIComponent(version)}${hash ? `#${hash}` : ''}`;
}

export function renderVersionedCssImports(filePath, publicRoot) {
  const css = fs.readFileSync(filePath, 'utf8');
  const cssDir = path.dirname(filePath);
  return css.replace(/@import\s+(?:url\(\s*)?(["'])([^"']+)\1\s*\)?\s*;/g, (match, quote, rawUrl) => {
    const nextUrl = versionImportUrl(rawUrl, cssDir, publicRoot);
    return match.replace(rawUrl, nextUrl);
  });
}

export function getVersionedCssAssetVersion(filePath, publicRoot) {
  try {
    const css = fs.readFileSync(filePath, 'utf8');
    const cssDir = path.dirname(filePath);
    const mtimes = [assetMtimeMs(filePath), ...collectLocalImportPaths(css, cssDir, publicRoot).map(assetMtimeMs)];
    const latest = Math.max(...mtimes);
    return latest > 0 ? latest.toString(36) : 'dev';
  } catch {
    return 'dev';
  }
}
