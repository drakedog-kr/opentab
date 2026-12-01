/** forge 빌드 결과에서 ABI와 바이트코드를 꺼내 agents/src/ledgerAbi.ts를 만든다. `npm run gen:abi` */
import { readFileSync, writeFileSync } from "node:fs";

const art = JSON.parse(readFileSync("contracts/out/CreditLedger.sol/CreditLedger.json", "utf8"));
const out =
  `// 자동 생성 파일. 고치지 말 것. \`npm run gen:abi\`로 다시 만든다.\n` +
  `export const ledgerAbi = ${JSON.stringify(art.abi, null, 2)} as const;\n\n` +
  `export const ledgerBytecode = "${art.bytecode.object}" as const;\n`;
writeFileSync("agents/src/ledgerAbi.ts", out);
console.log(`agents/src/ledgerAbi.ts 생성 (ABI 항목 ${art.abi.length}개)`);
