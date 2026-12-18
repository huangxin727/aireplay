import crypto from 'node:crypto';

const PKCS7_BLOCK_SIZE = 32;

/**
 * 计算网易七鱼 OpenAPI 请求及实时推送校验的 checksum。
 * 规则：
 *   md5 = MD5(rawJsonBody).toLowerCase()
 *   checksum = SHA1(appSecret + md5 + time).toLowerCase()
 *   (当 checksumAlgorithm = 1 时使用 SHA-256)
 */
export function computeOpenApiChecksum(
  appSecret: string,
  rawJsonBody: string,
  timeSeconds: number | string,
  checksumAlgorithm: 0 | 1 = 0,
): string {
  const bodyMd5 = crypto.createHash('md5').update(rawJsonBody, 'utf8').digest('hex').toLowerCase();
  const algo = checksumAlgorithm === 1 ? 'sha256' : 'sha1';
  return crypto
    .createHash(algo)
    .update(`${appSecret}${bodyMd5}${timeSeconds}`, 'utf8')
    .digest('hex')
    .toLowerCase();
}

/**
 * 官方 SHA1Util.getSHA1(appkey, timestamp, nonce, echostrDecode)：
 * 将 4 个参数按字典序排序后拼接，再做 SHA-1（小写十六进制）。
 */
export function verifyWebhookUrlSignature(params: {
  tokenOrAppKey: string;
  time: string;
  nonce: string;
  echostr: string;
  checksum: string;
}): boolean {
  const parts = [params.tokenOrAppKey, params.time, params.nonce, params.echostr].sort();
  const sortedHash = crypto.createHash('sha1').update(parts.join(''), 'utf8').digest('hex').toLowerCase();
  return sortedHash === params.checksum.toLowerCase();
}

/**
 * 校验普通实时消息推送的 checksum（SHA1/SHA-256(appSecret + md5(rawBody) + time)）。
 */
export function verifyWebhookBodyChecksum(
  appSecret: string,
  rawBody: string,
  time: string,
  checksum: string,
  checksumAlgorithm: 0 | 1 = 0,
): boolean {
  if (!time || !checksum) return false;
  const expected = computeOpenApiChecksum(appSecret, rawBody, time, checksumAlgorithm);
  return expected === checksum.toLowerCase();
}

function deriveAesKeyAndIv(secret: string): { key: Buffer; iv: Buffer; algorithm: string } {
  const raw = Buffer.from(secret, 'utf8');
  let key: Buffer;
  let algorithm: string;

  if (raw.length >= 32) {
    key = raw.subarray(0, 32);
    algorithm = 'aes-256-cbc';
  } else if (raw.length >= 24) {
    key = raw.subarray(0, 24);
    algorithm = 'aes-192-cbc';
  } else if (raw.length >= 16) {
    key = raw.subarray(0, 16);
    algorithm = 'aes-128-cbc';
  } else {
    key = Buffer.alloc(16, 0);
    raw.copy(key);
    algorithm = 'aes-128-cbc';
  }

  const iv = key.subarray(0, 16);
  return { key, iv, algorithm };
}

/**
 * 官方 PKCS7Encoder.decode：按 32 字节块去除补位字符（1~32）。
 */
function pkcs7Decode32(decrypted: Buffer): Buffer {
  if (decrypted.length === 0) return decrypted;
  const pad = decrypted[decrypted.length - 1];
  if (pad < 1 || pad > PKCS7_BLOCK_SIZE || pad > decrypted.length) {
    return decrypted;
  }
  return decrypted.subarray(0, decrypted.length - pad);
}

/**
 * 官方 PKCS7Encoder.encode：按 32 字节块补位。
 */
function pkcs7Encode32(data: Buffer): Buffer {
  let amountToPad = PKCS7_BLOCK_SIZE - (data.length % PKCS7_BLOCK_SIZE);
  if (amountToPad === 0) {
    amountToPad = PKCS7_BLOCK_SIZE;
  }
  const padBuf = Buffer.alloc(amountToPad, amountToPad);
  return Buffer.concat([data, padBuf]);
}

/**
 * 严格对齐官方 Java 示例的 echostr 解密实现：
 * 1. URLDecode（若包含 % 编码）
 * 2. Base64.getUrlDecoder().decode(text) -> Node `base64url`
 * 3. AES-CBC 无自动补位解密（IV = secret 前 16 字节）
 * 4. 32 字节块 PKCS7Encoder.decode 去除补位
 * 5. 分离 16 字节随机前缀 + 4 字节大端网络序长度 + 明文内容
 */
export function decryptQiyuEchostr(echostr: string, secret: string): string {
  const normalized = echostr.includes('%') ? decodeURIComponent(echostr) : echostr;
  const cipherBuffer = Buffer.from(normalized, 'base64url');
  const { key, iv, algorithm } = deriveAesKeyAndIv(secret);

  const decipher = crypto.createDecipheriv(algorithm, key, iv);
  decipher.setAutoPadding(false);
  const original = Buffer.concat([decipher.update(cipherBuffer), decipher.final()]);

  const unpadded = pkcs7Decode32(original);

  if (unpadded.length >= 20) {
    const msgLen = unpadded.readUInt32BE(16);
    if (msgLen > 0 && 20 + msgLen <= unpadded.length) {
      return unpadded.subarray(20, 20 + msgLen).toString('utf8');
    }
  }

  return unpadded.toString('utf8');
}

/**
 * 辅助函数：按七鱼官方格式构造加密后的 echostr（用于单元测试）。
 */
export function encryptQiyuEchostrForTest(plaintext: string, secret: string, appKey = 'test_app_key'): string {
  const random16 = crypto.randomBytes(16);
  const msgBuf = Buffer.from(plaintext, 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(msgBuf.length, 0);
  const appKeyBuf = Buffer.from(appKey, 'utf8');

  const packed = pkcs7Encode32(Buffer.concat([random16, lenBuf, msgBuf, appKeyBuf]));
  const { key, iv, algorithm } = deriveAesKeyAndIv(secret);
  const cipher = crypto.createCipheriv(algorithm, key, iv);
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(packed), cipher.final()]);
  return encrypted.toString('base64url');
}
