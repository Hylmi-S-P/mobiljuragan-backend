import dns from 'node:dns/promises';
import { isIP } from 'node:net';
import { AppError } from '../response.js';

const HOSTNAME_TERLARANG = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  '169.254.169.254',
]);

function kumpulkanOriginTepercaya(): Set<string> {
  const origins = new Set<string>([
    'http://localhost:20128',
    'http://127.0.0.1:20128',
  ]);

  const envGateway = process.env.NINEROUTER_GATEWAY_URL?.trim();
  if (envGateway) {
    try {
      const parsed = new URL(envGateway);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        origins.add(parsed.origin);
      }
    } catch {
      // Abaikan URL env yang tidak valid
    }
  }

  const allowlist = process.env.AI_GATEWAY_ALLOWED_ORIGINS?.trim();
  if (allowlist) {
    for (const item of allowlist.split(',')) {
      const trimmed = item.trim();
      if (!trimmed) continue;
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          origins.add(parsed.origin);
        }
      } catch {
        // Abaikan entri tidak valid
      }
    }
  }

  return origins;
}

function ipv4KeAngka(ip: string): number | null {
  const bagian = ip.split('.');
  if (bagian.length !== 4) return null;
  let total = 0;
  for (const segmen of bagian) {
    if (!/^\d{1,3}$/.test(segmen)) return null;
    const nilai = Number(segmen);
    if (nilai < 0 || nilai > 255) return null;
    total = (total << 8) | nilai;
  }
  return total >>> 0;
}

function apakahIpv4PrivatAtauCadangan(ip: string): boolean {
  const num = ipv4KeAngka(ip);
  if (num === null) return true;

  const b1 = (num >>> 24) & 0xff;
  const b2 = (num >>> 16) & 0xff;
  const b3 = (num >>> 8) & 0xff;

  if (b1 === 0) return true; // 0.0.0.0/8
  if (b1 === 10) return true; // 10.0.0.0/8
  if (b1 === 100 && b2 >= 64 && b2 <= 127) return true; // 100.64.0.0/10 (CGNAT/Tailscale)
  if (b1 === 127) return true; // 127.0.0.0/8 loopback
  if (b1 === 169 && b2 === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (b1 === 172 && b2 >= 16 && b2 <= 31) return true; // 172.16.0.0/12
  if (b1 === 192 && b2 === 0 && b3 === 0) return true; // 192.0.0.0/24
  if (b1 === 192 && b2 === 0 && b3 === 2) return true; // 192.0.2.0/24
  if (b1 === 192 && b2 === 168) return true; // 192.168.0.0/16
  if (b1 === 198 && (b2 === 18 || b2 === 19)) return true; // 198.18.0.0/15
  if (b1 === 198 && b2 === 51 && b3 === 100) return true; // 198.51.100.0/24
  if (b1 === 203 && b2 === 0 && b3 === 113) return true; // 203.0.113.0/24
  if (b1 >= 224) return true; // multicast & reserved (224.0.0.0/4, 240.0.0.0/4)

  return false;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const tanpaZona = rawIp.trim().split('%')[0].toLowerCase();
  const jenis = isIP(tanpaZona);
  if (jenis === 4) {
    return apakahIpv4PrivatAtauCadangan(tanpaZona);
  }
  if (jenis !== 6) {
    return true;
  }

  // IPv4-mapped IPv6 dalam bentuk dotted (::ffff:127.0.0.1)
  if (tanpaZona.startsWith('::ffff:')) {
    const ekor = tanpaZona.slice(7);
    if (isIP(ekor) === 4) {
      return apakahIpv4PrivatAtauCadangan(ekor);
    }
    const heks = ekor.split(':');
    if (heks.length === 2 && /^[0-9a-f]{1,4}$/.test(heks[0]) && /^[0-9a-f]{1,4}$/.test(heks[1])) {
      const hi = parseInt(heks[0], 16);
      const lo = parseInt(heks[1], 16);
      const v4 = `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
      return apakahIpv4PrivatAtauCadangan(v4);
    }
  }

  if (tanpaZona === '::' || tanpaZona === '::1') return true;
  if (/^0{0,4}(:0{0,4})*:0{0,3}[01]$/.test(tanpaZona)) return true;

  // Ekstrak 16-bit pertama untuk memeriksa ULA (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
  const hextetPertama = tanpaZona.split(':')[0];
  if (hextetPertama) {
    const nilai = parseInt(hextetPertama, 16);
    if (!Number.isNaN(nilai)) {
      if ((nilai & 0xfe00) === 0xfc00) return true; // fc00::/7
      if ((nilai & 0xffc0) === 0xfe80) return true; // fe80::/10
      if ((nilai & 0xff00) === 0xff00) return true; // ff00::/8
    }
  }

  if (tanpaZona.startsWith('64:ff9b:')) return true; // NAT64
  return false;
}

export function isTrustedGatewayOrigin(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return kumpulkanOriginTepercaya().has(parsed.origin);
  } catch {
    return false;
  }
}

/**
 * Memastikan URL gateway/proxy aman dari serangan SSRF sebelum disimpan atau dihubungi.
 *
 * Origin 9Router lokal (`http://localhost:20128`, `http://127.0.0.1:20128`) serta
 * origin yang dikonfigurasi di env tetap diizinkan agar runtime produksi Kiri berjalan normal.
 */
export async function pastikanUrlGatewayAman(rawUrl: string, label: string): Promise<string> {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AppError('INVALID_GATEWAY_URL', `${label} bukan URL yang valid.`, 400);
  }

  if (parsed.username || parsed.password) {
    throw new AppError(
      'INVALID_GATEWAY_URL',
      `${label} tidak boleh memuat kredensial pada URL.`,
      400,
    );
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AppError(
      'INVALID_GATEWAY_URL',
      `${label} harus menggunakan skema https:// (atau origin gateway internal tepercaya).`,
      400,
    );
  }

  if (kumpulkanOriginTepercaya().has(parsed.origin)) {
    return trimmed.replace(/\/+$/, '');
  }

  if (parsed.protocol !== 'https:') {
    throw new AppError(
      'INVALID_GATEWAY_URL',
      `${label} eksternal wajib menggunakan HTTPS.`,
      400,
    );
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (
    !host ||
    HOSTNAME_TERLARANG.has(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new AppError(
      'INVALID_GATEWAY_URL',
      `${label} tidak boleh mengarah ke host internal atau metadata jaringan.`,
      400,
    );
  }

  if (isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new AppError(
        'INVALID_GATEWAY_URL',
        `${label} tidak boleh mengarah ke alamat IP privat atau cadangan.`,
        400,
      );
    }
    return trimmed.replace(/\/+$/, '');
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await dns.lookup(host, { all: true });
  } catch {
    throw new AppError(
      'INVALID_GATEWAY_URL',
      `Host pada ${label} tidak dapat diresolusi.`,
      400,
    );
  }

  if (addresses.length === 0 || addresses.some((entry) => isPrivateOrReservedIp(entry.address))) {
    throw new AppError(
      'INVALID_GATEWAY_URL',
      `${label} meresolusi ke alamat IP privat atau tidak diizinkan.`,
      400,
    );
  }

  return trimmed.replace(/\/+$/, '');
}
