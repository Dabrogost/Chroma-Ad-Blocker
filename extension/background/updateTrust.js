/**
 * Public update-signing trust anchor.
 *
 * The matching private key must stay outside the repository. Package builds read it
 * from secrets/chroma-update-signing-private-key.jwk or an explicit environment path.
 */

'use strict';

const PRIMARY_KEY_ID = 'chroma-update-signing-2026-06';
const PRIMARY_PUBLIC_KEY_JWK = Object.freeze({
  kty: 'EC',
  crv: 'P-256',
  x: 'U6qevOY9E1RnP52PAgOplJNFyiRjdhyEPJOVG1NLOz8',
  y: 'pEZlDET9BmbVlq506_en3hHlBxBU4INolcG8IbS4I2w',
  key_ops: ['verify'],
  ext: true
});

export const UPDATE_TRUST = Object.freeze({
  schema: 'chroma-update-manifest-v1',
  signatureAlgorithm: 'ECDSA_P256_SHA256',
  keyId: PRIMARY_KEY_ID,
  publicKeyJwk: PRIMARY_PUBLIC_KEY_JWK,
  trustedKeys: Object.freeze({
    [PRIMARY_KEY_ID]: PRIMARY_PUBLIC_KEY_JWK
  })
});
