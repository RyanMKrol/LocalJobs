/** Settings for the weekly poster lock. It keeps no files of its own: Plex holds the locks. */
export const plexPosterLockConfig = {
  /**
   * The most posters one run may lock. A normal week adds a handful of titles. Many
   * more than that means the locks themselves went missing (a rebuilt or restored
   * database), and the posters showing then may be Plex's defaults: locking those
   * would make the damage stick. So above this, nothing is locked. Default 200.
   */
  maxPerRun: (): number => {
    const n = Number(process.env.PLEX_POSTER_LOCK_MAX);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 200;
  },
};
