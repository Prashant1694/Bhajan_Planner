// A VAPID key pair (P-256), as web-push's generateVAPIDKeys makes one, without loading web-push: it is an ES module,
// and the keys are needed before the app loads.
"use strict";

const crypto = require("node:crypto");

function generateVapidKeys() {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const privateKey = ecdh.getPrivateKey();
  return {
    publicKey: ecdh.getPublicKey().toString("base64url"), // 65 bytes, uncompressed
    privateKey: Buffer.concat([Buffer.alloc(32 - privateKey.length), privateKey]).toString("base64url") // 32 bytes
  };
}

module.exports = { generateVapidKeys };
