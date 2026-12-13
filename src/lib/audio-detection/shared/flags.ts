/**
 * True only when `NEXT_PUBLIC_ENABLE_NNLS_PLAYGROUND` is `"1"`.
 * `NEXT_PUBLIC_*` values are inlined at build time, so change the variable and
 * restart `next dev` or rebuild before a deployed bundle picks it up.
 */
export function isNnlsPlaygroundEnabled(): boolean {
  return process.env.NEXT_PUBLIC_ENABLE_NNLS_PLAYGROUND === "1";
}
