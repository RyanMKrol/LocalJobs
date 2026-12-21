// A plain context for testing a stage's implementation function: silent, unlimited,
// and it keeps what the stage announces. (For a whole stage, use makeTestContext.)
import type { Announcement, AnnouncingContext } from '../types.js';

/** `announced` receives each message; `fails` stands in for a database that refuses to save it. */
export function announcingContext(announced: Announcement[] = [], opts: { fails?: boolean } = {}): AnnouncingContext {
  return {
    log() {},
    progress() {},
    selectedRoots: () => null,
    rootAllowed: () => true,
    announce(message, record) {
      if (opts.fails) throw new Error('could not save the announcement');
      record?.();
      announced.push(message);
    },
  };
}
