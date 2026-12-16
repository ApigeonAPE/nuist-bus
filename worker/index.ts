import defaultMapConfig from "../config/map.json" with { type: "json" };
import { busesToGeoJson, convertPositions } from "../src/converter/index.ts";
import type {
  CRS,
  NormalizedBus,
  RawBusPosition,
  XbMapConfig,
} from "../src/converter/index.ts";
import {
  buildGtfsRtVehiclePositions,
  buildGtfsStatic,
  createTransitNetwork,
  matchBusesToNetwork,
  networkToGeoJson,
} from "../src/liner/index.ts";
import type {
  MatchedBus,
  NetworkInput,
  TransitNetwork,
  VehicleTrackState,
} from "../src/liner/index.ts";

export interface WorkerEnv {
  UPSTREAM_POSITIONS_URL?: string;
  CACHE_TTL_MS?: string;
  /** 可选：通过环境变量覆盖底图仿射配置 JSON */
  MAP_CONFIG_JSON?: string;
  /** 可选：通过环境变量注入 JSON 格式的 NetworkInput 路网定义 */
  NETWORK_JSON?: string;
}

export interface WorkerOptions {
  /** 显式注入底图仿射配置（默认读取 config/map.json） */
  mapConfig?: XbMapConfig;
  /** 显式注入多线路路网定义，启用 liner / GTFS / GTFS-RT 端点 */
  network?: TransitNetwork;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

interface CachedState {
  fetchedAt: number;
  raw: RawBusPosition[];
  prevWgs84: NormalizedBus[];
  prevMatched: MatchedBus[];
  currWgs84: NormalizedBus[];
  currMatched: MatchedBus[];
}

function parseCrs(value: string | null): CRS {
  if (value === "gcj02" || value === "bd09") return value;
  return "wgs84";
}

function jsonResponse(body: unknown, status = 200, maxAgeSec = 2): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": `public, max-age=${maxAgeSec}`,
    },
  });
}

function textResponse(body: string, contentType: string, maxAgeSec = 3600): Response {
  return new Response(body, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": contentType,
      "Cache-Control": `public, max-age=${maxAgeSec}`,
    },
  });
}

function resolveMapConfig(
  options: WorkerOptions,
  env: WorkerEnv,
): XbMapConfig {
  if (options.mapConfig) return options.mapConfig;
  if (env.MAP_CONFIG_JSON) {
    return JSON.parse(env.MAP_CONFIG_JSON) as XbMapConfig;
  }
  return defaultMapConfig as XbMapConfig;
}

function resolveNetwork(
  options: WorkerOptions,
  env: WorkerEnv,
  mapConfig: XbMapConfig,
): TransitNetwork | null {
  if (options.network) return options.network;
  if (env.NETWORK_JSON) {
    const parsed = JSON.parse(env.NETWORK_JSON) as NetworkInput;
    return createTransitNetwork(parsed, { mapConfig });
  }
  return null;
}

export function createWorkerHandler(options: WorkerOptions = {}) {
  let state: CachedState | null = null;
  const tracks = new Map<string, VehicleTrackState>();

  async function fetchLatestState(
    env: WorkerEnv,
    mapConfig: XbMapConfig,
    network: TransitNetwork | null,
  ): Promise<CachedState> {
    const ttlMs = Math.max(500, Number(env.CACHE_TTL_MS) || 2000);
    const now = Date.now();

    if (state && now - state.fetchedAt < ttlMs) {
      return state;
    }

    const baseOrigin = (mapConfig.baseUrl ?? "https://map.nuist.edu.cn").replace(/\/+$/, "");
    const positionsPath = mapConfig.positionsPath ?? "/schoolbus/positions";
    const upstreamUrl = env.UPSTREAM_POSITIONS_URL ?? `${baseOrigin}${positionsPath}`;
    const resp = await fetch(`${upstreamUrl}?_=${now}`, {
      headers: {
        Referer: `${baseOrigin}/`,
        "User-Agent": "nuist-bus-worker/0.1",
      },
    });

    if (!resp.ok) {
      throw new Error(`Upstream error: ${resp.status} ${resp.statusText}`);
    }

    const raw = (await resp.json()) as RawBusPosition[];
    const observedAt = new Date(now).toISOString();

    const prevWgs84 = state?.currWgs84 ?? [];
    const prevMatched = state?.currMatched ?? [];

    const currWgs84 = convertPositions(raw, {
      config: mapConfig,
      crs: "wgs84",
      previous: prevWgs84,
      observedAt,
    });
    const currMatched = network
      ? matchBusesToNetwork(currWgs84, {
          network,
          includeOutOfCampus: true,
          tracks,
          previous: prevMatched,
        })
      : [];

    state = {
      fetchedAt: now,
      raw,
      prevWgs84,
      prevMatched,
      currWgs84,
      currMatched,
    };
    return state;
  }

  return async function handleRequest(
    request: Request,
    env: WorkerEnv = {},
  ): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (request.method !== "GET") {
      return jsonResponse({ error: "Method Not Allowed" }, 405, 0);
    }

    const url = new URL(request.url);
    const path = url.pathname;
    const crs = parseCrs(url.searchParams.get("crs"));
    const includeOutOfCampus = url.searchParams.get("includeOutOfCampus") === "true";
    const mapConfig = resolveMapConfig(options, env);
    const network = resolveNetwork(options, env, mapConfig);

    if (path === "/" || path === "/api") {
      return jsonResponse(
        {
          name: "nuist-bus-api",
          linerConfigured: network !== null,
          endpoints: {
            buses: "/api/buses?crs=wgs84|gcj02|bd09",
            busesGeoJson: "/api/buses.geojson?crs=wgs84|gcj02|bd09&includeNetwork=false",
            matched: "/api/matched?crs=wgs84|gcj02|bd09&includeOutOfCampus=false",
            networkGeoJson: "/api/network.geojson?crs=wgs84|gcj02|bd09",
            gtfsRtVehiclePositions: "/api/gtfs-rt/vehicle-positions.json?onlyOnRoute=false",
            gtfsStaticIndex: "/api/gtfs/static",
            gtfsStaticFiles: "/api/gtfs/{agency.txt|routes.txt|stops.txt|shapes.txt}",
          },
        },
        200,
        60,
      );
    }

    const requireNetwork = (): Response | null => {
      if (!network) {
        return jsonResponse(
          {
            error: "TransitNetwork not configured",
            hint: "Pass a TransitNetwork to createWorkerHandler({ network }) or set env.NETWORK_JSON to enable liner/GTFS endpoints.",
          },
          501,
          0,
        );
      }
      return null;
    };

    if (path === "/api/network.geojson") {
      const err = requireNetwork();
      if (err) return err;
      return textResponse(
        JSON.stringify(networkToGeoJson(network!, { crs })),
        "application/geo+json; charset=utf-8",
        3600,
      );
    }

    if (path === "/api/gtfs/static") {
      const err = requireNetwork();
      if (err) return err;
      return jsonResponse(buildGtfsStatic(network!), 200, 3600);
    }

    if (path.startsWith("/api/gtfs/")) {
      const err = requireNetwork();
      if (err) return err;
      const file = path.slice("/api/gtfs/".length);
      const gtfs = buildGtfsStatic(network!);
      if (file in gtfs) {
        return textResponse(
          gtfs[file as keyof typeof gtfs],
          "text/csv; charset=utf-8",
          3600,
        );
      }
      return jsonResponse({ error: "GTFS file not found" }, 404, 0);
    }

    try {
      const latest = await fetchLatestState(env, mapConfig, network);

      const buses = convertPositions(latest.raw, {
        config: mapConfig,
        crs,
        previous: latest.prevWgs84,
        observedAt: new Date(latest.fetchedAt).toISOString(),
      });

      if (path === "/api/buses") {
        return jsonResponse({
          observedAt: new Date(latest.fetchedAt).toISOString(),
          crs,
          count: buses.length,
          buses,
        });
      }

      if (path === "/api/buses.geojson") {
        const busFc = busesToGeoJson(buses);
        const includeNetwork = url.searchParams.get("includeNetwork") === "true";
        if (includeNetwork && network) {
          const netFc = networkToGeoJson(network, { crs });
          return textResponse(
            JSON.stringify({
              type: "FeatureCollection",
              features: [...netFc.features, ...busFc.features],
            }),
            "application/geo+json; charset=utf-8",
            2,
          );
        }
        return textResponse(
          JSON.stringify(busFc),
          "application/geo+json; charset=utf-8",
          2,
        );
      }

      if (path === "/api/matched") {
        const err = requireNetwork();
        if (err) return err;
        const matched = matchBusesToNetwork(buses, {
          network: network!,
          includeOutOfCampus,
          previous: latest.prevMatched,
        });
        return jsonResponse({
          observedAt: new Date(latest.fetchedAt).toISOString(),
          crs,
          count: matched.length,
          buses: matched,
        });
      }

      if (path === "/api/gtfs-rt/vehicle-positions.json") {
        const err = requireNetwork();
        if (err) return err;
        const onlyOnRoute = url.searchParams.get("onlyOnRoute") === "true";
        const feed = buildGtfsRtVehiclePositions(latest.currMatched, {
          onlyOnRoute,
          timestampSec: Math.floor(latest.fetchedAt / 1000),
        });
        return jsonResponse(feed, 200, 2);
      }

      return jsonResponse({ error: "Not Found" }, 404, 0);
    } catch (err) {
      return jsonResponse(
        { error: "Upstream fetch failed", detail: String(err) },
        502,
        0,
      );
    }
  };
}

export const handleRequest = createWorkerHandler();

export default {
  fetch: handleRequest,
};
