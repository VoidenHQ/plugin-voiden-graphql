/**
 * Decode the body of a `sendSecure` response to text.
 *
 * The main process returns a Node Buffer, which reaches the renderer as a byte
 * array (or its JSON form). Decoding with TextDecoder keeps this free of a
 * global `Buffer`: the host doesn't always provide one to plugins, and indexing
 * into an undefined `Buffer` throws "Cannot read properties of undefined
 * (reading 'from')" only once a request has already succeeded.
 */
export function decodeResponseBody(body: unknown): string {
  const decoder = new TextDecoder('utf-8');
  if (typeof body === 'string') return body;
  if (body instanceof ArrayBuffer) return decoder.decode(body);
  if (ArrayBuffer.isView(body)) return decoder.decode(body);
  if (Array.isArray(body)) return decoder.decode(Uint8Array.from(body));
  // JSON form of a Node Buffer: { type: 'Buffer', data: number[] }
  const asBuffer = body as { type?: unknown; data?: unknown } | null;
  if (asBuffer && asBuffer.type === 'Buffer' && Array.isArray(asBuffer.data)) {
    return decoder.decode(Uint8Array.from(asBuffer.data));
  }
  return '';
}
