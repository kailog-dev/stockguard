/**
 * Base Builder Code (ERC-8021) attribution suffix.
 *
 * Every transaction the worker sends carries this suffix at the end of its calldata, so Base can attribute
 * StockGuard's on-chain activity to our app (base.dev / dashboard.base.org). The contract ignores trailing bytes;
 * the only cost is 16 gas per non-zero byte (about 30 bytes here).
 *
 * Layout (ERC-8021, schema 0): ascii(codes joined by ",") | 1 byte length | 0x00 schema id | 16-byte 0x8021 marker.
 * Same output as `Attribution.toDataSuffix` from `ox/erc8021` (checked in builder-code.test.ts), written out here
 * so the worker does not depend on a transitive package.
 */
export const DEFAULT_BUILDER_CODE = 'bc_vrlx48q6';
const ERC8021_MARKER = '80218021802180218021802180218021';

export function builderCodeSuffix(codes: string[]): `0x${string}` {
  if (!codes.length) throw new Error('builder code list is empty');
  for (const c of codes) {
    if (!/^[\x21-\x7e]+$/.test(c) || c.includes(',')) throw new Error(`invalid builder code: ${JSON.stringify(c)}`);
  }
  const joined = codes.join(',');
  if (joined.length > 255) throw new Error('builder codes too long for ERC-8021 schema 0');
  const ascii = Buffer.from(joined, 'ascii').toString('hex');
  const len = joined.length.toString(16).padStart(2, '0');
  return `0x${ascii}${len}00${ERC8021_MARKER}`;
}

/** BUILDER_CODE env (comma-separated), StockGuard's code by default; BUILDER_CODE=off disables it. */
export function builderSuffixFromEnv(): `0x${string}` | undefined {
  const raw = (process.env.BUILDER_CODE ?? DEFAULT_BUILDER_CODE).trim();
  if (!raw || raw.toLowerCase() === 'off') return undefined;
  return builderCodeSuffix(raw.split(',').map((s) => s.trim()).filter(Boolean));
}
