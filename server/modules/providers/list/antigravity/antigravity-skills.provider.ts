import os from 'node:os';
import path from 'node:path';

import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderSkillSource } from '@/shared/types.js';

export class AntigravitySkillsProvider extends SkillsProvider {
  constructor() {
    super('antigravity');
  }

  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    const sources: ProviderSkillSource[] = [
      {
        scope: 'user',
        rootDir: path.join(os.homedir(), '.gemini', 'config', 'skills'),
        commandPrefix: '/',
      },
    ];

    if (workspacePath) {
      sources.push(
        {
          scope: 'project',
          rootDir: path.join(workspacePath, '.agents', 'skills'),
          commandPrefix: '/',
        },
        {
          scope: 'project',
          rootDir: path.join(workspacePath, '.claude', 'skills'),
          commandPrefix: '/',
        },
      );
    }

    return sources;
  }
}
