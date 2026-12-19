/**
 * Reads a request body while enforcing a byte limit.
 *
 * The whole body is never buffered before the limit is checked, so an
 * oversized request cannot be used to exhaust memory.
 */

/**
 * Reads a binary request body, giving up as soon as it exceeds the limit.
 *
 * Args:
 *   request: Incoming request.
 *   maxBytes: Largest body accepted, counted in bytes.
 *
 * Returns:
 *   The raw body bytes, or null when the body is larger than `maxBytes`.
 */
export async function readBodyBytesWithLimit(
  request: Request,
  maxBytes: number
): Promise<Uint8Array<ArrayBuffer> | null> {
  const declaredLength = Number(request.headers.get('content-length') ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) return null;

  if (!request.body) return new Uint8Array(0);

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;

    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }

  return new Uint8Array(Buffer.concat(chunks));
}

/**
 * Reads a request body, giving up as soon as it exceeds the limit.
 *
 * Args:
 *   request: Incoming request.
 *   maxBytes: Largest body accepted, counted in UTF-8 bytes.
 *
 * Returns:
 *   The decoded body, or null when the body is larger than `maxBytes`.
 */
export async function readBodyWithLimit(request: Request, maxBytes: number): Promise<string | null> {
  const bytes = await readBodyBytesWithLimit(request, maxBytes);
  return bytes === null ? null : Buffer.from(bytes).toString('utf8');
}
