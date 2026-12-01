/** Takes the ABI and bytecode out of the forge build output and writes agents/src/ledgerAbi.ts. `npm run gen:abi` */
import { readFileSync, writeFileSync } from "node:fs";

const art = JSON.parse(readFileSync("contracts/out/CreditLedger.sol/CreditLedger.json", "utf8"));
const out =
  `// Generated file. Do not edit. Regenerate with \`npm run gen:abi\`.\n` +
  `export const ledgerAbi = ${JSON.stringify(art.abi, null, 2)} as const;\n\n` +
  `export const ledgerBytecode = "${art.bytecode.object}" as const;\n`;
writeFileSync("agents/src/ledgerAbi.ts", out);
console.log(`Wrote agents/src/ledgerAbi.ts (${art.abi.length} ABI entries)`);
