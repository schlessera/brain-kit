/**
 * The largest route or track input the parsers accept, in bytes. A caller that
 * checks a file's size first uses it, so its check agrees with the parser's.
 *
 * @experimental May change before 1.0 (#6814).
 */
export const MAX_ROUTE_BYTES = 20 * 1024 * 1024;
