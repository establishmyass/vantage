import type { Plugin } from '../plugins.ts';
import { launch, run } from '../sandbox.ts';

const DEFAULT_SECONDS = 120;

export const shell: Plugin = {
  name: 'shell',
  setup({ dataDir, setTools }) {
    setTools([{
      name: 'shell',
      description: 'Run a bash command on your own Linux server (Debian) and get its output. Starts in your workspace folder, which persists. Use it for files, code, git, python3, node, curl, jq and rg. Each call is a fresh shell. To leave something running, start it with nohup and &, with output sent to a file.',
      input: {
        type: 'object',
        additionalProperties: false,
        required: ['command'],
        properties: {
          command: { type: 'string', minLength: 1 },
          timeout_seconds: { type: 'integer', minimum: 1, maximum: 1800, description: `Default ${DEFAULT_SECONDS}` },
        },
      },
      async run({ command, timeout_seconds = DEFAULT_SECONDS }: { command: string; timeout_seconds?: number }, { signal }) {
        const { output, code, timedOut } = await run(launch(dataDir, 'agent', ['bash', '-c', command]), { signal, timeoutMs: timeout_seconds * 1000 });
        if (timedOut) throw new Error(`Timed out after ${timeout_seconds}s and was killed.\n${output}`);
        return code === 0 ? output : `${output}\n[exit code ${code ?? 'killed'}]`;
      },
    }]);
  },
};
