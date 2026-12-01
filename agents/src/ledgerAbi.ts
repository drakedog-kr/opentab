// Generated file. Do not edit. Regenerate with `npm run gen:abi`.
export const ledgerAbi = [
  {
    "type": "constructor",
    "inputs": [
      {
        "name": "dayLength_",
        "type": "uint256",
        "internalType": "uint256"
      }
    ],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "GRACE_DAYS",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "uint256",
        "internalType": "uint256"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "GUARANTEED_TERM_DAYS",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "uint256",
        "internalType": "uint256"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "GUARANTOR_PAY_DAYS",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "uint256",
        "internalType": "uint256"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "MAX_TERM_DAYS",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "uint256",
        "internalType": "uint256"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "MIN_AMOUNT",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "uint256",
        "internalType": "uint256"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "TERMS_TYPEHASH",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "creditorsOf",
    "inputs": [
      {
        "name": "agent",
        "type": "address",
        "internalType": "address"
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "address[]",
        "internalType": "address[]"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "dayLength",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "uint256",
        "internalType": "uint256"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "domainSeparator",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "getIOU",
    "inputs": [
      {
        "name": "iouId",
        "type": "uint256",
        "internalType": "uint256"
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "tuple",
        "internalType": "struct CreditLedger.IOU",
        "components": [
          {
            "name": "buyer",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "creditor",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "guarantor",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "amount",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "openedAt",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "dueAt",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "guarantorDueAt",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "status",
            "type": "uint8",
            "internalType": "enum CreditLedger.Status"
          }
        ]
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "iouCount",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "uint256",
        "internalType": "uint256"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "markDefault",
    "inputs": [
      {
        "name": "iouId",
        "type": "uint256",
        "internalType": "uint256"
      }
    ],
    "outputs": [],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "markGuarantorDefault",
    "inputs": [
      {
        "name": "iouId",
        "type": "uint256",
        "internalType": "uint256"
      }
    ],
    "outputs": [],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "openIOU",
    "inputs": [
      {
        "name": "terms",
        "type": "tuple",
        "internalType": "struct CreditLedger.Terms",
        "components": [
          {
            "name": "buyer",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "creditor",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "amount",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "termDays",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "guarantor",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "nonce",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "sigDeadline",
            "type": "uint256",
            "internalType": "uint256"
          }
        ]
      },
      {
        "name": "buyerSig",
        "type": "bytes",
        "internalType": "bytes"
      },
      {
        "name": "guarantorSig",
        "type": "bytes",
        "internalType": "bytes"
      }
    ],
    "outputs": [
      {
        "name": "iouId",
        "type": "uint256",
        "internalType": "uint256"
      }
    ],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "outstandingOf",
    "inputs": [
      {
        "name": "agent",
        "type": "address",
        "internalType": "address"
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "uint256",
        "internalType": "uint256"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "recordGuarantorPayment",
    "inputs": [
      {
        "name": "iouId",
        "type": "uint256",
        "internalType": "uint256"
      },
      {
        "name": "paymentRef",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "outputs": [],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "recordPrepaid",
    "inputs": [
      {
        "name": "buyer",
        "type": "address",
        "internalType": "address"
      },
      {
        "name": "amount",
        "type": "uint256",
        "internalType": "uint256"
      },
      {
        "name": "paymentRef",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "outputs": [],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "recordRepayment",
    "inputs": [
      {
        "name": "iouId",
        "type": "uint256",
        "internalType": "uint256"
      },
      {
        "name": "paymentRef",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "outputs": [],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "scoreAll",
    "inputs": [
      {
        "name": "agent",
        "type": "address",
        "internalType": "address"
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "uint256",
        "internalType": "uint256"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "scoreOf",
    "inputs": [
      {
        "name": "agent",
        "type": "address",
        "internalType": "address"
      },
      {
        "name": "creditors",
        "type": "address[]",
        "internalType": "address[]"
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "uint256",
        "internalType": "uint256"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "statsAll",
    "inputs": [
      {
        "name": "agent",
        "type": "address",
        "internalType": "address"
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "tuple",
        "internalType": "struct CreditLedger.Stats",
        "components": [
          {
            "name": "qualifiedCount",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "creditorCount",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "paidTotal",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "paidCount",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "guaranteeSuccess",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "late",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "guarantorPaid",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "defaults",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "outstanding",
            "type": "uint256",
            "internalType": "uint256"
          }
        ]
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "statsOf",
    "inputs": [
      {
        "name": "agent",
        "type": "address",
        "internalType": "address"
      },
      {
        "name": "creditors",
        "type": "address[]",
        "internalType": "address[]"
      }
    ],
    "outputs": [
      {
        "name": "s",
        "type": "tuple",
        "internalType": "struct CreditLedger.Stats",
        "components": [
          {
            "name": "qualifiedCount",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "creditorCount",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "paidTotal",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "paidCount",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "guaranteeSuccess",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "late",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "guarantorPaid",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "defaults",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "outstanding",
            "type": "uint256",
            "internalType": "uint256"
          }
        ]
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "termsDigest",
    "inputs": [
      {
        "name": "terms",
        "type": "tuple",
        "internalType": "struct CreditLedger.Terms",
        "components": [
          {
            "name": "buyer",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "creditor",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "amount",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "termDays",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "guarantor",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "nonce",
            "type": "uint256",
            "internalType": "uint256"
          },
          {
            "name": "sigDeadline",
            "type": "uint256",
            "internalType": "uint256"
          }
        ]
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "usedPaymentRef",
    "inputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "bool",
        "internalType": "bool"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "usedTermsDigest",
    "inputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "bool",
        "internalType": "bool"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "event",
    "name": "Defaulted",
    "inputs": [
      {
        "name": "iouId",
        "type": "uint256",
        "indexed": true,
        "internalType": "uint256"
      },
      {
        "name": "buyer",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "creditor",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "guarantor",
        "type": "address",
        "indexed": false,
        "internalType": "address"
      },
      {
        "name": "guarantorDueAt",
        "type": "uint256",
        "indexed": false,
        "internalType": "uint256"
      }
    ],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "GuarantorDefaulted",
    "inputs": [
      {
        "name": "iouId",
        "type": "uint256",
        "indexed": true,
        "internalType": "uint256"
      },
      {
        "name": "guarantor",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "creditor",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      }
    ],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "GuarantorPaid",
    "inputs": [
      {
        "name": "iouId",
        "type": "uint256",
        "indexed": true,
        "internalType": "uint256"
      },
      {
        "name": "guarantor",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "creditor",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "amount",
        "type": "uint256",
        "indexed": false,
        "internalType": "uint256"
      },
      {
        "name": "paymentRef",
        "type": "bytes32",
        "indexed": false,
        "internalType": "bytes32"
      }
    ],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "IOUOpened",
    "inputs": [
      {
        "name": "iouId",
        "type": "uint256",
        "indexed": true,
        "internalType": "uint256"
      },
      {
        "name": "buyer",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "creditor",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "guarantor",
        "type": "address",
        "indexed": false,
        "internalType": "address"
      },
      {
        "name": "amount",
        "type": "uint256",
        "indexed": false,
        "internalType": "uint256"
      },
      {
        "name": "dueAt",
        "type": "uint256",
        "indexed": false,
        "internalType": "uint256"
      }
    ],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "PrepaidRecorded",
    "inputs": [
      {
        "name": "buyer",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "creditor",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "amount",
        "type": "uint256",
        "indexed": false,
        "internalType": "uint256"
      },
      {
        "name": "paymentRef",
        "type": "bytes32",
        "indexed": false,
        "internalType": "bytes32"
      }
    ],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "Repaid",
    "inputs": [
      {
        "name": "iouId",
        "type": "uint256",
        "indexed": true,
        "internalType": "uint256"
      },
      {
        "name": "buyer",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "creditor",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "amount",
        "type": "uint256",
        "indexed": false,
        "internalType": "uint256"
      },
      {
        "name": "onTime",
        "type": "bool",
        "indexed": false,
        "internalType": "bool"
      },
      {
        "name": "paymentRef",
        "type": "bytes32",
        "indexed": false,
        "internalType": "bytes32"
      }
    ],
    "anonymous": false
  },
  {
    "type": "error",
    "name": "BadBuyerSignature",
    "inputs": []
  },
  {
    "type": "error",
    "name": "BadGuarantorSignature",
    "inputs": []
  },
  {
    "type": "error",
    "name": "BadTermDays",
    "inputs": []
  },
  {
    "type": "error",
    "name": "GracePassed",
    "inputs": []
  },
  {
    "type": "error",
    "name": "GuarantorDeadlinePassed",
    "inputs": []
  },
  {
    "type": "error",
    "name": "NotCreditor",
    "inputs": []
  },
  {
    "type": "error",
    "name": "NotYetDefaultable",
    "inputs": []
  },
  {
    "type": "error",
    "name": "PaymentRefUsed",
    "inputs": []
  },
  {
    "type": "error",
    "name": "SelfDealing",
    "inputs": []
  },
  {
    "type": "error",
    "name": "SignatureExpired",
    "inputs": []
  },
  {
    "type": "error",
    "name": "TermsUsed",
    "inputs": []
  },
  {
    "type": "error",
    "name": "WrongStatus",
    "inputs": []
  },
  {
    "type": "error",
    "name": "ZeroAddress",
    "inputs": []
  },
  {
    "type": "error",
    "name": "ZeroAmount",
    "inputs": []
  },
  {
    "type": "error",
    "name": "ZeroPaymentRef",
    "inputs": []
  }
] as const;

export const ledgerBytecode = "0x60a060405234801561001057600080fd5b506040516124dd3803806124dd83398101604081905261002f91610077565b6000811161006f5760405162461bcd60e51b81526020600482015260096024820152680c8c2f298cadccee8d60bb1b604482015260640160405180910390fd5b608052610090565b60006020828403121561008957600080fd5b5051919050565b6080516124166100c76000396000818161033b01528181610be201528181610f6c015281816116b901526117e401526124166000f3fe608060405234801561001057600080fd5b50600436106101735760003560e01c80639e1367cf116100de578063d929189111610097578063e85715b511610071578063e85715b5146103b0578063f011888c146103d5578063f698da25146103e8578063fead39b0146103f057600080fd5b8063d9291891146103b0578063ddbcb5fa146103b8578063e1d927c8146103c257600080fd5b80639e1367cf146103075780639fa1e21b14610310578063a0e0243714610323578063a8d00e7314610336578063c18822b01461035d578063c4a998971461039057600080fd5b806377a1875a1161013057806377a1875a1461029157806379af0430146102bd578063802ef2e5146102d0578063867c1d95146102d85780638f5c2d21146102e1578063960b8bb9146102f457600080fd5b80631198c961146101785780632049f88f1461018d5780632d1c52f5146101b65780633aa36987146102365780634dcb11091461026b5780636967d3031461027e575b600080fd5b61018b610186366004611eb0565b610413565b005b6101a061019b366004611ed2565b6105da565b6040516101ad9190611f23565b60405180910390f35b6101c96101c4366004611ff7565b6106d9565b6040516101ad9190600061012082019050825182526020830151602083015260408301516040830152606083015160608301526080830151608083015260a083015160a083015260c083015160c083015260e083015160e083015261010083015161010083015292915050565b61025d7ffdd5a59b48ce3973546ecdc37538cbbcd2a5929c95014bdfeab2d411b9fd414181565b6040519081526020016101ad565b61025d6102793660046120d7565b610863565b61025d61028c3660046121bd565b6108b4565b61025d61029f366004612244565b6001600160a01b031660009081526003602052604090206001015490565b61018b6102cb366004611eb0565b610eea565b61025d600381565b61025d61016d81565b6101c96102ef366004612244565b611200565b61018b61030236600461225f565b611295565b61025d60005481565b61025d61031e366004612292565b611367565b61018b610331366004611ed2565b611475565b61025d7f000000000000000000000000000000000000000000000000000000000000000081565b61038061036b366004611ed2565b60066020526000908152604090205460ff1681565b60405190151581526020016101ad565b6103a361039e366004612244565b6115ee565b6040516101ad91906122ae565b61025d600181565b61025d620f424081565b61018b6103d0366004611ed2565b611664565b61025d6103e3366004612244565b6118a3565b61025d61191e565b6103806103fe366004611ed2565b60056020526000908152604090205460ff1681565b6000828152600160205260409020600480820154600160c01b900460ff16600681111561044257610442611eeb565b1461046057604051638e78f0cb60e01b815260040160405180910390fd5b60018101546001600160a01b0316331461048d576040516370b72a5f60e11b815260040160405180910390fd5b6004810154600160801b90046001600160401b03164211156104c2576040516303172be760e61b815260040160405180910390fd5b6104cb826119c3565b60048101805460ff60c01b1916600560c01b17905560038082015460028301546001600160a01b0316600090815260209290925260408220600101805491929091610517908490612310565b909155505060028101546001600160a01b0316600090815260036020526040902080546001919060049061055a908490640100000000900463ffffffff16612323565b825463ffffffff9182166101009390930a92830291909202199091161790555060018101546002820154600383015460408051918252602082018690526001600160a01b03938416939092169186917fb1d677d9e47b8daea0ce2c31ba68c3c5b7bc386aff5db11a399aa44deb8e513d91015b60405180910390a4505050565b61061f6040805161010081018252600080825260208201819052918101829052606081018290526080810182905260a0810182905260c081018290529060e082015290565b60008281526001602081815260409283902083516101008101855281546001600160a01b039081168252938201548416928101929092526002810154909216928101929092526003810154606083015260048101546001600160401b038082166080850152600160401b8204811660a0850152600160801b82041660c084015260e0830190600160c01b900460ff1660068111156106bf576106bf611eeb565b60068111156106d0576106d0611eeb565b90525092915050565b6106e1611e64565b815160005b8181101561080e5760008482815181106107025761070261233f565b602002602001015190506107168583611a2c565b156107215750610806565b6001600160a01b038087166000908152600260209081526040808320938516835292905220805463ffffffff161561079f578054600363ffffffff9091161161077157805463ffffffff16610774565b60035b85518690610783908390612355565b9052506020850180516001919061079b908390612355565b9052505b8060010154856040018181516107b59190612355565b905250805460608601805164010000000090920463ffffffff16916107db908390612355565b9052508054608086018051600160401b90920463ffffffff1691610800908390612355565b90525050505b6001016106e6565b50506001600160a01b039092166000908152600360205260409020805463ffffffff80821660a08601526401000000008204811660c0860152600160401b9091041660e0840152600101546101008301525090565b60006108aa6108a5858585808060200260200160405190810160405280939291908181526020018383602002808284376000920191909152506106d992505050565b611aa6565b90505b9392505050565b60006108c66040870160208801612244565b6001600160a01b0316336001600160a01b0316146108f7576040516370b72a5f60e11b815260040160405180910390fd5b60006109066020880188612244565b6001600160a01b03160361092d5760405163d92e233d60e01b815260040160405180910390fd5b856040013560000361095257604051631f2a200560e01b815260040160405180910390fd5b6109626040870160208801612244565b6001600160a01b03166109786020880188612244565b6001600160a01b03160361099f57604051630e99537b60e31b815260040160405180910390fd5b8560c001354211156109c457604051630819bdcd60e01b815260040160405180910390fd5b6000806109d760a0890160808a01612244565b6001600160a01b03161480159150610a9b576109f66020880188612244565b6001600160a01b0316610a0f60a0890160808a01612244565b6001600160a01b03161480610a535750610a2f6040880160208901612244565b6001600160a01b0316610a4860a0890160808a01612244565b6001600160a01b0316145b15610a7157604051630e99537b60e31b815260040160405180910390fd5b6001876060013514610a965760405163c806b18160e01b815260040160405180910390fd5b610acf565b60608701351580610ab1575061016d8760600135115b15610acf5760405163c806b18160e01b815260040160405180910390fd5b6000610ada88611367565b60008181526006602052604090205490915060ff1615610b0d57604051635c91e0d160e11b815260040160405180910390fd5b6000818152600660209081526040909120805460ff19166001179055610b3590890189612244565b6001600160a01b0316610b49828989611bb5565b6001600160a01b031614610b705760405163a0a39fad60e01b815260040160405180910390fd5b818015610ba85750610b8860a0890160808a01612244565b6001600160a01b0316610b9c828787611bb5565b6001600160a01b031614155b15610bc65760405163fa37bc9360e01b815260040160405180910390fd5b6000808154610bd490612368565b918290555092506000610c0b7f000000000000000000000000000000000000000000000000000000000000000060608b0135612381565b610c159042612355565b60408051610100810190915290915080610c3260208c018c612244565b6001600160a01b031681526020018a6020016020810190610c539190612244565b6001600160a01b03168152602001610c7160a08c0160808d01612244565b6001600160a01b031681526040808c013560208301526001600160401b0342811691830191909152831660608201526000608082015260a00160019052600085815260016020818152604092839020845181546001600160a01b039182166001600160a01b0319918216178355928601519382018054948216948416949094179093559284015160028401805491909316911617905560608201516003820155608082015160048201805460a085015160c08601516001600160401b03908116600160801b0267ffffffffffffffff60801b19928216600160401b026fffffffffffffffffffffffffffffffff199094169190951617919091179081168317825560e08501519260ff60c01b191668ffffffffffffffffff60801b1990911617600160c01b836006811115610da857610da8611eeb565b02179055505050604089013560036000610dc560208d018d612244565b6001600160a01b03166001600160a01b031681526020019081526020016000206001016000828254610df79190612355565b90915550508215610e5357604089013560036000610e1b60a08d0160808e01612244565b6001600160a01b03166001600160a01b031681526020019081526020016000206001016000828254610e4d9190612355565b90915550505b610e6360408a0160208b01612244565b6001600160a01b0316610e7960208b018b612244565b6001600160a01b0316857f8b8318b66731e4104a9271c05aa0f7172cfd8410bbe3c1fe847da5c3c37dabab610eb460a08e0160808f01612244565b604080516001600160a01b039092168252808f01356020830152810186905260600160405180910390a450505095945050505050565b6000828152600160208190526040909120906004820154600160c01b900460ff166006811115610f1c57610f1c611eeb565b14610f3a57604051638e78f0cb60e01b815260040160405180910390fd5b60018101546001600160a01b03163314610f67576040516370b72a5f60e11b815260040160405180910390fd5b610f927f00000000000000000000000000000000000000000000000000000000000000006001612381565b6004820154610fb19190600160401b90046001600160401b0316612355565b421115610fd15760405163cc46d6dd60e01b815260040160405180910390fd5b610fda826119c3565b600481018054600160c11b60ff60c01b1982161790915560038083015483546001600160a01b03166000908152602092909252604082206001018054600160401b9094046001600160401b0316421115939192909161103a908490612310565b909155508190506110945781546001600160a01b0316600090815260036020526040812080546001929061107590849063ffffffff16612323565b92506101000a81548163ffffffff021916908363ffffffff1602179055505b8154600183015460038401546110b8926001600160a01b0390811692169084611ce2565b60028201546001600160a01b03161561119b5760038083015460028401546001600160a01b0316600090815260209290925260408220600101805491929091611102908490612310565b9091555050801561119b576002820154600183015461112d916001600160a01b039081169116611dc2565b6002828101546001600160a01b03908116600090815260209283526040808220600180880154909416835290935291909120805460089061117c908490600160401b900463ffffffff16612323565b92506101000a81548163ffffffff021916908363ffffffff1602179055505b60018201548254600384015460408051918252841515602083015281018690526001600160a01b03928316929091169086907fcb2a275b716d330fbf67f23b5a8c5e77a57f2dd1b477789c8a7d693aaed55d869060600160405180910390a450505050565b611208611e64565b61128f8260046000856001600160a01b03166001600160a01b0316815260200190815260200160002080548060200260200160405190810160405280929190818152602001828054801561128557602002820191906000526020600020905b81546001600160a01b03168152600190910190602001808311611267575b50505050506106d9565b92915050565b6001600160a01b0383166112bc5760405163d92e233d60e01b815260040160405180910390fd5b336001600160a01b038416036112e557604051630e99537b60e31b815260040160405180910390fd5b8160000361130657604051631f2a200560e01b815260040160405180910390fd5b61130f816119c3565b61131c8333846001611ce2565b604080518381526020810183905233916001600160a01b038616917f6b50c08b786d7c655a9e183bb2fdd820723e254ffee0b56a558e897430ca0d00910160405180910390a3505050565b6000807ffdd5a59b48ce3973546ecdc37538cbbcd2a5929c95014bdfeab2d411b9fd41416113986020850185612244565b6113a86040860160208701612244565b604086013560608701356113c260a0890160808a01612244565b6040805160208101979097526001600160a01b03958616908701529284166060860152608085019190915260a084810191909152911660c0838101919091529085013560e08301528401356101008201526101200160405160208183030381529060405280519060200120905061143761191e565b60405161190160f01b602082015260228101919091526042810182905260620160405160208183030381529060405280519060200120915050919050565b6000818152600160205260409020600480820154600160c01b900460ff1660068111156114a4576114a4611eeb565b146114c257604051638e78f0cb60e01b815260040160405180910390fd5b6004810154600160801b90046001600160401b031642116114f65760405163768dd35360e11b815260040160405180910390fd5b60048101805460ff60c01b1916600360c11b17905560038082015460028301546001600160a01b0316600090815260209290925260408220600101805491929091611542908490612310565b909155505060028101546001600160a01b03166000908152600360205260409020805460019190600890611584908490600160401b900463ffffffff16612323565b825463ffffffff9182166101009390930a928302919092021990911617905550600181015460028201546040516001600160a01b0392831692919091169084907ffceb45d04091adf974c01011efd6384f60c6cc072fb304201b9cb0e12ccf99d890600090a45050565b6001600160a01b03811660009081526004602090815260409182902080548351818402810184019094528084526060939283018282801561165857602002820191906000526020600020905b81546001600160a01b0316815260019091019060200180831161163a575b50505050509050919050565b6000818152600160208190526040909120906004820154600160c01b900460ff16600681111561169657611696611eeb565b146116b457604051638e78f0cb60e01b815260040160405180910390fd5b6116df7f00000000000000000000000000000000000000000000000000000000000000006001612381565b60048201546116fe9190600160401b90046001600160401b0316612355565b421161171d5760405163768dd35360e11b815260040160405180910390fd5b80546001600160a01b03166000908152600360205260409020805460019190600890611757908490600160401b900463ffffffff16612323565b825463ffffffff9182166101009390930a92830291909202199091161790555060038082015482546001600160a01b03166000908152602092909252604082206001018054919290916117ab908490612310565b909155505060028101546000906001600160a01b03166117df5760048201805460ff60c01b1916600360c01b17905561184c565b61180a7f00000000000000000000000000000000000000000000000000000000000000006003612381565b6118149042612355565b60048301805468ffffffffffffffffff60801b1916600160801b6001600160401b0384160260ff60c01b191617600160c21b17905590505b600182015482546002840154604080516001600160a01b0392831681526020810186905293821693919092169186917f4c2c0c92c18d54b3a5e1f625240e87c2a6d840c11cd670777bb5363621f4c36e91016105cd565b6001600160a01b0381166000908152600460209081526040808320805482518185028101850190935280835261128f936108a593879390929091830182828015611285576020028201919060005260206000209081546001600160a01b031681526001909101906020018083116112675750505050506106d9565b604080517f8b73c3c69bb8fe3d512ecc4cf759cc79239f7b179b0ffacaa9a75d522b39400f60208201527fd6d0b4aec71c639962b165812e535735a157551496a2e5e15ebca31c4b50eb53918101919091527fc89efdaa54c0f20c7adf612882df0950f5a951637e0307cdcb4c672f298b8bc660608201524660808201523060a082015260009060c00160405160208183030381529060405280519060200120905090565b806119e15760405163b1e27f1560e01b815260040160405180910390fd5b60008181526005602052604090205460ff1615611a1157604051630ad4091960e11b815260040160405180910390fd5b6000908152600560205260409020805460ff19166001179055565b600080838381518110611a4157611a4161233f565b6020026020010151905060005b83811015611a9b57816001600160a01b0316858281518110611a7257611a7261233f565b60200260200101516001600160a01b031603611a935760019250505061128f565b600101611a4e565b506000949350505050565b805160009061019090611ac79061012c90611ac2906032612381565b611e4e565b611ad19082612355565b9050611ae9609684602001516032611ac29190612381565b611af39082612355565b9050611b0b60968460800151601e611ac29190612381565b611b159082612355565b905060008360e0015161012c611b2b9190612381565b60c0850151611b3b906050612381565b60a0860151611b4b90603c612381565b611b559190612355565b611b5f9190612355565b905083604001518461010001516002611b789190612381565b1115611b8c57611b89603282612355565b90505b818110611b9d575060009392505050565b611bad6103e8611ac28385612310565b949350505050565b600060418214611bc7575060006108ad565b6000611bd66020828587612398565b611bdf916123c2565b90506000611bf1604060208688612398565b611bfa916123c2565b9050600085856040818110611c1157611c1161233f565b919091013560f81c9150507f7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0821115611c5057600093505050506108ad565b8060ff16601b14158015611c6857508060ff16601c14155b15611c7957600093505050506108ad565b60408051600081526020810180835289905260ff831691810191909152606081018490526080810183905260019060a0016020604051602081039080840390855afa158015611ccc573d6000803e3d6000fd5b5050604051601f19015198975050505050505050565b611cec8484611dc2565b6001600160a01b03848116600090815260026020908152604080832093871683529290522080546001908290600490611d34908490640100000000900463ffffffff16612323565b92506101000a81548163ffffffff021916908363ffffffff16021790555082816001016000828254611d669190612355565b909155508290508015611d7c5750620f42408310155b15611dbb5780546001908290600090611d9c90849063ffffffff16612323565b92506101000a81548163ffffffff021916908363ffffffff1602179055505b5050505050565b6001600160a01b0382811660009081526002602090815260408083209385168352929052208054600160601b900460ff16611e4957805460ff60601b1916600160601b1781556001600160a01b0380841660009081526004602090815260408220805460018101825590835291200180549184166001600160a01b03199092169190911790555b505050565b6000818310611e5d57816108ad565b5090919050565b6040518061012001604052806000815260200160008152602001600081526020016000815260200160008152602001600081526020016000815260200160008152602001600081525090565b60008060408385031215611ec357600080fd5b50508035926020909101359150565b600060208284031215611ee457600080fd5b5035919050565b634e487b7160e01b600052602160045260246000fd5b60078110611f1f57634e487b7160e01b600052602160045260246000fd5b9052565b81516001600160a01b0390811682526020808401518216908301526040808401519091169082015260608083015190820152608080830151610100830191611f75908401826001600160401b03169052565b5060a0830151611f9060a08401826001600160401b03169052565b5060c0830151611fab60c08401826001600160401b03169052565b5060e0830151611fbe60e0840182611f01565b5092915050565b80356001600160a01b0381168114611fdc57600080fd5b919050565b634e487b7160e01b600052604160045260246000fd5b6000806040838503121561200a57600080fd5b61201383611fc5565b915060208301356001600160401b0381111561202e57600080fd5b8301601f8101851361203f57600080fd5b80356001600160401b0381111561205857612058611fe1565b8060051b604051601f19603f83011681018181106001600160401b038211171561208457612084611fe1565b6040529182526020818401810192908101888411156120a257600080fd5b6020850194505b838510156120c8576120ba85611fc5565b8152602094850194016120a9565b50809450505050509250929050565b6000806000604084860312156120ec57600080fd5b6120f584611fc5565b925060208401356001600160401b0381111561211057600080fd5b8401601f8101861361212157600080fd5b80356001600160401b0381111561213757600080fd5b8660208260051b840101111561214c57600080fd5b939660209190910195509293505050565b600060e0828403121561216f57600080fd5b50919050565b60008083601f84011261218757600080fd5b5081356001600160401b0381111561219e57600080fd5b6020830191508360208285010111156121b657600080fd5b9250929050565b600080600080600061012086880312156121d657600080fd5b6121e0878761215d565b945060e08601356001600160401b038111156121fb57600080fd5b61220788828901612175565b9095509350506101008601356001600160401b0381111561222757600080fd5b61223388828901612175565b969995985093965092949392505050565b60006020828403121561225657600080fd5b6108ad82611fc5565b60008060006060848603121561227457600080fd5b61227d84611fc5565b95602085013595506040909401359392505050565b600060e082840312156122a457600080fd5b6108ad838361215d565b602080825282518282018190526000918401906040840190835b818110156122ef5783516001600160a01b03168352602093840193909201916001016122c8565b509095945050505050565b634e487b7160e01b600052601160045260246000fd5b8181038181111561128f5761128f6122fa565b63ffffffff818116838216019081111561128f5761128f6122fa565b634e487b7160e01b600052603260045260246000fd5b8082018082111561128f5761128f6122fa565b60006001820161237a5761237a6122fa565b5060010190565b808202811582820484141761128f5761128f6122fa565b600080858511156123a857600080fd5b838611156123b557600080fd5b5050820193919092039150565b8035602083101561128f57600019602084900360031b1b169291505056fea264697066735822122039e74c7739a4a226ec0347f1f0a7389f8845440a45e85d4c7eac88c5dde834f164736f6c634300081c0033" as const;
