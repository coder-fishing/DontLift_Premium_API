import { createHash, randomUUID } from 'node:crypto';
import { ApiError } from '../domain/apiError.js';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const supportedTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);
const roomIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const filePattern = /^rooms\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/billEvidence\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.(jpg|png|webp)$/i;

function matchesImageType(buffer, contentType) {
  if (contentType === 'image/jpeg') return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (contentType === 'image/png') return buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (contentType === 'image/webp') return buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
  return false;
}

function signParameters(parameters, apiSecret) {
  const serialized = Object.entries(parameters)
    .filter(([, value]) => value != null)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
  return createHash('sha1').update(`${serialized}${apiSecret}`).digest('hex');
}

function parseEvidencePath(roomId, value) {
  if (typeof value !== 'string') return null;
  const match = filePattern.exec(value);
  if (!match || match[1].toLowerCase() !== roomId.toLowerCase()) return null;
  return { path: value, publicId: value.slice(0, value.lastIndexOf('.')), format: match[3].toLowerCase() };
}

function timestampMillis(value) {
  if (value && typeof value.toMillis === 'function') return value.toMillis();
  if (value instanceof Date) return value.getTime();
  return Number.isSafeInteger(value) ? value : null;
}

export function createReceiptEvidenceService(cloudinary, repository, fetchImpl = fetch, clock = Date.now, createId = randomUUID) {
  function configured() {
    if (!cloudinary) throw new ApiError('receipt-evidence-unavailable', 503);
  }

  async function readRoom(roomId) {
    try {
      const room = await repository.getRoom(roomId);
      if (!room) throw new ApiError('not-found', 404);
      return room;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError('unavailable', 503);
    }
  }

  async function hostContext(roomId, uid, requirePremium = true) {
    let user;
    let member;
    let room;
    try {
      [member, room] = await Promise.all([repository.getMember(roomId, uid), repository.getRoom(roomId)]);
      if (requirePremium) user = await repository.getUser(uid);
    } catch {
      throw new ApiError('unavailable', 503);
    }
    if (requirePremium) {
      const expiresAt = timestampMillis(user?.premiumExpiresAt);
      if (expiresAt === null || expiresAt <= clock()) throw new ApiError('premium-required', 403);
    }
    if (!room || room.hostId !== uid || member?.role !== 'HOST' || member.status !== 'ACTIVE') {
      throw new ApiError('host-required', 403);
    }
    if (room.status !== 'COMPLETED' || room.reconciliationStatus !== 'FINALIZED') {
      throw new ApiError('failed-precondition', 409);
    }
    return { room };
  }

  async function uploadAsset(publicId, buffer, contentType) {
    const extension = contentType === 'image/jpeg' ? 'jpg' : contentType === 'image/png' ? 'png' : 'webp';
    const timestamp = Math.floor(clock() / 1000);
    const parameters = { overwrite: 'false', public_id: publicId, timestamp, type: 'private' };
    const form = new FormData();
    form.set('file', new Blob([buffer], { type: contentType }), `receipt.${extension}`);
    for (const [key, value] of Object.entries(parameters)) form.set(key, String(value));
    form.set('api_key', cloudinary.apiKey);
    form.set('signature', signParameters(parameters, cloudinary.apiSecret));

    let response;
    try {
      response = await fetchImpl(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudinary.cloudName)}/image/upload`, {
        method: 'POST', body: form, signal: AbortSignal.timeout(45_000),
      });
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new ApiError('receipt-evidence-timeout', 504);
      throw new ApiError('receipt-evidence-unavailable', 503);
    }
    const result = await response.json().catch(() => null);
    if (!response.ok || result?.public_id !== publicId || result?.format !== extension) {
      throw new ApiError('receipt-evidence-upload-failed', 502);
    }
  }

  return {
    async upload({ uid, roomId, buffer, contentType }) {
      configured();
      if (typeof roomId !== 'string' || !roomIdPattern.test(roomId)) throw new ApiError('invalid-argument', 400);
      if (!supportedTypes.has(contentType) || !Buffer.isBuffer(buffer) || buffer.length === 0) throw new ApiError('invalid-image', 415);
      if (buffer.length > MAX_IMAGE_BYTES) throw new ApiError('image-too-large', 413);
      if (!matchesImageType(buffer, contentType)) throw new ApiError('invalid-image', 415);
      await hostContext(roomId, uid);

      const extension = contentType === 'image/jpeg' ? 'jpg' : contentType === 'image/png' ? 'png' : 'webp';
      const path = `rooms/${roomId}/billEvidence/${createId()}.${extension}`;
      await uploadAsset(path.slice(0, path.lastIndexOf('.')), buffer, contentType);
      return { path };
    },

    async getViewUrl({ uid, roomId, path }) {
      configured();
      if (typeof roomId !== 'string' || !roomIdPattern.test(roomId)) throw new ApiError('invalid-argument', 400);
      const evidence = parseEvidencePath(roomId, path);
      if (!evidence) throw new ApiError('invalid-argument', 400);
      const room = await readRoom(roomId);
      if (room.status !== 'COMPLETED' || room.reconciliationStatus !== 'FINALIZED'
        || room.calculationVersion !== 1 || typeof room.billRequestId !== 'string'
        || room.receiptEvidencePath !== evidence.path) throw new ApiError('not-found', 404);

      let member;
      try { member = await repository.getMember(roomId, uid); }
      catch { throw new ApiError('unavailable', 503); }
      if (!member || !['ACTIVE', 'EARLY_EXIT'].includes(member.status)) throw new ApiError('not-found', 404);

      const timestamp = Math.floor(clock() / 1000);
      const expiresAt = timestamp + 5 * 60;
      const parameters = { expires_at: expiresAt, format: evidence.format,
        public_id: evidence.publicId, timestamp, type: 'private' };
      const signature = signParameters(parameters, cloudinary.apiSecret);
      const url = new URL(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudinary.cloudName)}/image/download`);
      for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, String(value));
      url.searchParams.set('api_key', cloudinary.apiKey);
      url.searchParams.set('signature', signature);
      return { url: url.toString(), expiresAtUtcMs: expiresAt * 1000 };
    },

    async deleteUnpublished({ uid, roomId, path }) {
      configured();
      if (typeof roomId !== 'string' || !roomIdPattern.test(roomId)) throw new ApiError('invalid-argument', 400);
      const evidence = parseEvidencePath(roomId, path);
      if (!evidence) throw new ApiError('invalid-argument', 400);
      const { room } = await hostContext(roomId, uid, false);
      if (room.receiptEvidencePath === evidence.path) throw new ApiError('failed-precondition', 409);

      const timestamp = Math.floor(clock() / 1000);
      const parameters = { invalidate: 'true', public_id: evidence.publicId, timestamp, type: 'private' };
      const form = new FormData();
      for (const [key, value] of Object.entries(parameters)) form.set(key, String(value));
      form.set('api_key', cloudinary.apiKey);
      form.set('signature', signParameters(parameters, cloudinary.apiSecret));
      let response;
      try {
        response = await fetchImpl(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudinary.cloudName)}/image/destroy`, {
          method: 'POST', body: form, signal: AbortSignal.timeout(20_000),
        });
      } catch {
        throw new ApiError('receipt-evidence-unavailable', 503);
      }
      const result = await response.json().catch(() => null);
      if (!response.ok || !['ok', 'not found'].includes(result?.result)) throw new ApiError('receipt-evidence-delete-failed', 502);
      return { removed: true };
    },
  };
}
