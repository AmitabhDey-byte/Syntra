const testnet = 'Test SDF Network ; September 2015';
const stellarAddress = /^G[A-Z2-7]{55}$/;

async function walletSdk(sdk) {
  return sdk || import('@stellar/varial-sdk');
}

function checked(result, fallback) {
  if (!result || result.error) throw new Error(result?.error?.message || fallback);
  return result;
}

async function connectedWallet(sdk, expectedAddress) {
  const connection = await sdk.isConnected();
  if (!connection?.isConnected) throw new Error('Open this page in a browser with the Varial extension installed.');
  const access = checked(await sdk.requestAccess(), 'Varial could not connect to Syntra.');
  if (!stellarAddress.test(access.address)) throw new Error('Varial did not return a valid Stellar address.');
  const network = checked(await sdk.getNetworkDetails(), 'Varial could not read the selected network.');
  if (network.networkPassphrase !== testnet) throw new Error('Switch Varial to Stellar Testnet and try again.');
  if (expectedAddress && access.address !== expectedAddress) throw new Error('Select your linked wallet in Varial before continuing.');
  return access.address;
}

function messageSignature(value) {
  const signature = typeof value === 'string' ? value : value instanceof Uint8Array
    ? btoa(String.fromCharCode(...value)) : '';
  if (!/^[A-Za-z0-9+/]{86}==$/.test(signature)) throw new Error('Varial did not return a valid message signature.');
  return signature;
}

export async function authenticateVarial(api, mode, providedSdk) {
  if (!['sign-in','link'].includes(mode)) throw new Error('Invalid wallet sign-in mode.');
  const sdk = await walletSdk(providedSdk);
  const wallet = await connectedWallet(sdk);
  const challenge = await api('/api/auth/wallet/challenge', { wallet, mode });
  if (!/^[a-f0-9]{48}$/.test(challenge?.id||'') || challenge.wallet !== wallet || typeof challenge.message !== 'string' ||
    !challenge.message.includes(`\nURI: ${location.origin}\n`) || !challenge.message.includes('\nNetwork: stellar:testnet\n') ||
    !challenge.message.includes(`\nAction: ${mode}\n`) || !challenge.message.includes(`\nNonce: ${challenge.id}\n`) ||
    !Number.isSafeInteger(challenge.expires) || challenge.expires <= Date.now()) {
    throw new Error('The wallet challenge is invalid or expired. Please try again.');
  }
  const result = checked(await sdk.signMessage(challenge.message, { address:wallet, networkPassphrase:testnet }), 'Varial could not sign the identity challenge.');
  if (result.signerAddress !== wallet) throw new Error('Varial used a different account. Select the original wallet and try again.');
  return api('/api/auth/wallet/complete', { challengeId:challenge.id, wallet, signature:messageSignature(result.signedMessage) });
}

export async function signVarialFunding(intent, linkedAddress, providedSdk) {
  if (!intent || intent.status !== 'prepared' || !stellarAddress.test(linkedAddress) || intent.source !== linkedAddress ||
    !stellarAddress.test(intent.destination) || intent.destination === linkedAddress || !intent.xdr || Number(intent.expires) <= Date.now()) {
    throw new Error('This funding transaction is no longer ready to sign. Check its status before continuing.');
  }
  const sdk = await walletSdk(providedSdk);
  const wallet = await connectedWallet(sdk, linkedAddress);
  const result = checked(await sdk.signTransaction(intent.xdr, { address:wallet, networkPassphrase:testnet }), 'Varial could not sign the funding transaction.');
  if (result.signerAddress !== wallet || typeof result.signedTxXdr !== 'string' || !result.signedTxXdr) {
    throw new Error('Varial did not return a transaction signed by your linked wallet.');
  }
  return result.signedTxXdr;
}

export function canonicalWalletAmount(value) {
  const text = String(value ?? '').trim();
  if (!/^\d{1,12}(?:\.\d{1,7})?$/.test(text)) throw new Error('Enter a positive amount with up to seven decimal places.');
  const [whole, fraction = ''] = text.split('.');
  const integer = whole.replace(/^0+(?=\d)/, '');
  const decimal = fraction.replace(/0+$/, '');
  if (integer === '0' && !decimal) throw new Error('Enter an amount greater than zero.');
  return decimal ? `${integer}.${decimal}` : integer;
}
