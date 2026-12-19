/**
 * Limits one mail request may exceed.
 *
 * The composer and the routes that accept its payload read the same values, so
 * a file the picker accepts cannot be rejected by a later draft save or send.
 */

/** Largest content one attachment may carry, in decoded bytes. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** Largest content one inline image may carry, in decoded bytes. */
export const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024;

/** Largest total content one message may carry, in decoded bytes. */
export const MAX_ATTACHMENT_TOTAL_BYTES = 16 * 1024 * 1024;

/** Largest number of attachments one message may carry. */
export const MAX_ATTACHMENT_COUNT = 20;

/** Largest number of messages one bulk action may act on. */
export const MAX_BULK_MESSAGE_IDS = 1000;

/** Largest number of messages one export may carry. */
export const MAX_BULK_EXPORT_IDS = 100;

/** Largest Sieve script accepted by the API, in characters. */
export const MAX_SIEVE_SCRIPT_CHARS = 512 * 1024;

/** Largest Sieve request body accepted, in bytes. */
export const MAX_SIEVE_REQUEST_BYTES = 2 * 1024 * 1024;

/**
 * Raised when the attachments of one message exceed what it may carry.
 *
 * The count and size in the request are a claim; a stored attachment is only
 * measured on the server, so the same refusal has to exist outside the schema.
 */
export class AttachmentLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AttachmentLimitError';
  }
}
