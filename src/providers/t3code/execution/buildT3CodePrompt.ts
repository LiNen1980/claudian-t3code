import { createHash } from 'node:crypto';

import { buildContextFromHistory } from '@/core/prompt/historyContext';
import { appendExecutionContext } from '@/core/prompt/promptContext';
import { buildRecoveryPrompt } from '@/core/prompt/recoveryPrompt';

import type {
  ProviderExecutionContext,
  ProviderExecutionInputBlock,
  ProviderSystemInstructions,
} from '../../../core/execution';
import type { ChatMessage, ImageAttachment } from '../../../core/types';
import type { T3OutgoingAttachment } from '../types';

export interface T3CodePromptResult {
  readonly text: string;
  readonly attachments: T3OutgoingAttachment[];
  readonly systemInstructionsHash: string;
}

const SYSTEM_INSTRUCTIONS_OPEN = '<claudian_system_instructions>';
const SYSTEM_INSTRUCTIONS_CLOSE = '</claudian_system_instructions>';

export function hashT3SystemInstructions(instructions: ProviderSystemInstructions): string {
  return createHash('sha256')
    .update(`${instructions.kind}:${instructions.kind === 'explicit' ? instructions.purpose : ''}:${instructions.instructions}`)
    .digest('hex')
    .slice(0, 16);
}

export function stripT3SystemInstructionsPrefix(text: string): string {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith(SYSTEM_INSTRUCTIONS_OPEN)) {
    return text;
  }
  const closeIdx = trimmed.indexOf(SYSTEM_INSTRUCTIONS_CLOSE);
  if (closeIdx === -1) {
    return text;
  }
  return trimmed.slice(closeIdx + SYSTEM_INSTRUCTIONS_CLOSE.length).trimStart();
}

export function extractInputTextAndImages(
  blocks: readonly ProviderExecutionInputBlock[],
): { text: string; images: ImageAttachment[] } {
  const textParts: string[] = [];
  const images: ImageAttachment[] = [];

  for (const block of blocks) {
    if (block.type === 'text') {
      textParts.push(block.text);
    } else if (block.type === 'image') {
      images.push(block.image);
    }
  }

  return {
    text: textParts.join('\n').trim(),
    images,
  };
}

export function buildT3CodePrompt(params: {
  input: readonly ProviderExecutionInputBlock[];
  context?: ProviderExecutionContext;
  conversationHistory?: readonly ChatMessage[];
  systemInstructions: ProviderSystemInstructions;
  deliveredSystemInstructionsHash?: string;
  nativeConversationContextEstablished: boolean;
}): T3CodePromptResult {
  const { text: rawUserText, images } = extractInputTextAndImages(params.input);
  const promptWithContext = appendExecutionContext(rawUserText, params.context);

  let body = promptWithContext;
  if (!params.nativeConversationContextEstablished && params.conversationHistory && params.conversationHistory.length > 0) {
    const historyContext = buildContextFromHistory(params.conversationHistory as ChatMessage[]);
    if (historyContext) {
      body = buildRecoveryPrompt(historyContext, promptWithContext, params.conversationHistory as ChatMessage[]);
    }
  }

  const instructionsText = params.systemInstructions.instructions.trim();
  const systemInstructionsHash = hashT3SystemInstructions(params.systemInstructions);
  const shouldInjectSystemInstructions = Boolean(instructionsText)
    && params.deliveredSystemInstructionsHash !== systemInstructionsHash;

  const finalText = shouldInjectSystemInstructions
    ? `${SYSTEM_INSTRUCTIONS_OPEN}\n${instructionsText}\n${SYSTEM_INSTRUCTIONS_CLOSE}\n\n${body}`
    : body;

  const attachments: T3OutgoingAttachment[] = images
    .filter(image => Boolean(image.data))
    .map(image => ({
      id: image.id || crypto.randomUUID(),
      type: 'image',
      name: image.name || 'image',
      mimeType: image.mediaType,
      sizeBytes: image.size,
      dataUrl: `data:${image.mediaType};base64,${image.data}`,
    }));

  return {
    text: finalText,
    attachments,
    systemInstructionsHash,
  };
}
