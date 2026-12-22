// The shared vocabulary. Every provider, plugin and the store speak these shapes.

export type TextBlock = { type: 'text'; text: string };
/** Added by the kernel or a plugin, not typed by the user. Sent to the model, folded away in the UI under `label`. */
export type ContextBlock = { type: 'context'; text: string; label?: string; memoryIds?: number[] };
/** A picture in base64. The store keeps the bytes of a tool's pictures apart, and `data` is empty until a model needs them. */
export type Picture = { mediaType: string; data: string };
/** A picture the user attached. `path` is where it lies in the workspace, for agents that read files instead, and empty for one that is not a file. */
export type ImageBlock = { type: 'image'; path: string } & Picture;
/** `error` is set when the model produced arguments that cannot be used; such a call is never run. */
export type ToolCall = { type: 'tool_call'; id: string; name: string; input: Record<string, unknown>; error?: string };
export type ToolResult = { type: 'tool_result'; callId: string; text: string; isError: boolean; images?: Picture[] };
/** What a tool hands back: words, or words with pictures. */
export type ToolOutput = string | { text: string; images?: Picture[]; isError?: boolean };

export type Protocol = 'anthropic' | 'responses' | 'chat';

/**
 * The provider's own content, kept byte-for-byte. Signed or encrypted reasoning is only valid when it is
 * replayed unchanged to the account that produced it, so it is used only for the same connection.
 */
export type Native = { connectionId: string; content: unknown[] };

export type UserMessage = { role: 'user'; content: (TextBlock | ContextBlock | ImageBlock | ToolResult)[] };
export type AssistantMessage = { role: 'assistant'; content: (TextBlock | ToolCall)[]; native: Native };
/** Shown to the human, never sent to a model. */
export type Notice = { role: 'notice'; kind: 'error' | 'stopped' | 'refusal' | 'compacted' | 'limit' | 'model'; text: string };

export type ModelMessage = UserMessage | AssistantMessage;
export type Message = ModelMessage | Notice;
export type StoredMessage = { id: number; at: number; message: Message };

export type Usage = { input: number; output: number; cached: number };

export type ToolSpec = { name: string; description: string; input: Record<string, unknown> };

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

/** A model as its provider lists it. `efforts` are the levels it can be told to think at, and empty when there is no choice. */
export type ModelInfo = { id: string; efforts: Effort[] };

export type ModelRequest = {
  model: string;
  system: string;
  tools: ToolSpec[];
  messages: ModelMessage[];
  /** One of the model's own levels, or undefined to leave it to the provider. */
  effort?: Effort;
  sessionId: string;
  signal: AbortSignal;
  /** Called for everything that arrives, so a connection that has gone silent can be told from a slow thinker. */
  alive: () => void;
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
  models(creds: Credentials): Promise<ModelInfo[]>;
}

/**
 * `source` is who is calling, if not Vantage. `callId` is set when a restart will run the same call again if it was
 * still waiting for the user. `waitMs` is how long the caller can hold on before work has to go to the background.
 */
export type ToolContext = { sessionId: string; signal: AbortSignal; source?: string; callId?: string; waitMs?: number };

export interface Tool extends ToolSpec {
  /** True when it changes nothing outside Vantage itself, so it never needs permission. */
  safe?: boolean;
  /** True when agents bring their own version of it, so only models used over an API are offered it. */
  kernelOnly?: boolean;
  /** True when it keeps to `waitMs` by itself. */
  paced?: boolean;
  /** True when it only makes sense with the user present, so sub-agents are not offered it. */
  chatOnly?: boolean;
  /** The call in words, for the person who has to allow it. Without it they see its arguments. Leave nothing out. */
  describe?(input: any): string;
  run(input: any, context: ToolContext): Promise<ToolOutput>;
}

export type Session = {
  id: string;
  title: string;
  connectionId: string;
  model: string;
  /** True when Vantage picks the model. Both fields above are empty until it has. */
  auto: boolean;
  /** This chat's own permission mode, if it differs from its bot's. */
  mode: string | null;
  /** How hard its model thinks, if the user chose it for this chat. */
  effort: Effort | null;
  botId: string;
  running: boolean;
  updatedAt: number;
};

/** One thing that has to be true before a job counts as done. `calls` are the ids of the tool calls that proved it. */
export type Requirement = { number: number; text: string; state: 'open' | 'met' | 'unmet'; reason: string; calls: string[] };
/** A job the bot took on. `note` is the outcome once it is done, or why it was dropped. */
export type Goal = { id: number; text: string; state: 'open' | 'done' | 'dropped'; note: string; requirements: Requirement[] };

export type AgentEvent =
  | { type: 'message'; message: StoredMessage }
  | { type: 'delta'; delta: Delta }
  /** The in-flight reply was thrown away (a retry is starting), so clear its partial text. */
  | { type: 'reset' }
  | { type: 'running'; running: boolean; since?: number }
  /** Why a running chat is not moving, such as a busy provider. Empty once it moves again. */
  | { type: 'status'; text: string; until?: number }
  | { type: 'goal'; goal: Goal };
