import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertThrows,
} from "https://deno.land/std@0.179.0/testing/asserts.ts";
import {
  decodeBase64Url,
  encodeBase64Url,
} from "https://deno.land/std@0.224.0/encoding/base64url.ts";
import {
  CRYPTO_VERSION,
  decrypt,
  encrypt,
  ENCRYPT_ALGORITHM,
  ENVELOPE_NAMESPACE,
  generatePrivateKey,
  getPublicKey,
  KEY_SUITE,
  parseEnvelope,
  randomString,
  sign,
  SIGN_ALGORITHM,
  verify,
} from "./crypto.ts";

const flipByteInEnvelope = (envelope: string, byteIndex: number): string => {
  const parts = envelope.split(".");
  const bytes = decodeBase64Url(parts[4]);
  bytes[byteIndex] ^= 0x01;
  parts[4] = encodeBase64Url(bytes);
  return parts.join(".");
};

Deno.test("key generation and versioned envelopes", () => {
  const sk1 = generatePrivateKey();
  const sk2 = generatePrivateKey();
  assertNotEquals(sk1, sk2);

  const parsedSk = parseEnvelope(sk1, "sk", KEY_SUITE);
  assertEquals(parsedSk.version, CRYPTO_VERSION);
  assertEquals(parsedSk.algorithm, KEY_SUITE);
  assertEquals(parsedSk.payload.byteLength, 32);

  const pk1 = getPublicKey(sk1);
  assertEquals(pk1, getPublicKey(sk1)); // deterministic
  assertNotEquals(pk1, getPublicKey(sk2));

  const parsedPk = parseEnvelope(pk1, "pk", KEY_SUITE);
  assertEquals(parsedPk.version, CRYPTO_VERSION);
  assertEquals(parsedPk.algorithm, KEY_SUITE);
  assertEquals(parsedPk.payload.byteLength, 32 + 1952 + 32 + 1184);

  assertThrows(() => getPublicKey("not-a-key"));
  assertThrows(() =>
    getPublicKey(sk1.replace(`.${CRYPTO_VERSION}.`, ".v99."))
  );
  assertThrows(() => getPublicKey(pk1)); // public key rejected where private key expected
});

Deno.test("hybrid Ed25519 + ML-DSA-65 sign and verify", () => {
  const privateKey = generatePrivateKey();
  const publicKey = getPublicKey(privateKey);
  const data = randomString(1000);
  const signature = sign(privateKey, data);

  const parsedSig = parseEnvelope(signature, "sig", SIGN_ALGORITHM);
  assertEquals(parsedSig.version, CRYPTO_VERSION);
  assertEquals(parsedSig.algorithm, SIGN_ALGORITHM);
  assertEquals(parsedSig.payload.byteLength, 64 + 3309);

  assertEquals(verify(publicKey, signature, data), true);
  assertEquals(verify(getPublicKey(generatePrivateKey()), signature, data), false);
  assertEquals(verify(publicKey, signature, data + "x"), false);

  // Tampering with the Ed25519 signature component must fail verification
  assertEquals(verify(publicKey, flipByteInEnvelope(signature, 0), data), false);
  assertEquals(verify(publicKey, flipByteInEnvelope(signature, 63), data), false);

  // Tampering with the ML-DSA-65 signature component must fail verification
  assertEquals(verify(publicKey, flipByteInEnvelope(signature, 64), data), false);
  assertEquals(
    verify(publicKey, flipByteInEnvelope(signature, 64 + 1000), data),
    false,
  );

  // Malformed or version-mismatched inputs return false without throwing
  assertEquals(verify(publicKey, "garbage", data), false);
  assertEquals(verify("garbage", signature, data), false);
  assertEquals(
    verify(
      publicKey,
      signature.replace(`.${CRYPTO_VERSION}.`, ".v2."),
      data,
    ),
    false,
  );
  assertEquals(
    verify(
      publicKey,
      signature.replace(SIGN_ALGORITHM, "ed25519-only"),
      data,
    ),
    false,
  );
});

Deno.test("hybrid X25519 + ML-KEM-768 + AES-256-GCM encrypt and decrypt", async () => {
  const sender = generatePrivateKey();
  const recipient = generatePrivateKey();
  const senderPub = getPublicKey(sender);
  const recipientPub = getPublicKey(recipient);

  for (const data of ["", "hello 🌍", randomString(1000), JSON.stringify({ a: [1, 2, 3] })]) {
    const ct = await encrypt(sender, recipientPub, data);
    const parsed = parseEnvelope(ct, "enc", ENCRYPT_ALGORITHM);
    assertEquals(parsed.version, CRYPTO_VERSION);
    assertEquals(parsed.algorithm, ENCRYPT_ALGORITHM);
    assert(ct.startsWith(`${ENVELOPE_NAMESPACE}.enc.${CRYPTO_VERSION}.${ENCRYPT_ALGORITHM}.`));

    assertEquals(await decrypt(recipient, senderPub, ct), data);
  }

  // Fresh ephemeral X25519 + ML-KEM encapsulation + nonce produces distinct ciphertexts
  const ct1 = await encrypt(sender, recipientPub, "same plaintext");
  const ct2 = await encrypt(sender, recipientPub, "same plaintext");
  assertNotEquals(ct1, ct2);
});

Deno.test("authenticated encryption rejects tampering and key/identity mismatches", async () => {
  const alice = generatePrivateKey();
  const bob = generatePrivateKey();
  const charlie = generatePrivateKey();
  const alicePub = getPublicKey(alice);
  const bobPub = getPublicKey(bob);
  const charliePub = getPublicKey(charlie);

  const ct = await encrypt(alice, bobPub, "top secret message");

  // Tampered ephemeral X25519 public key (offset 0..31)
  await assertRejects(() => decrypt(bob, alicePub, flipByteInEnvelope(ct, 0)));

  // Tampered ML-KEM-768 ciphertext (offset 32..1119)
  await assertRejects(() => decrypt(bob, alicePub, flipByteInEnvelope(ct, 32 + 50)));

  // Tampered AES-256-GCM nonce (offset 1120..1131)
  await assertRejects(() => decrypt(bob, alicePub, flipByteInEnvelope(ct, 32 + 1088)));

  // Tampered AES-256-GCM ciphertext / authentication tag (last byte)
  const parsed = parseEnvelope(ct, "enc", ENCRYPT_ALGORITHM);
  await assertRejects(() =>
    decrypt(bob, alicePub, flipByteInEnvelope(ct, parsed.payload.byteLength - 1))
  );

  // Wrong recipient private key
  await assertRejects(() => decrypt(charlie, alicePub, ct));

  // Wrong sender public key (sender identity bound in HKDF + GCM AAD)
  await assertRejects(() => decrypt(bob, charliePub, ct));

  // Version / algorithm downgrade or mismatch
  await assertRejects(() =>
    decrypt(bob, alicePub, ct.replace(`.${CRYPTO_VERSION}.`, ".v0."))
  );
  await assertRejects(() =>
    decrypt(bob, alicePub, ct.replace(ENCRYPT_ALGORITHM, "secp256k1-aes-cbc"))
  );

  // Legacy AES-CBC payload rejected
  await assertRejects(() => decrypt(bob, alicePub, "AAAA?iv=BBBB"));
});

Deno.test("generate a random string", () => {
  assertEquals(typeof randomString(10), "string");
  assertNotEquals(randomString(10), randomString(10));
  assertEquals(randomString(10).length, 10);
  assertEquals(randomString(32).length, 32);
  assertEquals(randomString(0), "");
  assert(/^[A-Za-z0-9_-]+$/.test(randomString(64)));
});
