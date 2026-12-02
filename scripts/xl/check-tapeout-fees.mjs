// Read TapeOut's current fees on X Layer mainnet (read-only, no wallet needed).
// Run: node scripts/xl/check-tapeout-fees.mjs
import { createPublicClient, http, parseAbi, formatUnits, formatEther } from 'viem';
const c = createPublicClient({ transport: http('https://rpc.xlayer.tech') });
const FACTORY = '0x1f09DAeFA827f02CBb40967cc91b259763760761';
const GENESIS = '0x839bdD6fa7A66416A609A735e11DE5411B98574e';
const BEM = '0x60e62Efa9405d6873C5deaBD4E6CC91c25363952';
const read = async (address, sig) => {
  const fn = sig.match(/function (\w+)/)[1];
  try { return await c.readContract({ address, abi: parseAbi([sig]), functionName: fn }); }
  catch (e) { return `n/a (${e.shortMessage ?? e.message})`; }
};
const dec = Number(await read(BEM, 'function decimals() view returns (uint8)'));
const bem = (v) => (typeof v === 'bigint' ? `${formatUnits(v, dec)} BEM` : v);
console.log('BEM decimals          ', dec);
console.log('createCPU deployFee   ', bem(await read(FACTORY, 'function deployFee() view returns (uint256)')));
console.log('mint protocolFee/call ', bem(await read(FACTORY, 'function protocolFee() view returns (uint256)')));
const t = await read(GENESIS, 'function TAPEOUT_FEE() view returns (uint256)');
console.log('tapeout fee           ', typeof t === 'bigint' ? `${formatEther(t)} OKB` : t);
