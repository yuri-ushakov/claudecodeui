import fs from 'node:fs';
import path from 'node:path';

/**
 * Resolves additional workspace directories a project grants its agent sessions.
 * Reads `<workingDirectory>/.claude/settings.json` (`permissions.additionalDirectories`),
 * optional per-run `extraDirs`, and `CLOUDCLI_ADDITIONAL_DIRS` (`:`-separated),
 * returning unique existing directory paths.
 */
export function resolveProjectAdditionalDirectories(
  workingDirectory: string,
  extraDirs?: unknown,
): string[] {
  const candidates: string[] = [];

  if (Array.isArray(extraDirs)) {
    for (const item of extraDirs) {
      if (typeof item === 'string' && item.trim()) {
        candidates.push(item.trim());
      }
    }
  }

  const envDirs = process.env.CLOUDCLI_ADDITIONAL_DIRS;
  if (envDirs) {
    for (const entry of envDirs.split(path.delimiter)) {
      if (entry.trim()) {
        candidates.push(entry.trim());
      }
    }
  }

  if (workingDirectory) {
    const claudeSettingsPath = path.join(workingDirectory, '.claude', 'settings.json');
    try {
      const parsed = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8')) as {
        permissions?: { additionalDirectories?: unknown };
      };
      const dirs = parsed?.permissions?.additionalDirectories;
      if (Array.isArray(dirs)) {
        for (const entry of dirs) {
          if (typeof entry === 'string' && entry.trim()) {
            candidates.push(entry.trim());
          }
        }
      }
    } catch {
      // No settings file or unreadable; skip silently.
    }
  }

  const resolvedWorkingDir = workingDirectory ? path.resolve(workingDirectory) : '';
  const seen = new Set<string>();
  const result: string[] = [];

  for (const raw of candidates) {
    const resolved = path.resolve(workingDirectory || process.cwd(), raw);
    if (resolved === resolvedWorkingDir || seen.has(resolved)) {
      continue;
    }
    try {
      if (fs.statSync(resolved).isDirectory()) {
        seen.add(resolved);
        result.push(resolved);
      }
    } catch {
      // Directory does not exist on this host.
    }
  }

  return result;
}
