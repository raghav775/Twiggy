import { BlockList, isIP } from 'node:net';
import type { FastifyRequest } from 'fastify';
import type { Config } from '../config.js';

const privateNet = new BlockList();
for (const [net, bits] of [
  ['127.0.0.0', 8],
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['100.64.0.0', 10],
  ['169.254.0.0', 16],
] as const)
  privateNet.addSubnet(net, bits, 'ipv4');
privateNet.addAddress('::1', 'ipv6');
privateNet.addSubnet('fc00::', 7, 'ipv6');
privateNet.addSubnet('fe80::', 10, 'ipv6');
/**
 * Believes a fixed number of X-Forwarded-For hops, and only when the connection itself comes
 * from a private network, so someone reaching the app directly cannot invent an address.
 */
export const trustedHops = (hops: number) =>
  hops === 0
    ? false
    : (address: string, hop: number) => hop < hops && (hop > 0 || isPrivate(address));

const isPrivate = (address: string) =>
  privateNet.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');

/** One IPv6 customer owns a whole /64, so the addresses in it count as one visitor. */
function visitor(address: string): string {
  if (isIP(address) !== 6 || address.includes('.')) return address;
  const [head = '', tail] = address.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const all = [
    ...left,
    ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'),
    ...right,
  ];
  return `${all
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

/**
 * The address that limits are counted against. Some hosts put more than one proxy of their own in
 * front, and name the visitor in a header that clients cannot send themselves.
 */
export const clientAddress = (config: Config) => (req: FastifyRequest) => {
  const named = config.CLIENT_IP_HEADER && req.headers[config.CLIENT_IP_HEADER];
  const known =
    typeof named === 'string' && isIP(named) > 0 && isPrivate(req.socket.remoteAddress ?? '');
  return visitor(known ? named : req.ip);
};
