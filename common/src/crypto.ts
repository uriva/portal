import {
  decodeBase64Url,
  encodeBase64Url,
} from "https://deno.land/std@0.224.0/encoding/base64url.ts";
import { ml_dsa65 } from "npm:@noble/post-quantum@0.7.1/ml-dsa.js";
import { ml_kem768 } from "npm:@noble/post-quantum@0.7.1/ml-kem.js";
import { ed25519, x25519 } from "npm:@noble/curves@2.4.0/ed25519.js";
import { hkdf } from "npm:@noble/hashes@2.4.0/hkdf.js";
import { sha256 } from "npm:@noble/hashes@2.4.0/sha2.js";

export const ENVELOPE_NAMESPACE = "portal" as const;
export const CRYPTO_VERSION = "v1" as const;
export const KEY_SUITE = "ed25519-mldsa65-x25519-mlkem768" as const;
export const SIGN_ALGORITHM = "ed25519-mldsa65" as const;
export const ENCRYPT_ALGORITHM =
  "x25519-mlkem768-hkdf-sha256-aes256gcm" as const;

export type EnvelopeKind = "sk" | "pk" | "sig" | "enc";

export interface ParsedEnvelope {
  kind: EnvelopeKind;
  version: string;
  algorithm: string;
  payload: Uint8Array;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

const SEED_LEN = 32;
const ED25519_PK_LEN = 32;
const ED25519_SIG_LEN = 64;
const MLDSA65_PK_LEN = 1952;
const MLDSA65_SIG_LEN = 3309;
const X25519_PK_LEN = 32;
const MLKEM768_PK_LEN = 1184;
const MLKEM768_CT_LEN = 1088;
const AES_GCM_KEY_LEN = 32;
const AES_GCM_NONCE_LEN = 12;
const AES_GCM_TAG_LEN = 16;

const PUBLIC_KEY_BYTES_LEN =
  ED25519_PK_LEN + MLDSA65_PK_LEN + X25519_PK_LEN + MLKEM768_PK_LEN; // 3200
const SIGNATURE_BYTES_LEN = ED25519_SIG_LEN + MLDSA65_SIG_LEN; // 3373
const ENCRYPTED_MIN_BYTES_LEN =
  X25519_PK_LEN + MLKEM768_CT_LEN + AES_GCM_NONCE_LEN + AES_GCM_TAG_LEN; // 1148

const KDF_KEY_SALT = textEncoder.encode(
  `${ENVELOPE_NAMESPACE}.${CRYPTO_VERSION}.key-derivation`,
);
const KDF_INFO_ED25519 = textEncoder.encode("ed25519-signing-key");
const KDF_INFO_MLDSA65 = textEncoder.encode("mldsa65-signing-key");
const KDF_INFO_X25519 = textEncoder.encode("x25519-kem-key");
const KDF_INFO_MLKEM768 = textEncoder.encode("mlkem768-kem-key");

const SIGN_DOMAIN_PREFIX = textEncoder.encode(
  `${ENVELOPE_NAMESPACE}.sig.${CRYPTO_VERSION}.${SIGN_ALGORITHM}\0`,
);
const ENC_HEADER_BYTES = textEncoder.encode(
  `${ENVELOPE_NAMESPACE}.enc.${CRYPTO_VERSION}.${ENCRYPT_ALGORITHM}`,
);
const ENC_SALT_DOMAIN = textEncoder.encode(
  `${ENVELOPE_NAMESPACE}.enc.${CRYPTO_VERSION}.${ENCRYPT_ALGORITHM}.salt\0`,
);
const ENC_INFO_DOMAIN = textEncoder.encode(
  `${ENVELOPE_NAMESPACE}.enc.${CRYPTO_VERSION}.${ENCRYPT_ALGORITHM}.info\0`,
);

const concatBytes = (...arrays: Uint8Array[]): Uint8Array => {
  let total = 0;
  for (const arr of arrays) total += arr.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.byteLength;
  }
  return out;
};

const toBufferSource = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
};

const isAllZero = (bytes: Uint8Array): boolean => {
  let acc = 0;
  for (let i = 0; i < bytes.length; i++) {
    acc |= bytes[i];
  }
  return acc === 0;
};

const formatEnvelope = (
  kind: EnvelopeKind,
  algorithm: string,
  payload: Uint8Array,
): string =>
  `${ENVELOPE_NAMESPACE}.${kind}.${CRYPTO_VERSION}.${algorithm}.${
    encodeBase64Url(payload)
  }`;

export const parseEnvelope = (
  encoded: string,
  expectedKind?: EnvelopeKind,
  expectedAlgorithm?: string,
): ParsedEnvelope => {
  if (typeof encoded !== "string") {
    throw new Error("Invalid envelope: expected string");
  }
  const parts = encoded.split(".");
  if (parts.length !== 5) {
    throw new Error("Invalid envelope format");
  }
  const [ns, kind, version, algorithm, b64] = parts;
  if (ns !== ENVELOPE_NAMESPACE) {
    throw new Error(`Unsupported envelope namespace: ${ns}`);
  }
  if (kind !== "sk" && kind !== "pk" && kind !== "sig" && kind !== "enc") {
    throw new Error(`Unsupported envelope kind: ${kind}`);
  }
  if (expectedKind && kind !== expectedKind) {
    throw new Error(
      `Unexpected envelope kind: expected ${expectedKind}, got ${kind}`,
    );
  }
  if (version !== CRYPTO_VERSION) {
    throw new Error(`Unsupported crypto version: ${version}`);
  }
  if (expectedAlgorithm && algorithm !== expectedAlgorithm) {
    throw new Error(
      `Unsupported algorithm: expected ${expectedAlgorithm}, got ${algorithm}`,
    );
  }
  if (!b64) {
    throw new Error("Empty envelope payload");
  }
  const payload = decodeBase64Url(b64);
  if (encodeBase64Url(payload) !== b64) {
    throw new Error("Non-canonical base64url encoding in envelope");
  }
  return { kind, version, algorithm, payload };
};

interface ExpandedKeyPair {
  ed25519: { publicKey: Uint8Array; secretKey: Uint8Array };
  mldsa65: { publicKey: Uint8Array; secretKey: Uint8Array };
  x25519: { publicKey: Uint8Array; secretKey: Uint8Array };
  mlkem768: { publicKey: Uint8Array; secretKey: Uint8Array };
  publicKeyBytes: Uint8Array;
  publicKey: PublicKey;
}

interface ParsedPublicKey {
  ed25519PublicKey: Uint8Array;
  mldsa65PublicKey: Uint8Array;
  x25519PublicKey: Uint8Array;
  mlkem768PublicKey: Uint8Array;
  rawBytes: Uint8Array;
}

const KEY_CACHE_MAX = 16;
const expandedKeyCache = new Map<string, ExpandedKeyPair>();

const expandPrivateKey = (privateKey: PrivateKey): ExpandedKeyPair => {
  const cached = expandedKeyCache.get(privateKey);
  if (cached) {
    // Refresh LRU order
    expandedKeyCache.delete(privateKey);
    expandedKeyCache.set(privateKey, cached);
    return cached;
  }

  const { payload: seed } = parseEnvelope(privateKey, "sk", KEY_SUITE);
  if (seed.byteLength !== SEED_LEN) {
    throw new Error(`Invalid private key seed length: ${seed.byteLength}`);
  }

  const edSeed = hkdf(sha256, seed, KDF_KEY_SALT, KDF_INFO_ED25519, 32);
  const dsaSeed = hkdf(sha256, seed, KDF_KEY_SALT, KDF_INFO_MLDSA65, 32);
  const xSeed = hkdf(sha256, seed, KDF_KEY_SALT, KDF_INFO_X25519, 32);
  const kemSeed = hkdf(sha256, seed, KDF_KEY_SALT, KDF_INFO_MLKEM768, 64);

  const edKeys = ed25519.keygen(edSeed);
  const dsaKeys = ml_dsa65.keygen(dsaSeed);
  const xKeys = x25519.keygen(xSeed);
  const kemKeys = ml_kem768.keygen(kemSeed);

  const publicKeyBytes = concatBytes(
    edKeys.publicKey,
    dsaKeys.publicKey,
    xKeys.publicKey,
    kemKeys.publicKey,
  );
  const publicKey = formatEnvelope("pk", KEY_SUITE, publicKeyBytes);

  const expanded: ExpandedKeyPair = {
    ed25519: edKeys,
    mldsa65: dsaKeys,
    x25519: xKeys,
    mlkem768: kemKeys,
    publicKeyBytes,
    publicKey,
  };

  if (expandedKeyCache.size >= KEY_CACHE_MAX) {
    const oldest = expandedKeyCache.keys().next().value;
    if (oldest !== undefined) expandedKeyCache.delete(oldest);
  }
  expandedKeyCache.set(privateKey, expanded);
  return expanded;
};

const parsePublicKey = (publicKey: PublicKey): ParsedPublicKey => {
  const { payload: rawBytes } = parseEnvelope(publicKey, "pk", KEY_SUITE);
  if (rawBytes.byteLength !== PUBLIC_KEY_BYTES_LEN) {
    throw new Error(`Invalid public key length: ${rawBytes.byteLength}`);
  }
  let offset = 0;
  const ed25519PublicKey = rawBytes.subarray(offset, offset + ED25519_PK_LEN);
  offset += ED25519_PK_LEN;
  const mldsa65PublicKey = rawBytes.subarray(offset, offset + MLDSA65_PK_LEN);
  offset += MLDSA65_PK_LEN;
  const x25519PublicKey = rawBytes.subarray(offset, offset + X25519_PK_LEN);
  offset += X25519_PK_LEN;
  const mlkem768PublicKey = rawBytes.subarray(
    offset,
    offset + MLKEM768_PK_LEN,
  );
  return {
    ed25519PublicKey,
    mldsa65PublicKey,
    x25519PublicKey,
    mlkem768PublicKey,
    rawBytes,
  };
};

const deriveHybridAesKey = (
  mlkemSharedSecret: Uint8Array,
  x25519SharedSecret: Uint8Array,
  ephX25519Pk: Uint8Array,
  recipientX25519Pk: Uint8Array,
  mlkemCipherText: Uint8Array,
  recipientMlkemPk: Uint8Array,
  senderPubBytes: Uint8Array,
  recipientPubBytes: Uint8Array,
): Uint8Array => {
  const ikm = concatBytes(mlkemSharedSecret, x25519SharedSecret);
  const salt = sha256(
    concatBytes(
      ENC_SALT_DOMAIN,
      ephX25519Pk,
      recipientX25519Pk,
      mlkemCipherText,
      recipientMlkemPk,
    ),
  );
  const info = sha256(
    concatBytes(ENC_INFO_DOMAIN, senderPubBytes, recipientPubBytes),
  );
  return hkdf(sha256, ikm, salt, info, AES_GCM_KEY_LEN);
};

const buildEncryptionAad = (
  ephX25519Pk: Uint8Array,
  mlkemCipherText: Uint8Array,
  senderPubBytes: Uint8Array,
  recipientPubBytes: Uint8Array,
): Uint8Array =>
  concatBytes(
    ENC_HEADER_BYTES,
    ephX25519Pk,
    mlkemCipherText,
    sha256(senderPubBytes),
    sha256(recipientPubBytes),
  );

export type PrivateKey = string;
export type PublicKey = string;
export type Signature = string;
export type RandomString = string;
export type EncryptedString = string;

export const generatePrivateKey = (): PrivateKey => {
  const seed = new Uint8Array(SEED_LEN);
  crypto.getRandomValues(seed);
  return formatEnvelope("sk", KEY_SUITE, seed);
};

export const getPublicKey = (privateKey: PrivateKey): PublicKey =>
  expandPrivateKey(privateKey).publicKey;

export const sign = (privateKey: PrivateKey, data: string): Signature => {
  const keys = expandPrivateKey(privateKey);
  const payload = concatBytes(SIGN_DOMAIN_PREFIX, textEncoder.encode(data));
  const edSig = ed25519.sign(payload, keys.ed25519.secretKey);
  const dsaSig = ml_dsa65.sign(payload, keys.mldsa65.secretKey);
  return formatEnvelope("sig", SIGN_ALGORITHM, concatBytes(edSig, dsaSig));
};

export const verify = (
  publicKey: PublicKey,
  signature: Signature,
  data: string,
): boolean => {
  try {
    const parsedPk = parsePublicKey(publicKey);
    const { payload: sigBytes } = parseEnvelope(
      signature,
      "sig",
      SIGN_ALGORITHM,
    );
    if (sigBytes.byteLength !== SIGNATURE_BYTES_LEN) {
      return false;
    }
    const edSig = sigBytes.subarray(0, ED25519_SIG_LEN);
    const dsaSig = sigBytes.subarray(ED25519_SIG_LEN);
    const payload = concatBytes(SIGN_DOMAIN_PREFIX, textEncoder.encode(data));
    const edValid = ed25519.verify(edSig, payload, parsedPk.ed25519PublicKey);
    const dsaValid = ml_dsa65.verify(
      dsaSig,
      payload,
      parsedPk.mldsa65PublicKey,
    );
    return edValid && dsaValid;
  } catch {
    return false;
  }
};

export const randomString = (length: number): RandomString => {
  if (!Number.isInteger(length) || length < 0) {
    throw new Error("length must be a non-negative integer");
  }
  if (length === 0) return "";
  const bytes = new Uint8Array(Math.ceil((length * 3) / 4));
  crypto.getRandomValues(bytes);
  return encodeBase64Url(bytes).slice(0, length);
};

export const encrypt = async (
  senderPrivKey: PrivateKey,
  recipientPubKey: PublicKey,
  text: string,
): Promise<EncryptedString> => {
  const sender = expandPrivateKey(senderPrivKey);
  const recipient = parsePublicKey(recipientPubKey);

  const ephemeralX25519 = x25519.keygen();
  const x25519SharedSecret = x25519.getSharedSecret(
    ephemeralX25519.secretKey,
    recipient.x25519PublicKey,
  );
  if (isAllZero(x25519SharedSecret)) {
    throw new Error("Invalid X25519 shared secret");
  }

  const { cipherText: mlkemCipherText, sharedSecret: mlkemSharedSecret } =
    ml_kem768.encapsulate(recipient.mlkem768PublicKey);

  const aesKeyBytes = deriveHybridAesKey(
    mlkemSharedSecret,
    x25519SharedSecret,
    ephemeralX25519.publicKey,
    recipient.x25519PublicKey,
    mlkemCipherText,
    recipient.mlkem768PublicKey,
    sender.publicKeyBytes,
    recipient.rawBytes,
  );

  const nonce = new Uint8Array(AES_GCM_NONCE_LEN);
  crypto.getRandomValues(nonce);

  const aad = buildEncryptionAad(
    ephemeralX25519.publicKey,
    mlkemCipherText,
    sender.publicKeyBytes,
    recipient.rawBytes,
  );

  const aesKey = await crypto.subtle.importKey(
    "raw",
    toBufferSource(aesKeyBytes),
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );

  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: nonce,
        additionalData: toBufferSource(aad),
        tagLength: AES_GCM_TAG_LEN * 8,
      },
      aesKey,
      toBufferSource(textEncoder.encode(text)),
    ),
  );

  const body = concatBytes(
    ephemeralX25519.publicKey,
    mlkemCipherText,
    nonce,
    ciphertext,
  );
  return formatEnvelope("enc", ENCRYPT_ALGORITHM, body);
};

export const decrypt = async (
  recipientPrivKey: PrivateKey,
  senderPubKey: PublicKey,
  data: EncryptedString,
): Promise<string> => {
  const recipient = expandPrivateKey(recipientPrivKey);
  const sender = parsePublicKey(senderPubKey);

  const { payload: body } = parseEnvelope(data, "enc", ENCRYPT_ALGORITHM);
  if (body.byteLength < ENCRYPTED_MIN_BYTES_LEN) {
    throw new Error("Invalid encrypted payload length");
  }

  let offset = 0;
  const ephX25519Pk = body.subarray(offset, offset + X25519_PK_LEN);
  offset += X25519_PK_LEN;
  const mlkemCipherText = body.subarray(offset, offset + MLKEM768_CT_LEN);
  offset += MLKEM768_CT_LEN;
  const nonce = body.subarray(offset, offset + AES_GCM_NONCE_LEN);
  offset += AES_GCM_NONCE_LEN;
  const ciphertext = body.subarray(offset);

  const x25519SharedSecret = x25519.getSharedSecret(
    recipient.x25519.secretKey,
    ephX25519Pk,
  );
  if (isAllZero(x25519SharedSecret)) {
    throw new Error("Invalid X25519 shared secret");
  }

  const mlkemSharedSecret = ml_kem768.decapsulate(
    mlkemCipherText,
    recipient.mlkem768.secretKey,
  );

  const aesKeyBytes = deriveHybridAesKey(
    mlkemSharedSecret,
    x25519SharedSecret,
    ephX25519Pk,
    recipient.x25519.publicKey,
    mlkemCipherText,
    recipient.mlkem768.publicKey,
    sender.rawBytes,
    recipient.publicKeyBytes,
  );

  const aad = buildEncryptionAad(
    ephX25519Pk,
    mlkemCipherText,
    sender.rawBytes,
    recipient.publicKeyBytes,
  );

  const aesKey = await crypto.subtle.importKey(
    "raw",
    toBufferSource(aesKeyBytes),
    { name: "AES-GCM" },
    false,
    ["decrypt"],
  );

  const plaintext = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: toBufferSource(nonce),
      additionalData: toBufferSource(aad),
      tagLength: AES_GCM_TAG_LEN * 8,
    },
    aesKey,
    toBufferSource(ciphertext),
  );

  return textDecoder.decode(plaintext);
};
