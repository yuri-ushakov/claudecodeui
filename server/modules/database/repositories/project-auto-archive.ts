import os from 'node:os';
import path from 'node:path';
import { Minimatch } from 'minimatch';

import { normalizeProjectPath } from '@/shared/utils.js';

const SERVER_HOME = os.homedir();
const DEFAULT_PATTERNS = ['/data/tmp/**', '/tmp/**', '~/Projects/*-*'];
const DEFAULT_ALLOWED_PATHS = [
    'hq',
    'BinanceGate',
    'BinanceGate-md-latency',
    'BinanceGate-hotwire-core',
    'StatArbResearcch',
    'pro.aws-cluster-manager-web',
    'aws-cluster-manager-web',
    'md-collectors',
    'QUASAR',
    'Blink',
    'PC',
    'VPN',
    'openclaw_yuri',
].map((name) => `~/Projects/${name}`);

type ArchivePolicy = {
    patterns: Minimatch[];
    allowedPaths: Set<string>;
};

let cachedSetting: { raw: string | undefined; policy: ArchivePolicy } | undefined;

function normalizeSettingPath(value: string): string {
    const trimmed = value.trim();
    return normalizeProjectPath(trimmed.startsWith('~/') ? path.join(SERVER_HOME, trimmed.slice(2)) : trimmed);
}

function readPathList(value: unknown, defaults: string[]): string[] {
    if (value === undefined) {
        return defaults.map(normalizeSettingPath);
    }
    if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string' && entry.trim())) {
        throw new Error('Expected a list of non-empty paths');
    }
    const normalized = value.map(normalizeSettingPath);
    if (!normalized.every((entry) => path.isAbsolute(entry))) {
        throw new Error('Expected absolute paths');
    }
    return normalized;
}

function buildPolicy(raw: string | undefined): ArchivePolicy {
    const config: unknown = raw === undefined ? {} : JSON.parse(raw);
    if (config === null || typeof config !== 'object' || Array.isArray(config)) {
        throw new Error('Expected an object');
    }
    const { patterns, allowedPaths } = config as Record<string, unknown>;
    return {
        patterns: readPathList(patterns, DEFAULT_PATTERNS).map((pattern) =>
            new Minimatch(pattern, {
                dot: true,
                platform: process.platform,
                windowsPathsNoEscape: process.platform === 'win32',
                nonegate: true,
                nocomment: true,
            }),
        ),
        allowedPaths: new Set(readPathList(allowedPaths, DEFAULT_ALLOWED_PATHS)),
    };
}

/** Used by the project repository to set the initial archive state of discovered projects. */
export function shouldArchiveDiscoveredProject(normalizedProjectPath: string): boolean {
    const raw = process.env.CLOUDCLI_PROJECT_AUTO_ARCHIVE;
    if (!cachedSetting || cachedSetting.raw !== raw) {
        try {
            cachedSetting = { raw, policy: buildPolicy(raw) };
        } catch {
            console.warn('[Projects] Invalid CLOUDCLI_PROJECT_AUTO_ARCHIVE setting, using defaults');
            cachedSetting = { raw, policy: buildPolicy(undefined) };
        }
    }

    const { patterns, allowedPaths } = cachedSetting.policy;
    return !allowedPaths.has(normalizedProjectPath) && patterns.some((pattern) => pattern.match(normalizedProjectPath));
}
