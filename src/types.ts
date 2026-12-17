// The shared vocabulary. Every provider, plugin and the store speak these shapes.

export type TextBlock = { type: 'text'; text: string };
/** Added by the kernel or a plugin, not typed by the user. Sent to the model, folded away in the UI. */
export type ContextBlock = { type: 'context'; text: string; memoryIds?: number[] };
/** `error` is set when the model produced arguments that cannot be used; such a call is never run. */
export type ToolCall = { type: 'tool_call'; id: string; name: string; input: Record<string, unknown>; error?: string };
export type ToolResult = { type: 'tool_result'; callId: string; text: string; isError: boolean };

export type Protocol = 'anthropic' | 'responses' | 'chat';

/**
 * The provider's own content, kept byte-for-byte. Signed or encrypted reasoning is only valid when it is
 * replayed unchanged to the account that produced it, so it is used only for the same connection.
 */
export type Native = { connectionId: string; content: unknown[] };

export type UserMessage = { role: 'user'; content: (TextBlock | ContextBlock | ToolResult)[] };
export type AssistantMessage = { role: 'assistant'; content: (TextBlock | ToolCall)[]; native: Native };
/** Shown to the human, never sent to a model. */
export type Notice = { role: 'notice'; kind: 'error' | 'stopped' | 'refusal' | 'compacted' | 'limit'; text: string };

export type ModelMessage = UserMessage | AssistantMessage;
export type Message = ModelMessage | Notice;
export type StoredMessage = { id: number; at: number; message: Message };

export type Usage = { input: number; output: number; cached: number };

export type ToolSpec = { name: string; description: string; input: Record<string, unknown> };

export type Effort = 'low' | 'medium' | 'high' | 'xhigh';

export type ModelRequest = {
  model: string;
  system: string;
  tools: ToolSpec[];
  messages: ModelMessage[];
  effort: Effort;
  sessionId: string;
  signal: AbortSignal;
};

export type Delta = { type: 'text' | 'thinking'; text: string };

export type Reply = {
  message: AssistantMessage;
  stop: 'end' | 'tools' | 'length' | 'refusal';
  detail?: string;
  usage: Usage;
};

/** A connection with its secret already decrypted (and refreshed, for OAuth). */
export type Credentials = { id: string; protocol: Protocol; baseUrl: string; auth: 'key' | 'chatgpt'; token: string };

export interface Provider {
  complete(creds: Credentials, request: ModelRequest, onDelta: (delta: Delta) => void): Promise<Reply>;
  models(creds: Credentials): Promise<string[]>;
}

export type ToolContext = { sessionId: string; signal: AbortSignal };

export interface Tool extends ToolSpec {
  run(input: any, context: ToolContext): Promise<string>;
}

export type Session = {
  id: string;
  title: string;
  connectionId: string;
  model: string;
  running: boolean;
  updatedAt: number;
};

export type AgentEvent =
  | { type: 'message'; message: StoredMessage }
  | { type: 'delta'; delta: Delta }
  /** The in-flight reply was thrown away (a retry is starting), so clear its partial text. */
  | { type: 'reset' }
  | { type: 'running'; running: boolean };
