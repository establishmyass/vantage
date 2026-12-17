import type { Plugin } from '../plugins.ts';

/** How the bot keeps an eye on background work, and how it asks the user something. */
export const control: Plugin = {
  name: 'control',
  setup({ tasks, permissions, setTools }) {
    const find = (id: number) => {
      const task = tasks.get(id);
      if (!task) throw new Error(`There is no background task ${id}.`);
      return task;
    };
    setTools([
      {
        name: 'ask_user',
        safe: true,
        chatOnly: true,
        description: 'Ask the user to decide something, and wait for the answer. Use it when only they can decide: a choice that changes what you do next, or a step that cannot be undone and that they have not asked for. Do not use it for things you can find out or judge yourself.',
        input: {
          type: 'object',
          additionalProperties: false,
          required: ['question'],
          properties: {
            question: { type: 'string', minLength: 1 },
            details: { type: 'string', description: 'What they need to know to decide' },
            options: { type: 'array', items: { type: 'string', minLength: 1 }, maxItems: 5, description: 'Suggested answers. They can always type another one.' },
          },
        },
        run: async ({ question, details = '', options = [] }: { question: string; details?: string; options?: string[] }, { sessionId, signal, source = 'Vantage', callId }) =>
          `The user answered: ${await permissions.question({ sessionId, source, title: question, detail: details, options, signal, id: callId })}`,
      },
      {
        name: 'task_output',
        safe: true,
        chatOnly: true,
        description: 'See what a background task has printed so far, or its result once it has ended.',
        input: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'integer' } } },
        async run({ id }: { id: number }) {
          const { state, output, startedAt, endedAt } = find(id);
          return `Task ${id} is ${state}, after ${Math.round(((endedAt ?? Date.now()) - startedAt) / 1000)} seconds.\n\n${output || '(no output)'}`;
        },
      },
      {
        name: 'task_stop',
        safe: true,
        chatOnly: true,
        description: 'Stop a background task.',
        input: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'integer' } } },
        async run({ id }: { id: number }) {
          tasks.stop(find(id).id);
          return `Stopped task ${id}.`;
        },
      },
    ]);
  },
};
