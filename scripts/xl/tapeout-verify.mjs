// Read-only helpers for the X Layer tape-out. No keys, no transactions.
//   node scripts/xl/tapeout-verify.mjs local                  check the netlist offline (64/64)
//   node scripts/xl/tapeout-verify.mjs cpu <createCPU tx>     find the new processor + transistors contracts
//   node scripts/xl/tapeout-verify.mjs circuit <processor>    find the circuit id holding our netlist
//   node scripts/xl/tapeout-verify.mjs verify <processor> <id>  netlist bytes, circuitInfo, all 64 evals
import { createPublicClient, http, parseAbi, keccak256, toHex, getAddress } from 'viem';

const RPC = process.env.XLAYER_RPC_URL || 'https://rpc.xlayer.tech';
const c = createPublicClient({ transport: http(RPC) });
export const NETLIST =
  '0x0000000400000500000006000006000000070000090000000800000a00000002000002000000030000030000000c00000d0000000e00000e0000000b00000b0000000f000010000000040000040000001200000900000011000011000000140000130000001400001400000015000015';
const HASH = '0x2dd9f975dc370f9d0042afba0587792c4cbc074de593b472c71d798aad9fbe7e';
const N_IN = 6, N_OUT = 2, GATES = 16;
const NAMES = ['UNTRUSTED', 'THIN', 'GAP', 'CONFIRMED', 'CLOSED', 'STALE'];

const bit = (x, i) => ((x >> i) & 1) === 1;
function expected(x) {
  const dnr = bit(x, 0) || bit(x, 1) || (bit(x, 2) && bit(x, 3)) || (bit(x, 5) && !bit(x, 4));
  return (dnr ? 1 : 0) | (!dnr && (bit(x, 2) || bit(x, 4)) ? 2 : 0);
}
function simulate(hex, x) {
  const b = Buffer.from(hex.slice(2), 'hex');
  const sig = [0, 1];
  for (let i = 0; i < N_IN; i++) sig.push((x >> i) & 1);
  for (let o = 0; o < b.length; o += 7) {
    const a = b.readUIntBE(o + 1, 3), d = b.readUIntBE(o + 4, 3);
    sig.push(sig[a] & sig[d] ? 0 : 1);
  }
  return sig.slice(-N_OUT).reduce((acc, v, i) => acc | (v << i), 0);
}
const verdict = (o) => (o & 1 ? 'DO_NOT_ROUTE' : o & 2 ? 'CAUTION' : 'ROUTE_OK');
const label = (x) => NAMES.filter((_, i) => bit(x, i)).join('+') || 'all clear';

const CPU_ABI = parseAbi([
  'function TAPEOUT_FEE() view returns (uint256)',
  'function transistors() view returns (address)',
  'function netlist(uint256) view returns (bytes)',
  'function circuitInfo(uint256) view returns (uint32,uint32,uint32,uint32)',
  'function eval(uint256,bytes) view returns (bytes)',
  'function ownerOf(uint256) view returns (address)',
]);
const read = (address, functionName, args = []) => c.readContract({ address, abi: CPU_ABI, functionName, args });

const [cmd, a1, a2] = process.argv.slice(2);

if (cmd === 'local') {
  let bad = 0;
  for (let x = 0; x < 64; x++) if (simulate(NETLIST, x) !== expected(x)) bad++;
  console.log(`netlist ${NETLIST.length / 2 - 1} bytes, ${GATES} NAND, keccak ${keccak256(NETLIST)}`);
  console.log(keccak256(NETLIST) === HASH ? '✓ hash matches published value' : '✗ HASH MISMATCH');
  console.log(bad === 0 ? '✓ 64/64 inputs match the rule' : `✗ ${bad} mismatches`);
  process.exit(bad || keccak256(NETLIST) !== HASH ? 1 : 0);
}

if (cmd === 'cpu') {
  const r = await c.getTransactionReceipt({ hash: a1 });
  const cands = new Set();
  for (const l of r.logs) {
    cands.add(getAddress(l.address));
    for (const t of l.topics.slice(1)) if (t.startsWith('0x000000000000000000000000')) cands.add(getAddress('0x' + t.slice(26)));
    const d = l.data.slice(2);
    for (let i = 0; i + 64 <= d.length; i += 64) {
      const w = d.slice(i, i + 64);
      if (w.startsWith('000000000000000000000000') && w !== '0'.repeat(64)) cands.add(getAddress('0x' + w.slice(24)));
    }
  }
  for (const addr of cands) {
    try {
      const fee = await read(addr, 'TAPEOUT_FEE');
      const tr = await read(addr, 'transistors');
      console.log(`processor (circuits) ${addr}\n  TAPEOUT_FEE ${fee} wei\n  transistors ${tr}`);
    } catch {}
  }
  process.exit(0);
}

if (cmd === 'circuit') {
  for (let id = 0; id < 500; id++) {
    let nl;
    try { nl = await read(a1, 'netlist', [BigInt(id)]); } catch { continue; }
    if (nl.toLowerCase() === NETLIST.toLowerCase()) { console.log(`circuit id ${id}`); process.exit(0); }
  }
  console.log('not found in ids 0-499'); process.exit(1);
}

if (cmd === 'verify') {
  const id = BigInt(a2);
  const nl = await read(a1, 'netlist', [id]);
  console.log(nl.toLowerCase() === NETLIST.toLowerCase() ? '✓ on-chain netlist equals ours' : '✗ NETLIST DIFFERS');
  console.log('  keccak', keccak256(nl));
  try { console.log('  circuitInfo (nIn, nOut, nState, gates)', (await read(a1, 'circuitInfo', [id])).join(', ')); } catch (e) { console.log('  circuitInfo n/a'); }
  let bad = 0;
  for (let x = 0; x < 64; x++) {
    const out = await read(a1, 'eval', [id, toHex(Uint8Array.of(x))]);
    const got = Number(BigInt(out.slice(0, 4))) & 3;
    if (got !== expected(x)) { bad++; console.log(`  ✗ input ${x} (${label(x)}): got ${verdict(got)}, want ${verdict(expected(x))}`); }
  }
  console.log(bad === 0 ? '✓ 64/64 on-chain evals match the rule' : `✗ ${bad} mismatches`);
  console.log('\nDemo evals for the submission:');
  for (const x of [0, 1 << 4, 1 << 1, 1 << 5]) {
    const out = await read(a1, 'eval', [id, toHex(Uint8Array.of(x))]);
    console.log(`  eval(${id}, 0x${x.toString(16).padStart(2, '0')})  ${label(x).padEnd(10)} → ${verdict(Number(BigInt(out.slice(0, 4))) & 3)}`);
  }
  process.exit(bad ? 1 : 0);
}

console.log('usage: local | cpu <tx> | circuit <processor> | verify <processor> <id>');
