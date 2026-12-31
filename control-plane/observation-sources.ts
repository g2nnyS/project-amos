/**
 * Best-effort startup discovery of observation (log-only) audit logs.
 *
 * The console reads observation logs only from paths fixed at startup; request
 * data can never choose a file. Explicit `--audit-log` paths win. When none are
 * given, this module derives candidate paths from configuration the operator
 * already wrote: the repository's OpenCode plugin entry and `.pi/amos.json`
 * files. Discovery never throws and silently skips missing, unreadable,
 * malformed or symlinked candidates.
 */

import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

import { parseJsonc } from './jsonc.ts';

export interface ObservationSourceDiscoveryOptions {
  /** Checkout or packaged root containing constraints and optional repo config. */
  readonly rootDir: string;
  /** Session workspace (the repository root when started from a checkout). */
  readonly workspace?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRegularFile(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

function readJsoncFile(path: string): unknown {
  try {
    return parseJsonc(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

function opencodeLogPaths(rootDir: string): string[] {
  const paths: string[] = [];
  for (const name of ['opencode.jsonc', 'opencode.json']) {
    const configPath = resolve(rootDir, name);
    if (!isRegularFile(configPath)) continue;
    const document = readJsoncFile(configPath);
    if (!isRecord(document) || !Array.isArray(document.plugins)) continue;
    for (const entry of document.plugins) {
      if (!isRecord(entry) || typeof entry.package !== 'string') continue;
      if (!entry.package.replace(/\\/g, '/').includes('adapters/opencode-v2')) {
        continue;
      }
      const options = entry.options;
      if (!isRecord(options) || typeof options.logPath !== 'string') continue;
      if (options.logPath.trim().length === 0) continue;
      paths.push(resolve(rootDir, options.logPath));
    }
  }
  return paths;
}

function piLogPath(directory: string): string | null {
  const configPath = resolve(directory, '.pi', 'amos.json');
  if (!isRegularFile(configPath)) return null;
  const config = readJsonFile(configPath);
  if (!isRecord(config) || typeof config.logPath !== 'string') return null;
  if (config.logPath.trim().length === 0) return null;
  return resolve(directory, config.logPath);
}

/**
 * Candidate observation log files in deterministic order, deduplicated by
 * resolved absolute path and limited to existing regular files.
 */
export function discoverObservationLogPaths(
  options: ObservationSourceDiscoveryOptions,
): string[] {
  const rootDir = resolve(options.rootDir);
  const candidates: string[] = [];

  candidates.push(...opencodeLogPaths(rootDir));

  const rootPiLog = piLogPath(rootDir);
  if (rootPiLog !== null) candidates.push(rootPiLog);

  if (options.workspace !== undefined) {
    const workspace = resolve(options.workspace);
    if (workspace !== rootDir) {
      const workspacePiLog = piLogPath(workspace);
      if (workspacePiLog !== null) candidates.push(workspacePiLog);
    }
  }

  const seen = new Set<string>();
  const discovered: string[] = [];
  for (const candidate of candidates) {
    const absolute = resolve(candidate);
    if (!isAbsolute(absolute)) continue;
    if (seen.has(absolute)) continue;
    seen.add(absolute);
    if (!isRegularFile(absolute)) continue;
    discovered.push(absolute);
  }
  return discovered;
}
