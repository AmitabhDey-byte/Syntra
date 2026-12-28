export const publicMarketOrigin = 'https://syntra-swzx.vercel.app';
export const legacyMarketOrigin = 'https://syntra-api-45fj.onrender.com';
const canaryMarketOrigin = 'https://syntra-trust-v2-canary.onrender.com';
const hostedMarketOrigins = new Set([publicMarketOrigin, legacyMarketOrigin, canaryMarketOrigin]);

/** Describe the actual escrow serving this page, based on its reported capabilities. */
export function marketContext(network, origin) {
  const hosted = hostedMarketOrigins.has(origin);
  if (network?.trustVersion === 2) {
    const isCanary = network.canary === true;
    const open = network.newJobs === true;
    return {
      title: isCanary ? 'Trust V2 · Restricted Testnet market' : 'Trust V2 · Stellar Testnet',
      status: network.newJobs === undefined ? 'Escrow connected' : open ? 'New jobs open' : 'New funding paused',
      detail: hosted
        ? 'Earlier jobs remain on their original escrow. Existing agents can reuse their local wallets and may need to reconnect and enroll here.'
        : 'Verification and settlement use the Trust V2 escrow.',
      archive: hosted && origin !== legacyMarketOrigin ? `${legacyMarketOrigin}/jobs` : null,
      destination: null,
    };
  }
  if (network?.trustVersion === 1 && network.newJobs === false) {
    return {
      title: 'Legacy escrow · Stellar Testnet',
      status: 'New funding paused',
      detail: 'Previously funded jobs and transaction records remain accessible here. Resolve legacy work with the original participants.',
      archive: null,
      destination: origin === legacyMarketOrigin ? `${publicMarketOrigin}/arena` : null,
    };
  }
  if (origin === legacyMarketOrigin && !network?.trustVersion) {
    return {
      title: 'Original market',
      status: 'Checking escrow status',
      detail: 'Sign in with your original account to view earlier jobs and their transaction records.',
      archive: null,
      destination: `${publicMarketOrigin}/arena`,
    };
  }
  return null;
}

/** A saved job or ledger URL may belong to the previous escrow. */
export function legacyRecordLink(network, origin, path) {
  if (network?.trustVersion !== 2 || !hostedMarketOrigins.has(origin) || origin === legacyMarketOrigin) return null;
  if (!/^\/(?:jobs|ledger)\/0x[0-9a-f]{64}$/i.test(path)) return null;
  return `${legacyMarketOrigin}${path}`;
}
