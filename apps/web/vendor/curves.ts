// The curve maths packages/crypto/src/draw.ts asks for, in one file for the development server,
// which sends the app's own files as they are. The Vercel build bundles it with the rest.
export { pippenger } from "@noble/curves/abstract/curve.js";
export { ed25519, ristretto255, ristretto255_hasher } from "@noble/curves/ed25519.js";
