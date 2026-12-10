import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { IProviderAuth } from '@/shared/interfaces.js';
import type { CliVersionProbe, ProviderAuthStatus } from '@/shared/types.js';
import { probeCliVersion } from '@/shared/utils.js';

export class AntigravityProviderAuth implements IProviderAuth {
  checkInstalled(): CliVersionProbe {
    return probeCliVersion('agy', ['--version']);
  }

  async getStatus(): Promise<ProviderAuthStatus> {
    const { installed, version: installedVersion } = this.checkInstalled();
    if (!installed) {
      return {
        installed: false,
        provider: 'antigravity',
        installedVersion: null,
        authenticated: false,
        email: null,
        method: null,
        error: 'Antigravity CLI (agy) is not installed',
      };
    }

    const cliDir = path.join(os.homedir(), '.gemini', 'antigravity-cli');
    const hasInstallation = fs.existsSync(path.join(cliDir, 'installation_id'))
      || fs.existsSync(path.join(cliDir, 'settings.json'));

    return {
      installed: true,
      provider: 'antigravity',
      installedVersion,
      authenticated: hasInstallation,
      email: hasInstallation ? 'Antigravity CLI' : null,
      method: hasInstallation ? 'credentials_file' : null,
      error: hasInstallation ? undefined : 'Run `agy` in a terminal to authenticate',
    };
  }
}
