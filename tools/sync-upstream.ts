/**
 * 从官网（如 https://map.nuist.edu.cn）自动同步：
 *   1. config/map.json     — 解析首页 window.XB_CFG（baseUrl、mapHeight、各校区仿射矩阵）
 *   2. config/network.json — 更新 campusRegions（仅经纬度边界框，不含仿射系数）；
 *                            新建文件或显式传入 --sync-stops 时拉取官网站点转为 WGS-84。
 *
 * 用法：
 *   npm run sync
 *   node tools/sync-upstream.ts --url https://map.nuist.edu.cn
 *   node tools/sync-upstream.ts --only map
 *   node tools/sync-upstream.ts --only network --sync-stops
 */
import fs from "node:fs";
import path from "node:path";
import type { GeoAffineRegion, XbMapConfig } from "../src/converter/index.ts";
import { convertRawStops } from "../src/liner/index.ts";
import type {
  CampusBoundingBox,
  NetworkInput,
  NetworkStop,
  RawStopPoint,
} from "../src/liner/index.ts";

interface UpstreamXbCfg {
  school?: { name?: string };
  mapHeight: number;
  campuses?: { name?: string }[];
  geo?: GeoAffineRegion[];
}

interface UpstreamPoi {
  id: string | number;
  title: string;
  x: number;
  y: number;
}

function getArg(flag: string, fallback: string): string {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const baseUrl = getArg("--url", "https://map.nuist.edu.cn").replace(/\/+$/, "");
const mapPath = path.resolve(getArg("--map", "config/map.json"));
const networkPath = path.resolve(getArg("--network", "config/network.json"));
const only = getArg("--only", "all"); // all | map | network
const forceSyncStops = process.argv.includes("--sync-stops");
const replaceStops = process.argv.includes("--replace-stops");

const HEADERS = {
  Referer: `${baseUrl}/`,
  "User-Agent": "nuist-bus-sync/0.1",
};

function extractXbCfg(html: string): UpstreamXbCfg {
  const marker = "window.XB_CFG=";
  const start = html.indexOf(marker);
  if (start === -1) throw new Error("Could not find window.XB_CFG in homepage HTML");
  const jsonStart = html.indexOf("{", start + marker.length);
  if (jsonStart === -1) throw new Error("Malformed window.XB_CFG in homepage HTML");

  let depth = 0;
  let inString = false;
  let escaped = false;
  let jsonEnd = -1;

  for (let i = jsonStart; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        jsonEnd = i + 1;
        break;
      }
    }
  }

  if (jsonEnd === -1) throw new Error("Unclosed JSON object in window.XB_CFG");
  return JSON.parse(html.slice(jsonStart, jsonEnd)) as UpstreamXbCfg;
}

function toCampusBounds(geo: readonly GeoAffineRegion[]): CampusBoundingBox[] {
  return geo.map(({ name, minLat, maxLat, minLng, maxLng }) => ({
    ...(name ? { name } : {}),
    minLat,
    maxLat,
    minLng,
    maxLng,
  }));
}

async function syncMapConfig(): Promise<{ mapConfig: XbMapConfig; schoolName?: string }> {
  const resp = await fetch(`${baseUrl}/`, { headers: HEADERS });
  if (!resp.ok) {
    throw new Error(`Failed to fetch homepage (${resp.status} ${resp.statusText})`);
  }
  const html = await resp.text();
  const cfg = extractXbCfg(html);

  if (!Array.isArray(cfg.geo) || cfg.geo.length === 0) {
    throw new Error("window.XB_CFG.geo is empty");
  }

  const geo: GeoAffineRegion[] = cfg.geo.map((g, i) => ({
    name: cfg.campuses?.[i]?.name ?? g.name ?? `campus-${i + 1}`,
    minLat: g.minLat,
    maxLat: g.maxLat,
    minLng: g.minLng,
    maxLng: g.maxLng,
    a1: g.a1,
    b1: g.b1,
    c1: g.c1,
    a2: g.a2,
    b2: g.b2,
    c2: g.c2,
  }));

  const mapConfig: XbMapConfig = {
    baseUrl,
    mapHeight: cfg.mapHeight,
    geo,
  };

  fs.mkdirSync(path.dirname(mapPath), { recursive: true });
  fs.writeFileSync(mapPath, JSON.stringify(mapConfig, null, 2) + "\n", "utf-8");
  console.log(
    `[map] Synced ${cfg.school?.name ?? baseUrl} (${geo.length} regions, height=${mapConfig.mapHeight}) -> ${mapPath}`,
  );
  return { mapConfig, schoolName: cfg.school?.name };
}

function mergeStops(
  existing: readonly NetworkStop[],
  upstream: readonly NetworkStop[],
): NetworkStop[] {
  if (replaceStops || existing.length === 0) return [...upstream];
  const upstreamById = new Map(upstream.map((s) => [s.id, s]));
  const result: NetworkStop[] = [...upstream];
  const seen = new Set(upstream.map((s) => s.id));
  for (const s of existing) {
    if (!seen.has(s.id) && !upstreamById.has(s.id)) result.push(s);
  }
  return result;
}

async function syncNetworkConfig(
  mapConfig: XbMapConfig,
  schoolName?: string,
): Promise<void> {
  const exists = fs.existsSync(networkPath);
  const existing: Partial<NetworkInput> = exists
    ? (JSON.parse(fs.readFileSync(networkPath, "utf-8")) as Partial<NetworkInput>)
    : {};

  const shouldFetchStops = !exists || (existing.stops?.length ?? 0) === 0 || forceSyncStops || replaceStops;
  let stops: NetworkStop[] = existing.stops ?? [];

  if (shouldFetchStops) {
    const origin = (mapConfig.baseUrl ?? baseUrl).replace(/\/+$/, "");
    const stopsPath = mapConfig.stopsPath ?? "/japi/get_poi_by_sort_xq?sortcode=010013";
    const resp = await fetch(`${origin}${stopsPath}`, { headers: HEADERS });
    if (!resp.ok) {
      throw new Error(`Failed to fetch stops (${resp.status} ${resp.statusText})`);
    }
    const rawPois = (await resp.json()) as UpstreamPoi[];
    const rawStops: RawStopPoint[] = rawPois.map((p) => ({
      id: String(p.id),
      name: String(p.title).trim(),
      x: Number(p.x),
      y: Number(p.y),
    }));
    const upstreamStops = convertRawStops(rawStops, mapConfig);
    stops = mergeStops(existing.stops ?? [], upstreamStops);
  }

  const network: NetworkInput = {
    agencyId: existing.agencyId ?? "campus-transit",
    agencyName: existing.agencyName ?? `${schoolName ?? "校园"}公交`,
    agencyUrl: existing.agencyUrl ?? `${(mapConfig.baseUrl ?? baseUrl).replace(/\/+$/, "")}/`,
    timezone: existing.timezone ?? "Asia/Shanghai",
    stops,
    routes: existing.routes ?? [],
    ...(existing.campusRegions?.length ? { campusRegions: existing.campusRegions } : {}),
    depots: existing.depots ?? [],
  };

  fs.mkdirSync(path.dirname(networkPath), { recursive: true });
  fs.writeFileSync(networkPath, JSON.stringify(network, null, 2) + "\n", "utf-8");
  console.log(
    `[network] stops=${network.stops.length}` +
      (shouldFetchStops ? " (synced upstream)" : " (kept local)") +
      `, routes=${network.routes.length} -> ${networkPath}`,
  );
}

let mapConfig: XbMapConfig;
let schoolName: string | undefined;

if (only === "all" || only === "map") {
  const res = await syncMapConfig();
  mapConfig = res.mapConfig;
  schoolName = res.schoolName;
} else if (only === "network") {
  if (!fs.existsSync(mapPath)) {
    throw new Error(`map.json not found at ${mapPath}. Run without --only first.`);
  }
  mapConfig = JSON.parse(fs.readFileSync(mapPath, "utf-8")) as XbMapConfig;
} else {
  throw new Error(`Invalid --only value "${only}". Use "all", "map", or "network".`);
}

if (only === "all" || only === "network") {
  await syncNetworkConfig(mapConfig, schoolName);
}
