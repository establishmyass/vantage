import Anthropic from '@anthropic-ai/sdk';
import { EFFORTS, type AssistantMessage, type Credentials, type ModelInfo, type ModelMessage, type Picture, type Provider, type Reply, type ToolResult } from '../types.ts';
import { ProviderError, toProviderError } from './errors.ts';

type Beta = Anthropic.Beta.Messages.BetaContentBlock;
type BetaParam = Anthropic.Beta.Messages.BetaContentBlockParam;

const isOfficial = (creds: Credentials) => new URL(creds.baseUrl).hostname === 'api.anthropic.com';

const connect = (creds: Credentials) =>
  new Anthropic({ apiKey: creds.token, authToken: null, baseURL: creds.baseUrl, maxRetries: 0 });

/** Ids from other providers may hold characters this API rejects. Its own ids pass through unchanged. */
const safeId = (id: string) => id.replace(/[^\w-]/g, '_');

const toImage = ({ mediaType, data }: Picture) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: mediaType as 'image/png', data } });

function toResult({ callId, text, images = [], isError }: ToolResult): BetaParam {
  return {
    type: 'tool_result', tool_use_id: safeId(callId),
    content: images.length ? [{ type: 'text', text }, ...images.map(toImage)] : text,
    // The API takes only text in a result marked as an error, so with a picture the words have to say it.
    is_error: isError && !images.length,
  };
}

function toParam(message: ModelMessage, connectionId: string): Anthropic.Beta.Messages.BetaMessageParam | undefined {
  if (message.role === 'user') {
    return {
      role: 'user',
      content: message.content.map((block): BetaParam =>
        block.type === 'tool_result' ? toResult(block)
        : block.type === 'image' ? toImage(block)
        : { type: 'text', text: block.text }),
    };
  }
  const content = message.native.connectionId === connectionId
    ? (message.native.content as BetaParam[])
    : message.content.map((block): BetaParam =>
        block.type === 'text' ? block : { type: 'tool_use', id: safeId(block.id), name: block.name, input: block.input });
  return content.length ? { role: 'assistant', content } : undefined;
}

/** After a mid-reply model fallback, the API wants the first model's thinking and tool calls dropped on replay. */
function replayable(content: Beta[]): Beta[] {
  const handoff = content.findLastIndex((block) => block.type === 'fallback');
  const dropped = new Set(['thinking', 'redacted_thinking', 'connector_text', 'tool_use']);
  return content.filter((block, index) => index >= handoff || !dropped.has(block.type));
}

export const anthropic: Provider = {
  async complete(creds, request, onDelta) {
    const official = isOfficial(creds);
    // The 4.5 generation predates adaptive thinking and rejects it.
    const adaptive = official && !/-4-5\b/.test(request.model);
    try {
      const stream = connect(creds).beta.messages.stream(
        {
          model: request.model,
          max_tokens: official ? 64_000 : 8192,
          system: [{ type: 'text', text: request.system, cache_control: { type: 'ephemeral' } }],
          tools: request.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            input_schema: tool.input as Anthropic.Beta.Messages.BetaTool.InputSchema,
          })),
          messages: request.messages.flatMap((message) => toParam(message, creds.id) ?? []),
          ...(official && {
            cache_control: { type: 'ephemeral' as const },
            fallbacks: 'default' as const,
            betas: ['server-side-fallback-2026-07-01'],
          }),
          ...(adaptive && {
            thinking: { type: 'adaptive' as const, display: 'summarized' as const },
            ...(request.effort && { output_config: { effort: request.effort } }),
          }),
        },
        { signal: request.signal },
      );
      stream.on('streamEvent', request.alive);
      stream.on('text', (text) => onDelta({ type: 'text', text }));
      stream.on('thinking', (text) => onDelta({ type: 'thinking', text }));
      return toReply(await stream.finalMessage(), creds.id);
    } catch (error) {
      throw toProviderError(error);
    }
  },

  async models(creds) {
    const list: ModelInfo[] = [];
    try {
      for await (const model of connect(creds).models.list({ limit: 100 })) {
        const effort = isOfficial(creds) ? model.capabilities?.effort : undefined;
        list.push({ id: model.id, efforts: effort?.supported ? EFFORTS.filter((level) => effort[level]?.supported) : [] });
      }
    } catch (error) {
      throw toProviderError(error);
    }
    return list;
  },
};

function toReply(message: Anthropic.Beta.Messages.BetaMessage, connectionId: string): Reply {
  if (!message.stop_reason) throw new ProviderError('The model stream ended before the reply was complete.', true);
  const native = replayable(message.content);
  const content: AssistantMessage['content'] = native.flatMap((block): AssistantMessage['content'] => {
    if (block.type === 'text') return [{ type: 'text', text: block.text }];
    if (block.type === 'tool_use') return [{ type: 'tool_call', id: block.id, name: block.name, input: block.input as Record<string, unknown> }];
    return [];
  });
  const { usage } = message;
  const cached = usage.cache_read_input_tokens ?? 0;
  const stop: Reply['stop'] =
    message.stop_reason === 'tool_use' ? 'tools'
    : message.stop_reason === 'refusal' ? 'refusal'
    : message.stop_reason === 'max_tokens' || message.stop_reason === 'model_context_window_exceeded' ? 'length'
    : 'end';
  return {
    message: { role: 'assistant', content, native: { connectionId, content: native } },
    stop,
    detail: message.stop_details?.explanation ?? undefined,
    usage: { input: usage.input_tokens + cached + (usage.cache_creation_input_tokens ?? 0), output: usage.output_tokens, cached },
  };
}
