/** An uncompressed BMP of a rowing deck (#3986), with any header field replaced. */
export function deckBmp(
  o: {
    width?: number;
    height?: number;
    depth?: number;
    compression?: number;
    pixels?: number;
  } = {},
): Uint8Array {
  const { width = 64, height = 48, depth = 24, compression = 0 } = o;
  const row = Math.ceil((width * depth) / 32) * 4;
  const bytes = new Uint8Array(54 + (o.pixels ?? row * Math.abs(height)));
  const view = new DataView(bytes.buffer);
  view.setUint16(0, 0x424d);
  view.setUint32(2, bytes.byteLength, true);
  view.setUint32(10, 54, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, width, true);
  view.setInt32(22, height, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, depth, true);
  view.setUint32(30, compression, true);
  return bytes.fill(0x7a, 54);
}
