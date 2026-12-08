import { EventEmitter } from 'node:events';

/**
 * In-process events for the desktop shell (same process as the server).
 * 'posted' (documentId) fires after a document is posted by a person (not by bulk import).
 */
export const bookEvents = new EventEmitter();
