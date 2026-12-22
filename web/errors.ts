// What the page says when a request goes wrong.

const OFFLINE = 'SubSync is not running. Start it again in the terminal.';

// fetch throws a TypeError when nothing answers.
export const isOffline = (error: unknown): boolean => error instanceof TypeError;

export function describeError(error: unknown): string {
  if (isOffline(error)) return OFFLINE;
  return error instanceof Error ? error.message : String(error);
}

/** The message and hint of an error as one text. */
export const withHint = ({ message, hint }: { message: string; hint?: string | null }): string =>
  [message, hint].filter(Boolean).join(' ');
