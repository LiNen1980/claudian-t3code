import type {
  ProviderPermissionModeOption,
  ProviderPermissionModePolicy,
} from '../../core/providers/types';
import type { T3InteractionMode, T3RuntimeMode } from './types';

export type T3CodePermissionMode = 'normal' | 'auto-edits' | 'yolo';

export const T3CODE_PERMISSION_MODE_POLICY: ProviderPermissionModePolicy = Object.freeze({
  values: Object.freeze(['normal', 'auto-edits', 'yolo']),
  fallbackValue: 'normal',
  defaultValue: 'normal',
});

export const T3CODE_PERMISSION_MODE_OPTIONS: readonly ProviderPermissionModeOption[] = Object.freeze([
  {
    value: 'normal',
    label: 'Ask',
    description: 'Require approval before T3 Code runs commands or edits files',
  },
  {
    value: 'auto-edits',
    label: 'Auto Edits',
    description: 'Auto-accept file edits while asking for other risky actions',
  },
  {
    value: 'yolo',
    label: 'Full Access',
    description: 'Allow T3 Code to run with full access without approval prompts',
    bypassesApprovals: true,
  },
]);

export function resolveT3CodePermissionMode(value: unknown): T3CodePermissionMode {
  if (value === 'normal' || value === 'auto-edits' || value === 'yolo') {
    return value;
  }
  return 'normal';
}

export function toT3RuntimeMode(permissionMode: unknown): T3RuntimeMode {
  switch (resolveT3CodePermissionMode(permissionMode)) {
    case 'yolo':
      return 'full-access';
    case 'auto-edits':
      return 'auto-accept-edits';
    case 'normal':
    default:
      return 'approval-required';
  }
}

export function toT3InteractionMode(permissionMode: unknown): T3InteractionMode {
  return permissionMode === 'plan' ? 'plan' : 'default';
}
