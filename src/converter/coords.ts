import type { CRS, GeoAffineRegion, LngLat, XbMapConfig } from "./types.ts";

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const WGS84_A = 6378137.0;
const WGS84_E2 = 0.00669437999014;
const GCJ_A = 6378245.0;
const GCJ_EE = 0.00669342162296594323;

function invertAffine(x: number, y: number, g: GeoAffineRegion): LngLat {
  const det = g.a1 * g.b2 - g.b1 * g.a2;
  const dx = x - g.c1;
  const dy = y - g.c2;
  const lat = (dx * g.b2 - g.b1 * dy) / det;
  const lng = (g.a1 * dy - g.a2 * dx) / det;
  return { lng, lat };
}

function isInRegion(p: LngLat, g: GeoAffineRegion): boolean {
  return (
    p.lat >= g.minLat &&
    p.lat <= g.maxLat &&
    p.lng >= g.minLng &&
    p.lng <= g.maxLng
  );
}

/**
 * 将画布像素坐标转换为 WGS-84 经纬度。
 * @param flipY 对 /schoolbus/positions 必须传 true（其 Y 轴原点在左上，需 mapHeight - y）
 */
export function pixelToWgs84(
  x: number,
  y: number,
  options: { config: XbMapConfig; flipY?: boolean },
): { wgs84: LngLat; affineRegion: string | null } {
  const cfg = options.config;
  const py = options.flipY ? cfg.mapHeight - y : y;

  for (const g of cfg.geo) {
    const p = invertAffine(x, py, g);
    if (isInRegion(p, g)) {
      return { wgs84: p, affineRegion: g.name ?? null };
    }
  }

  // 不在任何仿射有效区域内时，仍使用主区域矩阵反算近似 WGS-84 坐标
  const fallback = invertAffine(x, py, cfg.geo[0]);
  return { wgs84: fallback, affineRegion: null };
}

/**
 * 将 WGS-84 经纬度转换为画布像素坐标。
 */
export function wgs84ToPixel(
  lng: number,
  lat: number,
  options: { config: XbMapConfig; flipY?: boolean },
): { x: number; y: number } | null {
  const cfg = options.config;
  for (const g of cfg.geo) {
    if (isInRegion({ lng, lat }, g)) {
      const x = lat * g.a1 + lng * g.b1 + g.c1;
      const py = lat * g.a2 + lng * g.b2 + g.c2;
      return { x, y: options.flipY ? cfg.mapHeight - py : py };
    }
  }
  return null;
}

/**
 * WGS-84 椭球面两点距离（米）
 */
export function distanceMeters(a: LngLat, b: LngLat): number {
  const meanLat = ((a.lat + b.lat) / 2) * DEG2RAD;
  const sinLat = Math.sin(meanLat);
  const w = Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
  const dNorth = ((b.lat - a.lat) * DEG2RAD * WGS84_A * (1 - WGS84_E2)) / (w * w * w);
  const dEast = ((b.lng - a.lng) * DEG2RAD * WGS84_A * Math.cos(meanLat)) / w;
  return Math.hypot(dNorth, dEast);
}

/**
 * 计算从 a 指向 b 的正北顺时针方位角 (0 - 360°)
 */
export function bearingDegrees(a: LngLat, b: LngLat): number {
  const lat1 = a.lat * DEG2RAD;
  const lat2 = b.lat * DEG2RAD;
  const dLng = (b.lng - a.lng) * DEG2RAD;
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return (Math.atan2(y, x) * RAD2DEG + 360) % 360;
}

function outOfChina(lng: number, lat: number): boolean {
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

function transformLat(x: number, y: number): number {
  let ret =
    -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(y * Math.PI) + 40.0 * Math.sin((y / 3.0) * Math.PI)) * 2.0) / 3.0;
  ret += ((160.0 * Math.sin((y / 12.0) * Math.PI) + 320 * Math.sin((y * Math.PI) / 30.0)) * 2.0) / 3.0;
  return ret;
}

function transformLng(x: number, y: number): number {
  let ret =
    300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(x * Math.PI) + 40.0 * Math.sin((x / 3.0) * Math.PI)) * 2.0) / 3.0;
  ret += ((150.0 * Math.sin((x / 12.0) * Math.PI) + 300.0 * Math.sin((x / 30.0) * Math.PI)) * 2.0) / 3.0;
  return ret;
}

export function wgs84ToGcj02(p: LngLat): LngLat {
  if (outOfChina(p.lng, p.lat)) return { ...p };
  let dLat = transformLat(p.lng - 105.0, p.lat - 35.0);
  let dLng = transformLng(p.lng - 105.0, p.lat - 35.0);
  const radLat = (p.lat / 180.0) * Math.PI;
  let magic = Math.sin(radLat);
  magic = 1 - GCJ_EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / (((GCJ_A * (1 - GCJ_EE)) / (magic * sqrtMagic)) * Math.PI);
  dLng = (dLng * 180.0) / ((GCJ_A / sqrtMagic) * Math.cos(radLat) * Math.PI);
  return { lng: p.lng + dLng, lat: p.lat + dLat };
}

export function gcj02ToBd09(p: LngLat): LngLat {
  const xPi = (Math.PI * 3000.0) / 180.0;
  const z = Math.hypot(p.lng, p.lat) + 0.00002 * Math.sin(p.lat * xPi);
  const theta = Math.atan2(p.lat, p.lng) + 0.000003 * Math.cos(p.lng * xPi);
  return {
    lng: z * Math.cos(theta) + 0.0065,
    lat: z * Math.sin(theta) + 0.006,
  };
}

export function convertCrs(wgs84: LngLat, crs: CRS): LngLat {
  if (crs === "wgs84") return { ...wgs84 };
  const gcj = wgs84ToGcj02(wgs84);
  if (crs === "gcj02") return gcj;
  return gcj02ToBd09(gcj);
}

export function roundCoord(v: number, digits = 6): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}
