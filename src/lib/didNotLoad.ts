/**
 * Whether a worker's error event means its code never arrived. A script that
 * can't be fetched gives a bare Event. One that ran and then threw gives an
 * ErrorEvent, with a message.
 */
export const workerDidNotLoad = (e: Event): boolean => !(e instanceof ErrorEvent);
