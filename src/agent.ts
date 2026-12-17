import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { errorText, log } from './log.ts';
import { systemPrompt } from './persona.ts';
import type { PluginHost } from './plugins.ts';
import { ProviderError } from './providers/errors.ts';
import type { Models } from './providers/index.ts';
import type { Store } from './store.ts';
import type {
  AgentEvent, Delta, Effort, Message, ModelMessage, Notice, Reply, Session, StoredMessage, Tool, ToolCall, ToolResult,
} from './types.ts';

/** Stops a run that keeps calling tools without getting anywhere, before it costs real money. */
const MAX_STEPS = 150;
const MAX_RESUMES = 3;
const MAX_WAIT_MS = 5 * 60_000;

const SUMMARISE = `This conversation is about to be replaced by your summary, so you can continue with more room. Reply with text only and call no tools. Cover: what the user wants and any limits they set, in their own words where it matters; what has been done and found, with exact names, paths, numbers and links; decisions and the reasons for them; and what remains, starting with the very next step.`;

type Run = { controller: AbortController; partial: { text: string; thinking: string }; done: Promise<void> };

export type ThinkRequest = {
  sessionId: string; connectionId: string; model: string; system: string; prompt: string; tools: Tool[]; maxSteps: number;
};

export function localTime(store: Store, date = new Date()): string {
  const timeZone = store.setting('timezone') ?? 'UTC';
  return `${date.toLocaleString('sv-SE', { timeZone, timeZoneName: 'longOffset' })} (${timeZone})`;
}

/**
 * Runs conversations. Each session has at most one run. All state that matters is in the store, so a run can be
 * killed at any point and picked up again by `resume`.
 */
export class Agent {
  readonly events = new EventEmitter<{ session: [string, AgentEvent]; sessions: [] }>().setMaxListeners(0);
  #store: Store;
  #models: Models;
  #plugins: PluginHost;
  #retryDelays: number[];
  #runs = new Map<string, Run>();
  #closing = new AbortController();

  constructor(store: Store, models: Models, plugins: PluginHost, retryDelays = [1000, 5000, 20_000, 60_000]) {
    this.#store = store;
    this.#models = models;
    this.#plugins = plugins;
    this.#retryDelays = retryDelays;
  }

  /** Accepts a message at any time. During a run it joins the conversation at the next step. */
  send(sessionId: string, text: string): void {
    const session = this.#store.session(sessionId);
    if (!session) throw new Error('This chat no longer exists.');
    if (session.title === 'New chat') {
      const line = text.trim().split('\n')[0]!;
      this.#store.updateSession(sessionId, { title: line.length > 60 ? `${line.slice(0, 59)}…` : line });
    }
    this.#store.enqueue(sessionId, text);
    this.wake(sessionId);
  }

  /** Starts a run if there is anything to answer. Also how a failed request is tried again. */
  wake(sessionId: string): void {
    if (this.#runs.has(sessionId) || this.#closing.signal.aborted) return;
    const run: Run = { controller: new AbortController(), partial: { text: '', thinking: '' }, done: Promise.resolve() };
    this.#runs.set(sessionId, run);
    run.done = this.#run(sessionId, run);
  }

  stop(sessionId: string): void {
    this.#runs.get(sessionId)?.controller.abort();
  }

  isRunning(sessionId: string): boolean {
    return this.#runs.has(sessionId);
  }

  /** The reply being streamed right now, for a browser that connects halfway through. */
  partial(sessionId: string): Run['partial'] | undefined {
    return this.#runs.get(sessionId)?.partial;
  }

  /** Resolves when the session has nothing left to do. */
  async idle(sessionId: string): Promise<void> {
    while (this.#runs.has(sessionId)) await this.#runs.get(sessionId)!.done;
  }

  /** Called once at boot: picks up runs that the last shutdown or crash cut short. */
  resume(): void {
    for (const id of this.#store.sessionsWithWork()) {
      if (this.#store.countResume(id) > MAX_RESUMES) {
        this.#store.setRunning(id, false);
        this.#notice(id, 'error', `This task was interrupted ${MAX_RESUMES} times in a row, so it was not restarted. Send a message to continue.`);
      } else {
        log('info', 'run.resumed', { session: id });
        this.wake(id);
      }
    }
  }

  async close(): Promise<void> {
    this.#closing.abort();
    for (const run of this.#runs.values()) run.controller.abort();
    await Promise.allSettled([...this.#runs.values()].map((run) => run.done));
  }

  async #run(sessionId: string, run: Run): Promise<void> {
    const { signal } = run.controller;
    this.#store.setRunning(sessionId, true);
    this.#emit(sessionId, { type: 'running', running: true });
    this.events.emit('sessions');
    let interrupted = false;
    try {
      this.#answerDanglingCalls(sessionId);
      for (let step = 0; ; step++) {
        signal.throwIfAborted();
        const session = this.#store.session(sessionId);
        if (!session) return;
        const waiting = this.#store.inbox(sessionId).length > 0;
        if (!waiting && this.#history(sessionId).at(-1)?.role !== 'user') break;
        if (step === MAX_STEPS) {
          this.#notice(sessionId, 'limit', `Paused after ${MAX_STEPS} steps in one go. Send a message to continue.`);
          break;
        }
        await this.#compactIfFull(session, signal);
        this.#takeInbox(sessionId);
        const reply = await this.#reply(session, run);
        if (!this.#store.session(sessionId)) return;
        if (reply.stop === 'refusal') {
          this.#notice(sessionId, 'refusal', reply.detail ?? 'The model declined to answer this.');
          break;
        }
        this.#append(sessionId, reply.message);
        const calls = reply.message.content.filter((block) => block.type === 'tool_call');
        if (calls.length) await this.#runTools(sessionId, calls, reply.stop, signal);
        else if (reply.stop === 'length') this.#notice(sessionId, 'limit', 'The reply hit the model’s length limit and was cut off.');
      }
    } catch (error) {
      if (this.#closing.signal.aborted) interrupted = true;
      else if (!this.#store.session(sessionId)) return;
      else if (signal.aborted) this.#recordStop(sessionId, run);
      else {
        log('error', 'run.failed', { session: sessionId, error: errorText(error) });
        this.#notice(sessionId, 'error', errorText(error));
      }
    } finally {
      // Synchronous from the last inbox check to here, so a message cannot slip in unseen.
      this.#runs.delete(sessionId);
      if (!interrupted) {
        this.#store.setRunning(sessionId, false);
        this.#emit(sessionId, { type: 'running', running: false });
        this.events.emit('sessions');
        if (this.#store.inbox(sessionId).length) this.wake(sessionId);
      }
    }
  }

  #history(sessionId: string): ModelMessage[] {
    return this.#store.contextMessages(sessionId).flatMap(({ message }) => (message.role === 'notice' ? [] : [message]));
  }

  /** Every tool call must have a result before the conversation can go on, including calls a crash interrupted. */
  #answerDanglingCalls(sessionId: string): void {
    const last = this.#history(sessionId).at(-1);
    if (last?.role !== 'assistant') return;
    const results = last.content.flatMap((block): ToolResult[] =>
      block.type === 'tool_call'
        ? [{ type: 'tool_result', callId: block.id, isError: true, text: 'Interrupted by a restart. It may or may not have taken effect, so check before repeating it.' }]
        : []);
    if (results.length) this.#append(sessionId, { role: 'user', content: results });
  }

  /** Message and inbox change together, so each input joins the history exactly once even across a crash. */
  #takeInbox(sessionId: string): void {
    for (const item of this.#store.inbox(sessionId)) {
      const stored = this.#store.transaction(() => {
        this.#store.dequeue(item.id);
        return this.#store.append(sessionId, {
          role: 'user',
          content: [
            { type: 'context', text: `Sent at ${localTime(this.#store)}` },
            ...this.#plugins.contribute(sessionId, item.text),
            { type: 'text', text: item.text },
          ],
        });
      });
      this.#emit(sessionId, { type: 'message', message: stored });
    }
  }

  async #reply(session: Session, run: Run): Promise<Reply> {
    run.partial = { text: '', thinking: '' };
    const onDelta = (delta: Delta) => {
      run.partial[delta.type] += delta.text;
      this.#emit(session.id, { type: 'delta', delta });
    };
    const reply = await this.#request(session, this.#history(session.id), run.controller.signal, onDelta, () => {
      run.partial = { text: '', thinking: '' };
      this.#emit(session.id, { type: 'reset' });
    });
    this.#store.setContextTokens(session.id, reply.usage);
    run.partial = { text: '', thinking: '' };
    return reply;
  }

  /** The system prompt and tools are fixed when a context window starts, so its history stays valid and cached. */
  async #request(session: Session, messages: ModelMessage[], signal: AbortSignal, onDelta: (delta: Delta) => void, onRetry: () => void): Promise<Reply> {
    let prefix = this.#store.prefix(session.id);
    if (!prefix) {
      prefix = { system: systemPrompt(this.#store), tools: this.#plugins.specs() };
      this.#store.setPrefix(session.id, prefix);
    }
    const { connectionId, model, id: sessionId } = session;
    return this.#complete({ connectionId, model, sessionId, ...prefix, messages, signal }, onDelta, onRetry);
  }

  async #complete(
    request: { connectionId: string; model: string; sessionId: string; system: string; tools: Pick<Tool, 'name' | 'description' | 'input'>[]; messages: ModelMessage[]; signal: AbortSignal },
    onDelta: (delta: Delta) => void = () => {},
    onRetry: () => void = () => {},
  ): Promise<Reply> {
    const effort = (this.#store.setting('effort') ?? 'high') as Effort;
    for (let attempt = 0; ; attempt++) {
      try {
        const { provider, creds } = await this.#models.open(request.connectionId);
        const reply = await provider.complete(creds, { ...request, effort }, onDelta);
        this.#store.recordUsage(request.sessionId, request.model, reply.usage);
        return reply;
      } catch (error) {
        const delay = this.#retryDelays[attempt];
        if (request.signal.aborted || !(error instanceof ProviderError) || !error.retryable || delay === undefined) throw error;
        log('warn', 'model.retry', { session: request.sessionId, attempt: attempt + 1, error: error.message });
        onRetry();
        await sleep(Math.min(Math.max(delay, error.retryAfterMs ?? 0), MAX_WAIT_MS), undefined, { signal: request.signal });
      }
    }
  }

  async #runTools(sessionId: string, calls: ToolCall[], stop: Reply['stop'], signal: AbortSignal): Promise<void> {
    const content = stop === 'tools'
      ? await Promise.all(calls.map((call) => this.#plugins.run(call, { sessionId, signal })))
      : calls.map((call): ToolResult => ({
          type: 'tool_result', callId: call.id, isError: true, text: 'Not run: your reply was cut off at the length limit. Use smaller steps.',
        }));
    // On shutdown, leave the calls unanswered: the next boot reports them as interrupted.
    this.#closing.signal.throwIfAborted();
    if (this.#store.session(sessionId)) this.#append(sessionId, { role: 'user', content });
  }

  async #compactIfFull(session: Session, signal: AbortSignal): Promise<void> {
    const limit = this.#store.connection(session.connectionId)?.contextLimit ?? Infinity;
    if (this.#store.contextTokens(session.id) < limit) return;
    const messages: ModelMessage[] = [...this.#history(session.id), { role: 'user', content: [{ type: 'text', text: SUMMARISE }] }];
    const reply = await this.#request(session, messages, signal, () => {}, () => {});
    const summary = reply.message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n').trim();
    if (!summary) throw new Error('This chat is full and the model could not summarise it. Try again, or start a new chat.');
    this.#notice(session.id, 'compacted', 'Earlier messages were summarised to make room. You can still read them here.');
    const stored = this.#store.restartContext(session.id, {
      role: 'user',
      content: [{ type: 'context', text: `Summary of this conversation so far, written by you:\n\n${summary}` }],
    });
    this.#emit(session.id, { type: 'message', message: stored });
    log('info', 'run.compacted', { session: session.id });
  }

  /** A private side conversation: nothing is added to the session. Returns the model's final text. */
  async think({ maxSteps, prompt, tools, ...request }: ThinkRequest): Promise<string> {
    const { signal } = this.#closing;
    const messages: ModelMessage[] = [{ role: 'user', content: [{ type: 'text', text: prompt }] }];
    for (let step = 0; ; step++) {
      const reply = await this.#complete({ ...request, tools, messages, signal });
      messages.push(reply.message);
      const calls = reply.message.content.filter((block) => block.type === 'tool_call');
      if (reply.stop !== 'tools' || step === maxSteps) {
        return reply.message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
      }
      const context = { sessionId: request.sessionId, signal };
      messages.push({ role: 'user', content: await Promise.all(calls.map((call) => this.#plugins.run(call, context, tools))) });
    }
  }

  #recordStop(sessionId: string, run: Run): void {
    if (run.partial.text) {
      this.#append(sessionId, {
        role: 'assistant', content: [{ type: 'text', text: run.partial.text }], native: { connectionId: '', content: [] },
      });
    }
    this.#notice(sessionId, 'stopped', 'Stopped.');
  }

  #append(sessionId: string, message: Message): StoredMessage {
    const stored = this.#store.append(sessionId, message);
    this.#emit(sessionId, { type: 'message', message: stored });
    return stored;
  }

  #notice(sessionId: string, kind: Notice['kind'], text: string): void {
    this.#append(sessionId, { role: 'notice', kind, text });
  }

  #emit(sessionId: string, event: AgentEvent): void {
    this.events.emit('session', sessionId, event);
  }
}
