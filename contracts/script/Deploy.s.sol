// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {CreditLedger} from "../src/CreditLedger.sol";

/// Usage (from contracts/):
///   DAY_LENGTH_SECONDS=60 forge script script/Deploy.s.sol --rpc-url hsk_testnet --private-key $DEPLOYER_KEY --broadcast
///   DAY_LENGTH_SECONDS=86400 forge script script/Deploy.s.sol --rpc-url hsk_mainnet --private-key $DEPLOYER_KEY --broadcast
contract Deploy is Script {
    function run() external returns (CreditLedger ledger) {
        uint256 dayLength = vm.envOr("DAY_LENGTH_SECONDS", uint256(86400));
        vm.startBroadcast();
        ledger = new CreditLedger(dayLength);
        vm.stopBroadcast();
        console.log("CreditLedger:", address(ledger));
        console.log("chainId:", block.chainid);
        console.log("dayLength:", dayLength);
    }
}
