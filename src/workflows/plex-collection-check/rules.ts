// What the check knows about particular collections. Most need nothing here: a film is matched by
// its series on TMDB and by its title (see match.ts). Add a line for a collection those cannot
// follow. Names are the collection's title in Plex. The check says so if one stops matching.

export interface CollectionRule {
  /** Chosen by taste, so nothing can be worked out about it. Never checked. */
  handPicked?: true;
  /** Every film made by this company (a TMDB company id). */
  company?: { id: number; name: string };
  /** Every film by this director, as Plex spells the name. */
  director?: string;
  /** Every film whose title starts with this. For a collection not named like its films. */
  titleStartsWith?: string;
  /** TMDB ids of films that match but do not belong. */
  except?: number[];
}

export const COLLECTION_RULES: Record<string, CollectionRule> = {
  // Easy watching for the owner and his friends. Only he adds to it.
  Ganzable: { handPicked: true },
  Christmas: { handPicked: true },

  'Pixar Animations': { company: { id: 3, name: 'Pixar' } },
  'Disney Animations': { company: { id: 6125, name: 'Walt Disney Animation Studios' } },
  'DreamWorks Animation': { company: { id: 521, name: 'DreamWorks Animation' } },
  // Ghibli helped to make Ghost in the Shell 2: Innocence, which is a Production I.G film.
  'Studio Ghibli': { company: { id: 10342, name: 'Studio Ghibli' }, except: [12140] },
  // Marvel Studios is also credited on Spider-Man 3 (2007), from before the MCU.
  'Marvel Cinematic Universe': { company: { id: 420, name: 'Marvel Studios' }, except: [559] },

  'Christopher Nolan': { director: 'Christopher Nolan' },
  'Makoto Shinkai': { director: 'Makoto Shinkai' },
  'Quentin Tarantino': { director: 'Quentin Tarantino' },
  'Satoshi Kon': { director: 'Satoshi Kon' },
  'Stanley Kubrick': { director: 'Stanley Kubrick' },
  'Wes Anderson': { director: 'Wes Anderson' },

  'Dave Chappelle Specials': { titleStartsWith: 'Dave Chappelle' },
  'Louis C.K. Specials': { titleStartsWith: 'Louis C.K.' },
  'Star Wars Universe': { titleStartsWith: 'Star Wars' },
};
