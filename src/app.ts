import { DEFAULT_TRUST_ANCHORS, DNSProver } from '@ensdomains/dnsprovejs';
import { ethers } from 'ethers';
import * as packet from 'dns-packet';
import * as qTypes from 'dns-packet/types';
import { serializeError } from './utils';

// https://data.iana.org/root-anchors/root-anchors.xml
// The root zone is signed with this key since 11 October 2026.
const TRUST_ANCHORS: typeof DEFAULT_TRUST_ANCHORS = [
  ...DEFAULT_TRUST_ANCHORS,
  {
    name: '.',
    type: 'DS',
    class: 'IN',
    data: {
      keyTag: 38696,
      algorithm: 8,
      digestType: 2,
      digest: Buffer.from(
        '683D2D0ACB8C9B712A1948B27F741219298D0A450D612C483AF444A4C0FB2B16',
        'hex'
      ),
    },
  },
];

// The DNS resolver validated that the name has no TXT record and is not an alias.
function isAbsent(reply: any): boolean {
  return (
    reply.flag_ad &&
    !reply.flag_tc &&
    ['NOERROR', 'NXDOMAIN'].includes(reply.rcode) &&
    !reply.answers.some((r: any) => r.type === 'TXT' || r.type === 'CNAME')
  );
}

export function makeApp(
  sendQuery: ConstructorParameters<typeof DNSProver>[0],
  path: string,
  Server: any,
  trackEvent?: Function
) {
  const emptyRRSet = [
    [
      {
        rrset: [],
        sig: [],
      },
    ],
  ];

  // Not empty and not a valid proof, so each resolver contract refuses it.
  const failedRRSet = [
    [{ rrset: [], sig: ethers.utils.toUtf8Bytes('DNSSEC proof failed') }],
  ];

  const server = new Server();
  const abi = [
    'function resolve(bytes name, uint16 qtype) returns(tuple(bytes rrset, bytes sig)[])',
  ];
  server.add(abi, [
    {
      type: 'resolve',
      func: async (args: ethers.utils.Result) => {
        const [name, qtype] = args;
        const decodedName = (packet as any).name.decode(
          Buffer.from(name.slice(2), 'hex')
        );

        if (
          decodedName.split('.').length < 2 ||
          decodedName.startsWith('.') ||
          decodedName.endsWith('.')
        ) {
          return emptyRRSet;
        }

        if (trackEvent) {
          setTimeout(() => {
            trackEvent(
              'resolve',
              {
                props: { name: decodedName, qtype: qTypes.toString(qtype) },
              },
              true
            ).catch(console.error);
          }, 0);
        }

        // For TXT, an empty answer says that the record does not exist. Send it
        // only if the DNS resolver validated that. Else send `failedRRSet`.
        const isTXT = qTypes.toString(qtype) === 'TXT';
        let absent = false;
        const prover = new DNSProver(
          async query => {
            const reply = await sendQuery(query);
            if (isTXT && query.questions?.[0].type === 'TXT') {
              absent = isAbsent(reply);
            }
            return reply;
          },
          undefined,
          undefined,
          TRUST_ANCHORS
        );

        try {
          const result = await prover.queryWithProof(
            qTypes.toString(qtype),
            decodedName
          );
          if (!result) {
            return isTXT && !absent ? failedRRSet : emptyRRSet;
          }
          const ret = Array.prototype
            .concat(result.proofs, [result.answer])
            .map(entry => ({
              rrset: entry.toWire(),
              sig: entry.signature.data.signature,
            }));
          return [ret];
        } catch (error) {
          if (trackEvent) {
            setTimeout(() => {
              trackEvent(
                'error',
                {
                  props: { name: decodedName, message: serializeError(error) },
                },
                true
              ).catch(console.error);
            }, 0);
          }

          return isTXT && !absent ? failedRRSet : emptyRRSet;
        }
      },
    },
  ]);
  return server.makeApp(path);
}
