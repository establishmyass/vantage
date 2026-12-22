import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import type { Agent } from './agent.ts';
import { errorText, log } from './log.ts';
import type { Permissions } from './permissions.ts';
import { fitPictures } from './pictures.ts';
import type { Models } from './providers/index.ts';
import type { Secrets } from './secrets.ts';
import type { Store } from './store.ts';
import type { Tasks } from './tasks.ts';
import type { ContextBlock, Tool, ToolCall, ToolContext, ToolResult, ToolSpec } from './types.ts';

/** What every plugin gets. Built-in plugins use exactly this, so an installed one can do anything they can. */
export interface PluginContext {
  readonly dataDir: string;
  readonly store: Store;
  readonly models: Models;
  readonly agent: Agent;
  readonly permissions: Permissions;
  readonly tasks: Tasks;
  /** The user's passwords and keys. Fill {{secret:NAME}} in what a plugin hands on, such as a server's settings. */
  readonly secrets: Secrets;
  /** Declares all of this plugin's tools. Call again to replace them. New chats see the new set. */
  setTools(tools: Tool[]): void;
  /** Adds background to each user message before the model sees it. Runs inside a transaction, so keep it quick. */
  onUserMessage(contribute: (sessionId: string, text: string) => ContextBlock | undefined): void;
  /** Runs when a chat's model has ended its turn by itself and nothing waits for it. Put something in the chat's inbox to have it carry on. */
  onTurnEnd(look: (sessionId: string) => void): void;
  /** Runs `work` repeatedly. A slow run delays the next one, so runs never overlap. */
  every(ms: number, work: () => void | Promise<void>): void;
  onClose(cleanup: () => void | Promise<void>): void;
  /** Runs before every tool call. Return a reason to turn the call away, such as a resource the user holds. */
  guard(check: (call: ToolCall, context: ToolContext) => Promise<string | undefined>): void;
  /** A short line for the Settings page, such as "2 of 3 servers connected". */
  setNote(note: string): void;
}

export interface Plugin {
  name: string;
  setup(context: PluginContext): void | Promise<void>;
}

type Loaded = { name: string; builtIn: boolean; error?: string; note?: string; tools: Tool[] };
export type PluginInfo = Omit<Loaded, 'tools'> & { tools: string[] };

const MAX_OUTPUT = 30_000;

/** Keeps the start and end of long output, which is where the useful parts of logs and pages usually are. */
export function clip(text: string, max = MAX_OUTPUT): string {
  if (text.length <= max) return text;
  const head = Math.floor((max * 2) / 3);
  return `${text.slice(0, head)}\n\n[… ${text.length - max} characters left out …]\n\n${text.slice(head - max)}`;
}

export type Services = Pick<PluginContext, 'dataDir' | 'store' | 'models' | 'agent' | 'permissions' | 'tasks' | 'secrets'>;

/** What a person needs to see to judge a call: the tool's own words, the command itself if that is all there is, or every argument. */
function spellOut(tool: Tool, input: Record<string, unknown>): string {
  if (tool.describe) return tool.describe(input);
  const values = Object.values(input);
  return values.length === 1 && typeof values[0] === 'string' ? values[0] : JSON.stringify(input, null, 2);
}

export class PluginHost {
  #permissions: Permissions;
  #secrets: Secrets;
  #loaded = new Map<string, Loaded>();
  #validators = new WeakMap<Tool, ValidateFunction | undefined>();
  #contributors: ((sessionId: string, text: string) => ContextBlock | undefined)[] = [];
  #turnEnds: ((sessionId: string) => void)[] = [];
  #guards: ((call: ToolCall, context: ToolContext) => Promise<string | undefined>)[] = [];
  #timers = new Set<NodeJS.Timeout>();
  #cleanups: (() => void | Promise<void>)[] = [];
  #ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
  #closed = false;

  constructor(permissions: Permissions, secrets: Secrets) {
    this.#permissions = permissions;
    this.#secrets = secrets;
  }

  /** A plugin that fails to start is reported and skipped. The rest of the system keeps running. */
  async load(plugin: Plugin, services: Services, builtIn: boolean): Promise<void> {
    const entry: Loaded = { name: plugin.name, builtIn, tools: [] };
    if (this.#loaded.has(entry.name)) throw new Error(`Two plugins are named "${entry.name}"`);
    this.#loaded.set(entry.name, entry);
    try {
      await plugin.setup({
        ...services,
        setTools: (tools) => this.#setTools(entry, tools),
        onUserMessage: (contribute) => this.#contributors.push(contribute),
        onTurnEnd: (look) => this.#turnEnds.push(look),
        every: (ms, work) => this.#every(entry.name, ms, work),
        onClose: (cleanup) => this.#cleanups.push(cleanup),
        guard: (check) => this.#guards.push(check),
        setNote: (note) => { entry.note = note; },
      });
      log('info', 'plugin.ready', { plugin: entry.name, tools: entry.tools.length });
    } catch (error) {
      entry.error = errorText(error);
      entry.tools = [];
      log('error', 'plugin.failed', { plugin: entry.name, error: entry.error });
    }
  }

  /** Installed plugins are folders holding an index.ts or index.js that default-exports a Plugin. */
  async loadInstalled(dir: string, services: Services): Promise<void> {
    if (!existsSync(dir)) return;
    for (const folder of readdirSync(dir, { withFileTypes: true }).filter((item) => item.isDirectory())) {
      const file = ['index.ts', 'index.js'].map((name) => join(dir, folder.name, name)).find(existsSync);
      if (!file) continue;
      try {
        const module = (await import(pathToFileURL(file).href)) as { default?: Plugin };
        if (typeof module.default?.setup !== 'function') throw new Error('index file must default-export { name, setup }');
        await this.load(module.default, services, false);
      } catch (error) {
        this.#loaded.set(folder.name, { name: folder.name, builtIn: false, error: errorText(error), tools: [] });
        log('error', 'plugin.failed', { plugin: folder.name, error: errorText(error) });
      }
    }
  }

  #setTools(entry: Loaded, tools: Tool[]): void {
    const taken = new Set([...this.#loaded.values()].filter((other) => other !== entry).flatMap((other) => other.tools.map((tool) => tool.name)));
    for (const tool of tools) {
      if (!/^[\w-]{1,64}$/.test(tool.name)) throw new Error(`"${tool.name}" is not a valid tool name`);
      if (taken.has(tool.name)) throw new Error(`A tool named "${tool.name}" already exists`);
      taken.add(tool.name);
    }
    entry.tools = tools;
  }

  #every(plugin: string, ms: number, work: () => void | Promise<void>): void {
    const next = () => {
      if (this.#closed) return;
      const timer = setTimeout(async () => {
        this.#timers.delete(timer);
        try {
          await work();
        } catch (error) {
          log('error', 'plugin.job_failed', { plugin, error: errorText(error) });
        }
        next();
      }, ms);
      this.#timers.add(timer);
    };
    next();
  }

  info(): PluginInfo[] {
    return [...this.#loaded.values()].map((entry) => ({ ...entry, tools: entry.tools.map((tool) => tool.name) }));
  }

  /** Sorted, so the same tools always make the same prompt prefix and providers can cache it. */
  specs(only?: string[] | null): ToolSpec[] {
    return this.tools(only).map(({ name, description, input }) => ({ name, description, input }))
      .sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  /** `only` names plugins and add-ons, as a bot's list does. An add-on's tools are named `<add-on>__<tool>`. */
  tools(only?: string[] | null): Tool[] {
    return [...this.#loaded.values()].flatMap((entry) => (!only || only.includes(entry.name) ? entry.tools
      : entry.tools.filter((tool) => only.includes(tool.name.split('__')[0]!))));
  }

  contribute(sessionId: string, text: string): ContextBlock[] {
    return this.#contributors.flatMap((contribute) => {
      try {
        return contribute(sessionId, text) ?? [];
      } catch (error) {
        log('error', 'plugin.contribute_failed', { error: errorText(error) });
        return [];
      }
    });
  }

  turnEnded(sessionId: string): void {
    for (const look of this.#turnEnds) {
      try {
        look(sessionId);
      } catch (error) {
        log('error', 'plugin.turn_end_failed', { session: sessionId, error: errorText(error) });
      }
    }
  }

  /** Never throws: whatever goes wrong becomes a result the model can read and react to. */
  async run(call: ToolCall, context: ToolContext, tools = this.tools()): Promise<ToolResult> {
    const result = (text: string, isError: boolean): ToolResult => ({ type: 'tool_result', callId: call.id, text: this.#secrets.hide(clip(text)) || '(no output)', isError });
    if (call.error) return result(call.error, true);
    const tool = tools.find((candidate) => candidate.name === call.name);
    if (!tool) return result(`There is no tool named "${call.name}" any more.`, true);
    const problem = this.#problem(tool, call.input);
    if (problem) return result(`Invalid arguments: ${problem}`, true);
    let started = Date.now();
    try {
      for (const check of this.#guards) {
        const reason = await check(call, context);
        if (reason) return result(reason, true);
      }
      if (!tool.safe) {
        const { sessionId, signal, callId } = context;
        const verdict = await this.#permissions.allow({
          sessionId, signal, source: context.source ?? 'Vantage', title: tool.name, detail: spellOut(tool, call.input), scope: tool.name, id: callId,
        });
        if (!verdict.allowed) return result(verdict.reason, true);
      }
      started = Date.now();
      // Filled only now, so the person deciding above saw the names and not the values.
      const output = await tool.run(this.#secrets.fill(call.input), context);
      log('info', 'tool.done', { tool: call.name, session: context.sessionId, ms: Date.now() - started });
      if (typeof output === 'string') return result(output, false);
      return fitPictures([{ ...result(output.text || (output.images?.length ? '[picture]' : ''), output.isError ?? false), images: output.images }])[0]!;
    } catch (error) {
      log('warn', 'tool.failed', { tool: call.name, session: context.sessionId, ms: Date.now() - started });
      return result(errorText(error), true);
    }
  }

  #problem(tool: Tool, input: unknown): string | undefined {
    if (!this.#validators.has(tool)) {
      const { $schema: _, ...schema } = tool.input;
      try {
        this.#validators.set(tool, this.#ajv.compile(schema));
      } catch (error) {
        // Some MCP servers publish schemas this validator cannot read. They check their own input.
        log('warn', 'tool.schema_unreadable', { tool: tool.name, error: errorText(error) });
        this.#validators.set(tool, undefined);
      }
    }
    const validate = this.#validators.get(tool);
    return !validate || validate(input) ? undefined : this.#ajv.errorsText(validate.errors, { dataVar: 'input' });
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#timers.forEach(clearTimeout);
    await Promise.allSettled(this.#cleanups.map(async (cleanup) => cleanup()));
  }
}
