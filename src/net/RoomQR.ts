import QRCode from 'qrcode';
import { ROOM_CODE_ALPHABET, ROOM_CODE_LENGTH } from '../shared/constants';
import type { RoomCode } from '../shared/types';

const CODE_RE = new RegExp(`^[${ROOM_CODE_ALPHABET}]{${ROOM_CODE_LENGTH}}$`);

function normaliseRoomCode(value: string | null | undefined): RoomCode | null {
  const code = (value ?? '').trim().toUpperCase();
  return CODE_RE.test(code) ? code : null;
}

/** Generate a projector-friendly four-character room code. */
export function generateRoomCode(): RoomCode {
  let code = '';
  for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
    code += ROOM_CODE_ALPHABET[Math.floor(Math.random() * ROOM_CODE_ALPHABET.length)];
  }
  return code;
}

/** Read and validate the room query parameter in the current browser URL. */
export function getRoomCodeFromUrl(): RoomCode | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  const roomValue = [...params.entries()].find(([key]) => key.toLowerCase() === 'room')?.[1];
  return normaliseRoomCode(roomValue);
}

/** Build a shareable URL without carrying over unrelated query parameters. */
export function buildJoinUrl(roomCode: RoomCode): string {
  const code = normaliseRoomCode(roomCode);
  if (!code) throw new Error('Invalid room code');
  if (typeof window === 'undefined') return `?room=${encodeURIComponent(code)}`;
  return `${window.location.origin}${window.location.pathname}?room=${encodeURIComponent(code)}`;
}

/** Render the join URL as a high-contrast PNG data URL. */
export async function renderRoomQrDataUrl(roomCode: RoomCode, size = 512): Promise<string> {
  const url = buildJoinUrl(roomCode);
  const dimension = Math.max(128, Math.min(2048, Math.round(size)));
  return QRCode.toDataURL(url, {
    type: 'image/png',
    width: dimension,
    margin: 2,
    color: { dark: '#000000', light: '#FFFFFF' },
    errorCorrectionLevel: 'H',
  });
}

/** Update only the room parameter without navigating or reloading. */
export function updateUrlRoomParam(roomCode: RoomCode | null): void {
  if (typeof window === 'undefined' || typeof window.history?.replaceState !== 'function') return;
  const url = new URL(window.location.href);
  for (const key of [...url.searchParams.keys()]) if (key.toLowerCase() === 'room') url.searchParams.delete(key);
  const normalised = normaliseRoomCode(roomCode);
  if (normalised) url.searchParams.set('room', normalised);
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
}
