import type { ProviderChatUIConfig } from '../../../core/providers/types';
import { T3CODE_PROVIDER_ICON } from '../../../shared/icons';
import { T3CODE_PERMISSION_MODE_OPTIONS } from '../permissionModes';
import { t3codeModelPolicy } from '../T3CodeModelPolicy';

export const t3codeChatUIConfig: ProviderChatUIConfig = {
  ...t3codeModelPolicy,
  getPermissionModeOptions() {
    return T3CODE_PERMISSION_MODE_OPTIONS;
  },
  getProviderIcon() {
    return T3CODE_PROVIDER_ICON;
  },
};
