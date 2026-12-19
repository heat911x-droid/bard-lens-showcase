#!/usr/bin/env node
// Usage: node scripts/hash_pin.mjs <PIN>
// Prints a PBKDF2-SHA256 hash string for use as OWNER_PIN_HASH / SALES_PIN_HASH
// (wrangler secret put). The PIN itself is never stored anywhere.
import { pbkdf2Sync, randomBytes } from "node:crypto";

const pin = process.argv[2];
if (!pin) {
  console.error("usage: node scripts/hash_pin.mjs <PIN>");
  process.exit(1);
}
const iterations = 100000;
const salt = randomBytes(16);
const hash = pbkdf2Sync(pin, salt, iterations, 32, "sha256");
console.log(
  `pbkdf2$${iterations}$${salt.toString("base64")}$${hash.toString("base64")}`);
