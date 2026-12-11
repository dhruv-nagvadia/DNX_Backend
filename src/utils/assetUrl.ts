import { statSync } from 'fs';
import path from 'path';
import { Request } from 'express';

const PUBLIC_DIR = path.resolve(process.cwd(), 'public');
const VERSION_TTL_MS = 60_000;
const versions = new Map<string, { v: string; at: number }>();

/**
 * "?v=<file modified time>" for a curated "/assets/…" file. Photos are replaced in
 * place under the same file name, and phones cache images by URL — without this the
 * app keeps showing the old picture even after a restart. A new version makes a new URL.
 */
function assetVersion(url: string): string {
  const hit = versions.get(url);
  const now = Date.now();
  if (hit && now - hit.at < VERSION_TTL_MS) return hit.v;
  let v = '';
  try {
    const rel = url.replace(/^\/assets\//, '').split('?')[0];
    const file = path.join(PUBLIC_DIR, rel);
    if (file.startsWith(PUBLIC_DIR)) v = `?v=${Math.floor(statSync(file).mtimeMs / 1000)}`;
  } catch {
    // file missing — serve the plain URL
  }
  versions.set(url, { v, at: now });
  return v;
}

/**
 * Asset paths are stored relative (e.g. "/assets/categories/beauty.jpg") so they
 * stay portable across environments; responses make them absolute using the
 * host the client called, so a phone on the LAN gets a URL it can reach.
 */
export function absoluteAsset(req: Request, url: string | null | undefined): string | null | undefined {
  if (!url || /^https?:\/\//.test(url)) return url;
  const versioned = url.startsWith('/assets/') && !url.includes('?') ? url + assetVersion(url) : url;
  return `${req.protocol}://${req.get('host')}${versioned}`;
}
