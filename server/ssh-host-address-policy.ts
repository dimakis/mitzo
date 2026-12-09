import { canonicalPublicDnsAddress } from './connections/iana-address-policy.js';
import { isAllowedConnectionAddress } from './credential-http.js';

/**
 * SSH hosts invert the HTTPS default: operator-owned LAN, Tailscale/CGNAT and
 * IPv6 ULA destinations are allowed, public unicast only when the operator
 * explicitly widens the connection. Loopback, link-local/metadata, multicast
 * and reserved ranges are never allowed (the shared private-range check
 * excludes them). Non-literals are refused: callers check each resolved address.
 */
export function isAllowedSshHostAddress(address: string, allowPublicNetwork: boolean): boolean {
  if (canonicalPublicDnsAddress(address)) return allowPublicNetwork;
  return isAllowedConnectionAddress(address, true);
}
