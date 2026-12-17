import type { Plugin } from '../plugins.ts';
import { launch, run } from '../sandbox.ts';

const DEFAULT_WAIT_S = 120;

export const shell: Plugin = {
  name: 'shell',
  setup({ dataDir, tasks, setTools }) {
    setTools([{
      name: 'shell',
      kernelOnly: true,
      paced: true,
      description: 'Run a bash command on your own Linux server (Debian) and get its output. Starts in your workspace folder, which persists. Use it for files, code, git, python3, node, curl, jq and rg. Each call is a fresh shell. There is no time limit: a command that takes longer than `wait_seconds` goes on in the background and you get a message when it ends. To leave a server running for good, start it with nohup and &, with output sent to a file.',
      input: {
        type: 'object',
        additionalProperties: false,
        required: ['command'],
        properties: {
          command: { type: 'string', minLength: 1 },
          wait_seconds: { type: 'integer', minimum: 1, maximum: 1800, description: `How long to wait for it before it goes to the background. Default ${DEFAULT_WAIT_S}` },
        },
      },
      async run({ command, wait_seconds = DEFAULT_WAIT_S }: { command: string; wait_seconds?: number }, { sessionId, signal, waitMs }) {
        return tasks.run({ sessionId, title: command, waitMs: waitMs ?? wait_seconds * 1000, signal }, async (signal, report) => {
          const { output, code } = await run(launch(dataDir, 'agent', ['bash', '-c', command]), { signal, onOutput: report });
          return code === 0 ? output : `${output}\n[exit code ${code ?? 'killed'}]`;
        });
      },
    }]);
  },
};
