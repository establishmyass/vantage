/** One JSON object per line for journald. Never pass message text, tool output or secrets here. */
export function log(level: 'info' | 'warn' | 'error', event: string, fields: Record<string, unknown> = {}): void {
  process.stdout.write(JSON.stringify({ at: new Date().toISOString(), level, event, ...fields }) + '\n');
}

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
