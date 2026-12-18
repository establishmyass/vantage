import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Plugin } from '../plugins.ts';
import type { Tool } from '../types.ts';

// Skills in the Agent Skills format (agentskills.io): a folder with a SKILL.md, whose front matter names and describes it.
// The ones shipped with Vantage sit in the image. The bot's own, and the user's, sit in the data folder and win on a name clash.

export type Skill = { name: string; description: string; dir: string; body: string };

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SHIPPED = join(import.meta.dirname, '../../skills');

/** shortcut: reads only one-line `key: value` front matter, which is all the format requires; nested YAML is skipped. */
export function parseSkill(text: string): { fields: Record<string, string>; body: string } | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) return undefined;
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const pair = /^([\w-]+):\s*(.*)$/.exec(line);
    if (!pair) continue;
    const value = pair[2]!.trim();
    fields[pair[1]!] = /^".*"$/.test(value) ? JSON.parse(value) as string : /^'.*'$/.test(value) ? value.slice(1, -1).replaceAll("''", "'") : value;
  }
  return { fields, body: match[2]!.trim() };
}

export function loadSkills(dirs: string[]): Skill[] {
  const found = new Map<string, Skill>();
  for (const root of dirs) {
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const file = join(root, entry.name, 'SKILL.md');
      if (!entry.isDirectory() || !existsSync(file)) continue;
      const parsed = parseSkill(readFileSync(file, 'utf8'));
      const name = parsed?.fields.name ?? entry.name;
      if (!parsed?.fields.description || !NAME.test(name) || found.has(name)) continue;
      found.set(name, { name, description: parsed.fields.description, dir: join(root, entry.name), body: parsed.body });
    }
  }
  return [...found.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}

const skillDirs = (dataDir: string) => [join(dataDir, 'skills'), SHIPPED];
/** Set once the plugin runs, so a change made from the settings page reaches the skill tool's list. */
let republish: (() => void) | undefined;

export const listSkills = (dataDir: string) =>
  loadSkills(skillDirs(dataDir)).map(({ name, description, dir }) => ({ name, description, own: dir.startsWith(skillDirs(dataDir)[0]!) }));

/** Only the bot's and the user's own. A shipped skill comes back with the next image anyway. */
export function deleteSkill(dataDir: string, name: string): void {
  if (!NAME.test(name) || !existsSync(join(skillDirs(dataDir)[0]!, name))) throw new Error(`"${name}" is not one of your own skills.`);
  rmSync(join(skillDirs(dataDir)[0]!, name), { recursive: true, force: true });
  republish?.();
}

function filesIn(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== 'SKILL.md')
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)));
}

export const skills: Plugin = {
  name: 'skills',
  setup({ dataDir, setTools, setNote }) {
    const dirs = skillDirs(dataDir);
    const own = dirs[0]!;
    mkdirSync(own, { recursive: true, mode: 0o755 });

    const publish = () => {
      const all = loadSkills(dirs);
      setNote(`${all.length} skills`);
      const catalog = all.map((skill) => `- ${skill.name}: ${skill.description}`).join('\n');
      const tools: Tool[] = [
        {
          name: 'skill',
          safe: true,
          description: `Load a skill: tested steps for a kind of task. Before you start a task that one of these fits, load it and follow it.\n\n${catalog || '(none yet)'}`,
          input: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: 'string' } } },
          async run({ name }: { name: string }) {
            const skill = loadSkills(dirs).find((item) => item.name === name);
            if (!skill) throw new Error(`There is no skill named "${name}". The skill tool's description lists them.`);
            const files = filesIn(skill.dir);
            const extra = files.length ? `\n\nFiles that come with it, in ${skill.dir}:\n${files.map((file) => `- ${file}`).join('\n')}` : '';
            return `${skill.body}${extra}`;
          },
        },
        {
          name: 'skill_save',
          safe: true,
          description: 'Save steps that worked as a skill, so you do the task as well or better next time. Also for improving a skill: saving under an existing name replaces it. Write for a reader with no other context: when to use it, the steps, the checks, and the mistakes to avoid.',
          input: {
            type: 'object', additionalProperties: false, required: ['name', 'description', 'instructions'],
            properties: {
              name: { type: 'string', pattern: NAME.source, maxLength: 64, description: 'Lowercase words joined by hyphens, such as weekly-price-check' },
              description: { type: 'string', minLength: 10, maxLength: 1024, description: 'What it does and when to use it, in one or two sentences' },
              instructions: { type: 'string', minLength: 20, maxLength: 50_000, description: 'The skill itself, in Markdown' },
            },
          },
          async run({ name, description, instructions }: { name: string; description: string; instructions: string }) {
            const dir = join(own, name);
            mkdirSync(dir, { recursive: true, mode: 0o755 });
            const line = description.replace(/\s+/g, ' ').trim();
            writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${JSON.stringify(line)}\n---\n\n${instructions.trim()}\n`, { mode: 0o644 });
            publish();
            return `Saved as ${name}. New chats list it. Load it here with the skill tool.`;
          },
        },
      ];
      setTools(tools);
    };
    republish = publish;
    publish();
  },
};
