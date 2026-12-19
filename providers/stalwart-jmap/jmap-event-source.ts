/**
 * Timing shared by the JMAP event source server requests and the client
 * activity watchdog.
 */

/** Interval in seconds the server is asked to ping an open event source. */
export const EVENT_SOURCE_PING_SECONDS = 30;

/**
 * Tell whether a Content-Type header names a text/event-stream response.
 *
 * Only the media type itself counts; parameters cannot turn another type into
 * an event stream.
 *
 * Args:
 *   value: Content-Type header value, possibly missing.
 *
 * Returns:
 *   True when the MIME type is exactly text/event-stream.
 */
export function isEventStreamContentType(value: string | null | undefined): boolean {
  return (value ?? '').split(';')[0]!.trim().toLowerCase() === 'text/event-stream';
}
