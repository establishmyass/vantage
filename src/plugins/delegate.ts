import type { Plugin } from '../plugins.ts';
import { launch, run } from '../sandbox.ts';

/**
 * Other vendors' agents, run through their own unmodified command-line tools with your own subscription.
 * Anthropic and Google do not allow their subscription logins to be used any other way: see ARCHITECTURE.md.
 * The container is the sandbox, so each tool's own approval prompts are turned off.
 */
const AGENTS: Record<string, { label: string; command: (task: string) => string[] }> = {
  claude: { label: 'Claude Code', command: (task) => ['claude', '-p', task, '--dangerously-skip-permissions'] },
  codex: { label: 'Codex', command: (task) => ['codex', 'exec', '--skip-git-repo-check', '--sandbox', 'danger-full-access', task] },
  grok: { label: 'Grok Build', command: (task) => ['grok', '-p', task, '--always-approve'] },
  agy: { label: 'Antigravity', command: (task) => ['agy', '-p', task, '--dangerously-skip-permissions'] },
};

const TIMEOUT_MS = 30 * 60_000;

/** Asked as the user that runs them, because that user's folders are closed to everyone else. */
async function installed(dataDir: string): Promise<string[]> {
  const script = 'for name in "$@"; do command -v "$name" >/dev/null && echo "$name"; done; true';
  const { output } = await run(launch(dataDir, 'delegate', ['sh', '-c', script, 'sh', ...Object.keys(AGENTS)]), {
    signal: new AbortController().signal, timeoutMs: 10_000,
  });
  return output.split('\n').filter((name) => name in AGENTS);
}

export const delegate: Plugin = {
  name: 'delegate',
  async setup({ dataDir, setTools, setNote, every }) {
    const refresh = async () => {
      const names = await installed(dataDir);
      setNote(names.length ? `Found ${names.map((name) => AGENTS[name]!.label).join(', ')}` : 'No agent command-line tools installed yet');
      setTools(names.length ? [{
        name: 'delegate',
        description: 'Hand a self-contained task to another AI agent and get its answer. It shares your workspace folder but sees nothing of this conversation, so include everything it needs. Good for a second opinion, or for coding work you want done in parallel.',
        input: {
          type: 'object',
          additionalProperties: false,
          required: ['agent', 'task'],
          properties: {
            agent: { type: 'string', enum: names },
            task: { type: 'string', minLength: 1 },
          },
        },
        async run({ agent, task }: { agent: string; task: string }, { signal }) {
          // The prefix also stops a task that begins with "-" from being read as an option.
          const command = AGENTS[agent]!.command(`Task: ${task}`);
          const { output, code, timedOut } = await run(launch(dataDir, 'delegate', command), { signal, timeoutMs: TIMEOUT_MS });
          if (timedOut) throw new Error(`${agent} did not finish within 30 minutes.\n${output}`);
          if (code !== 0) throw new Error(`${agent} failed (exit code ${code}).\n${output}`);
          return output;
        },
      }] : []);
    };
    await refresh();
    every(60_000, refresh);
  },
};
