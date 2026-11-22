import type {
  ProviderExecutionBackend,
  ProviderExecutionSession,
  ProviderSessionConfig,
} from '@/core/execution';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';

import type { T3CodeServerService } from '../rpc/T3CodeServerService';
import { T3CodeExecutionSession } from './T3CodeExecutionSession';

export class T3CodeExecutionBackend implements ProviderExecutionBackend {
  readonly providerId = 't3code' as const;

  private readonly host: ProviderRuntimeHost;
  private readonly serverService: T3CodeServerService;

  constructor(
    host: ProviderRuntimeHost,
    deps: { serverService: T3CodeServerService },
  ) {
    this.host = host;
    this.serverService = deps.serverService;
  }

  createSession(config: ProviderSessionConfig): ProviderExecutionSession {
    return new T3CodeExecutionSession(this.host, config, this.serverService);
  }
}
