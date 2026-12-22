// The untouched SRT texts: from disk, else downloaded once and kept.

import type { Source } from './source';
import type { Store } from './store';
import type { Log } from './types';
import { errorCode } from './untrusted';

export function createOriginals(store: Store, source: Source, log: Log): (id: string) => Promise<string> {
  const downloads = new Map<string, Promise<string>>(); // subtitle id -> download in progress

  async function download(id: string): Promise<string> {
    const { url, lang } = store.knownSubtitle(id);
    const text = await source.download(url, lang);
    try {
      store.writeOriginal(id, text);
    } catch (error) {
      log(`Could not keep a copy of subtitle ${id} (${errorCode(error)})`);
    }
    return text;
  }

  return async function loadOriginal(id) {
    const saved = store.readOriginal(id);
    if (saved !== null) return saved;
    let current = downloads.get(id);
    if (!current) {
      current = download(id).finally(() => downloads.delete(id));
      downloads.set(id, current);
    }
    return current;
  };
}
