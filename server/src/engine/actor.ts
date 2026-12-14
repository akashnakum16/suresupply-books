import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Who is making the current request: the signed-in user's name, or where it came from
 * ("This computer", "Phone 192.168.1.5"). Set once per request (see routes that sign users in);
 * audit() reads it so the change log shows who did what. Empty outside a request (tests, startup).
 */
export interface Actor {
  user?: string;
  userId?: number;
  role?: string;
  companyId?: string;
}
export const actorStore = new AsyncLocalStorage<Actor>();

export function currentActor(): Actor {
  return actorStore.getStore() ?? {};
}
