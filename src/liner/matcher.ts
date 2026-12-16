import {
  bearingDegrees,
  convertCrs,
  distanceMeters,
  pixelToWgs84,
  roundCoord,
} from "../converter/coords.ts";
import type {
  GeoJsonFeature,
  GeoJsonFeatureCollection,
  LngLat,
  NormalizedBus,
  XbMapConfig,
} from "../converter/types.ts";
import type {
  CampusBoundingBox,
  GeofenceCircle,
  GtfsStopStatus,
  MatchedBus,
  NetworkRoute,
  NetworkStop,
  OperationalStatus,
  RawStopPoint,
  RouteDirection,
  RouteGeoJsonOptions,
  RouteMatchCandidate,
  RouteStop,
  TransitNetwork,
  VehicleTrackState,
} from "./types.ts";

const DEG2RAD = Math.PI / 180;

interface ProjectionResult {
  snapped: LngLat;
  offRouteMeters: number;
  distanceAlongMeters: number;
  segmentBearingDeg: number;
}

function projectPointToPolyline(
  point: LngLat,
  shape: readonly LngLat[],
  cumDist: readonly number[],
): ProjectionResult {
  const cosLat = Math.cos(point.lat * DEG2RAD);
  const mPerDegLat = 111320;
  const mPerDegLng = 111320 * cosLat;

  let bestDistSq = Infinity;
  let bestSnapped: LngLat = shape[0];
  let bestAlong = 0;
  let bestBearing = 0;

  for (let i = 0; i < shape.length - 1; i++) {
    const a = shape[i];
    const b = shape[i + 1];

    const ax = (a.lng - point.lng) * mPerDegLng;
    const ay = (a.lat - point.lat) * mPerDegLat;
    const bx = (b.lng - point.lng) * mPerDegLng;
    const by = (b.lat - point.lat) * mPerDegLat;

    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;

    let t = 0;
    if (lenSq > 1e-9) {
      t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq));
    }

    const px = ax + t * dx;
    const py = ay + t * dy;
    const distSq = px * px + py * py;

    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      bestSnapped = {
        lng: a.lng + t * (b.lng - a.lng),
        lat: a.lat + t * (b.lat - a.lat),
      };
      const segLen = cumDist[i + 1] - cumDist[i];
      bestAlong = cumDist[i] + t * segLen;
      bestBearing = bearingDegrees(a, b);
    }
  }

  return {
    snapped: {
      lng: roundCoord(bestSnapped.lng, 6),
      lat: roundCoord(bestSnapped.lat, 6),
    },
    offRouteMeters: Math.round(Math.sqrt(bestDistSq) * 10) / 10,
    distanceAlongMeters: Math.round(bestAlong * 10) / 10,
    segmentBearingDeg: Math.round(bestBearing * 10) / 10,
  };
}

function findCampus(
  p: LngLat,
  regions: readonly CampusBoundingBox[],
): string | null {
  for (const r of regions) {
    if (
      p.lat >= r.minLat &&
      p.lat <= r.maxLat &&
      p.lng >= r.minLng &&
      p.lng <= r.maxLng
    ) {
      return r.name ?? "campus";
    }
  }
  return null;
}

function findDepot(
  p: LngLat,
  depots: readonly GeofenceCircle[],
): string | null {
  for (const d of depots) {
    if (distanceMeters(p, { lng: d.lng, lat: d.lat }) <= d.radiusMeters) {
      return d.name;
    }
  }
  return null;
}

function angleDiffDeg(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

export interface RouteInput {
  id: string;
  shortName: string;
  longName: string;
  shape: LngLat[];
  /** 引用的站点 ID 列表；若省略则自动把所有站点按投影排序挂到该线路 */
  stopIds?: string[];
  bidirectional?: boolean;
}

export interface NetworkInput {
  agencyId?: string;
  agencyName?: string;
  agencyUrl?: string;
  timezone?: string;
  stops: NetworkStop[];
  routes: RouteInput[];
  campusRegions?: CampusBoundingBox[];
  depots?: GeofenceCircle[];
}

export interface CreateNetworkOptions {
  /** 可选传入 map.json，自动继承其中的校区范围 (geo) 与默认 agencyUrl */
  mapConfig?: XbMapConfig;
}

/**
 * 通用多线路路网构建器（支持多条线路共用同一个物理站点 stop.id）
 */
export function createTransitNetwork(
  input: NetworkInput,
  options: CreateNetworkOptions = {},
): TransitNetwork {
  const stopMap = new Map<string, NetworkStop>();
  for (const s of input.stops) {
    stopMap.set(s.id, {
      id: s.id,
      name: s.name,
      wgs84: { lng: roundCoord(s.wgs84.lng, 6), lat: roundCoord(s.wgs84.lat, 6) },
    });
  }

  const routes: NetworkRoute[] = input.routes.map((r) => {
    const shape = r.shape.map((pt) => ({
      lng: roundCoord(pt.lng, 6),
      lat: roundCoord(pt.lat, 6),
    }));
    const cumDistMeters: number[] = [0];
    for (let i = 1; i < shape.length; i++) {
      cumDistMeters.push(
        cumDistMeters[i - 1] + distanceMeters(shape[i - 1], shape[i]),
      );
    }
    const totalLengthMeters = cumDistMeters[cumDistMeters.length - 1] ?? 0;
    const isLoop =
      shape.length >= 3 && distanceMeters(shape[0], shape[shape.length - 1]) < 10;

    const targetStops: NetworkStop[] = r.stopIds
      ? r.stopIds
          .map((id) => stopMap.get(id))
          .filter((s): s is NetworkStop => s !== undefined)
      : [...stopMap.values()];

    const projected = targetStops.map((s) => {
      const proj = projectPointToPolyline(s.wgs84, shape, cumDistMeters);
      return {
        ...s,
        distanceAlongRouteMeters: proj.distanceAlongMeters,
        offsetMeters: proj.offRouteMeters,
      };
    });

    if (!r.stopIds) {
      projected.sort(
        (a, b) => a.distanceAlongRouteMeters - b.distanceAlongRouteMeters,
      );
    }

    const stops: RouteStop[] = projected.map((s, idx) => ({
      ...s,
      sequence: idx + 1,
    }));

    return {
      id: r.id,
      shortName: r.shortName,
      longName: r.longName,
      isLoop,
      bidirectional: r.bidirectional ?? true,
      shape,
      cumDistMeters,
      totalLengthMeters: Math.round(totalLengthMeters * 10) / 10,
      stops,
    };
  });

  const inheritedRegions: CampusBoundingBox[] =
    options.mapConfig?.geo.map(({ name, minLat, maxLat, minLng, maxLng }) => ({
      ...(name ? { name } : {}),
      minLat,
      maxLat,
      minLng,
      maxLng,
    })) ?? [];

  const fallbackAgencyUrl = options.mapConfig?.baseUrl
    ? `${options.mapConfig.baseUrl.replace(/\/+$/, "")}/`
    : "";

  return {
    agencyId: input.agencyId ?? "campus-transit",
    agencyName: input.agencyName ?? "Campus Transit",
    agencyUrl: input.agencyUrl ?? fallbackAgencyUrl,
    timezone: input.timezone ?? "Asia/Shanghai",
    stops: [...stopMap.values()],
    routes,
    campusRegions: input.campusRegions?.length ? input.campusRegions : inheritedRegions,
    depots: input.depots ?? [],
  };
}

/**
 * 辅助函数：将原始像素站点列表（如 sortcode=010013）转为标准 WGS-84 NetworkStop[]
 */
export function convertRawStops(
  stopsRaw: readonly RawStopPoint[],
  config: XbMapConfig,
): NetworkStop[] {
  return stopsRaw.map((s) => {
    const { wgs84 } = pixelToWgs84(s.x, s.y, { config, flipY: false });
    return {
      id: s.id,
      name: s.name,
      wgs84: { lng: roundCoord(wgs84.lng, 6), lat: roundCoord(wgs84.lat, 6) },
    };
  });
}

function deltaAlong(from: number, to: number, route: NetworkRoute): number {
  let d = to - from;
  if (route.isLoop && route.totalLengthMeters > 0) {
    const L = route.totalLengthMeters;
    if (d > L / 2) d -= L;
    if (d < -L / 2) d += L;
  }
  return d;
}

function updateTrack(
  tracks: Map<string, VehicleTrackState> | undefined,
  bus: NormalizedBus,
  inDepot: boolean,
  maxTrackPoints: number,
): VehicleTrackState {
  const ts = Date.parse(bus.observedAt) || Date.now();
  let track = tracks?.get(bus.id);
  if (!track) {
    track = {
      vehicleId: bus.id,
      points: [],
      lockedRouteId: null,
      lockedDirection: "unknown",
      consecutiveOffLockCount: 0,
      dwellStartMs: null,
    };
    tracks?.set(bus.id, track);
  }

  // 进车场停放时重置线路锁定（应对自由调度）
  if (inDepot) {
    if (track.dwellStartMs === null) track.dwellStartMs = ts;
    track.lockedRouteId = null;
    track.lockedDirection = "unknown";
    track.consecutiveOffLockCount = 0;
    track.points = [{ wgs84: bus.wgs84, timestampMs: ts, headingDeg: bus.headingDeg }];
    return track;
  } else {
    track.dwellStartMs = null;
  }

  const last = track.points[track.points.length - 1];
  if (!last || distanceMeters(last.wgs84, bus.wgs84) >= 3) {
    track.points.push({
      wgs84: bus.wgs84,
      timestampMs: ts,
      headingDeg: bus.headingDeg,
    });
    if (track.points.length > maxTrackPoints) {
      track.points.splice(0, track.points.length - maxTrackPoints);
    }
  }
  return track;
}

function evaluateRouteCandidate(
  bus: NormalizedBus,
  route: NetworkRoute,
  track: VehicleTrackState,
  prevCandidate: RouteMatchCandidate | undefined,
  options: {
    maxOffRoute: number;
    arrivalRadius: number;
    incomingRadius: number;
    cruiseKmh: number;
    stickinessBonus: number;
  },
): RouteMatchCandidate {
  const { maxOffRoute, arrivalRadius, incomingRadius, cruiseKmh, stickinessBonus } =
    options;
  const L = route.totalLengthMeters;

  const proj = projectPointToPolyline(bus.wgs84, route.shape, route.cumDistMeters);
  const snappedConv = convertCrs(proj.snapped, bus.crs);
  const snappedPosition = {
    lng: roundCoord(snappedConv.lng, 6),
    lat: roundCoord(snappedConv.lat, 6),
  };

  // 1. 当前点贴合分 (0 - 1)
  const currFit = Math.max(0, 1 - proj.offRouteMeters / maxOffRoute);

  // 2. 轨迹窗口贴合分与沿线里程单调性
  let windowFit = currFit;
  let direction: RouteDirection = prevCandidate?.direction ?? "unknown";
  let directionScore = 0.5;

  if (track.points.length >= 2) {
    const projs = track.points.map((pt) =>
      projectPointToPolyline(pt.wgs84, route.shape, route.cumDistMeters),
    );
    const avgOff =
      projs.reduce((sum, p) => sum + p.offRouteMeters, 0) / projs.length;
    const maxOff = Math.max(...projs.map((p) => p.offRouteMeters));
    // 平均偏离 + 最大偏离惩罚（一旦轨迹经过另一条线的独占段，maxOff 骤增）
    const effectiveOff = avgOff * 0.6 + maxOff * 0.4;
    windowFit = Math.max(0, 1 - effectiveOff / maxOffRoute);

    let forwardSum = 0;
    let reverseSum = 0;
    for (let i = 1; i < projs.length; i++) {
      const d = deltaAlong(
        projs[i - 1].distanceAlongMeters,
        projs[i].distanceAlongMeters,
        route,
      );
      if (d > 2) forwardSum += d;
      else if (d < -2) reverseSum += -d;
    }

    const totalDelta = forwardSum + reverseSum;
    if (totalDelta >= 5) {
      const dominant = Math.max(forwardSum, reverseSum);
      const monotonicity = dominant / totalDelta; // 1.0 表示完全单调
      direction = forwardSum >= reverseSum ? "forward" : "reverse";
      directionScore = monotonicity;
      if (direction === "reverse" && route.bidirectional === false) {
        directionScore = 0.05;
      }
    }
  } else if (prevCandidate) {
    const d = deltaAlong(
      prevCandidate.distanceAlongRouteMeters,
      proj.distanceAlongMeters,
      route,
    );
    if (Math.abs(d) >= 5) {
      direction = d > 0 ? "forward" : "reverse";
      directionScore =
        direction === "reverse" && route.bidirectional === false ? 0.1 : 0.85;
    }
  }

  if (direction === "unknown" && bus.headingDeg !== null) {
    const diff = angleDiffDeg(bus.headingDeg, proj.segmentBearingDeg);
    if (diff <= 75) {
      direction = "forward";
      directionScore = 0.85;
    } else if (diff >= 105) {
      direction = "reverse";
      directionScore = route.bidirectional === false ? 0.1 : 0.85;
    }
  }

  let score = currFit * 0.45 + windowFit * 0.35 + directionScore * 0.2;
  if (
    track.lockedRouteId === route.id &&
    proj.offRouteMeters <= maxOffRoute
  ) {
    score = Math.min(1, score + stickinessBonus);
  }
  score = Math.round(score * 1000) / 1000;

  // 站点推算
  let nearestStop: RouteStop | null = null;
  let minStopDist = Infinity;
  for (const s of route.stops) {
    const d = distanceMeters(bus.wgs84, s.wgs84);
    if (d < minStopDist) {
      minStopDist = d;
      nearestStop = s;
    }
  }
  const distanceToNearestStopMeters =
    nearestStop !== null ? Math.round(minStopDist * 10) / 10 : null;

  let nextStop: RouteStop | null = null;
  let distanceToNextStopMeters: number | null = null;
  let etaSeconds: number | null = null;
  let stopStatus: GtfsStopStatus | null = null;

  if (proj.offRouteMeters <= maxOffRoute && route.stops.length > 0) {
    const effectiveDir = direction === "reverse" ? "reverse" : "forward";
    const along = proj.distanceAlongMeters;
    let bestForwardDist = Infinity;

    for (const s of route.stops) {
      let d =
        effectiveDir === "forward"
          ? s.distanceAlongRouteMeters - along
          : along - s.distanceAlongRouteMeters;
      if (route.isLoop && L > 0) {
        d = ((d % L) + L) % L;
        if (d < 10) d += L;
      }
      if (d >= 10 && d < bestForwardDist) {
        bestForwardDist = d;
        nextStop = s;
      }
    }

    if (nextStop && Number.isFinite(bestForwardDist)) {
      distanceToNextStopMeters = Math.round(bestForwardDist * 10) / 10;
      const effSpeedMs = (bus.speedKmh >= 3 ? bus.speedKmh : cruiseKmh) / 3.6;
      etaSeconds = Math.round(bestForwardDist / effSpeedMs);
    }

    if (
      distanceToNearestStopMeters !== null &&
      distanceToNearestStopMeters <= arrivalRadius &&
      bus.speedKmh < 5
    ) {
      stopStatus = "STOPPED_AT";
    } else if (
      distanceToNextStopMeters !== null &&
      distanceToNextStopMeters <= incomingRadius
    ) {
      stopStatus = "INCOMING_AT";
    } else {
      stopStatus = "IN_TRANSIT_TO";
    }
  }

  return {
    routeId: route.id,
    shortName: route.shortName,
    score,
    direction,
    snappedPosition,
    snappedWgs84: proj.snapped,
    offRouteMeters: proj.offRouteMeters,
    distanceAlongRouteMeters: proj.distanceAlongMeters,
    progress: L > 0 ? Math.round((proj.distanceAlongMeters / L) * 10000) / 10000 : 0,
    nearestStop,
    distanceToNearestStopMeters,
    nextStop,
    distanceToNextStopMeters,
    etaSeconds,
    stopStatus,
  };
}

export interface MatchNetworkOptions {
  /** 路网定义（必填，由调用方传入真实的多线路与站点配置） */
  network: TransitNetwork;
  /** 是否保留校外车辆，默认 false */
  includeOutOfCampus?: boolean;
  /** 跨帧轨迹窗口与锁定状态表（传入同一个 Map 即可启用轨迹匹配与迟滞锁定） */
  tracks?: Map<string, VehicleTrackState>;
  /** 上一帧拟合结果（无 tracks 时的轻量降级方向推算） */
  previous?: readonly MatchedBus[];
  /** 判定车辆在环线上的最大垂直偏离（米），默认 60 */
  maxOffRouteMeters?: number;
  /** 判定 STOPPED_AT 到站停靠的距离阈值（米），默认 35 */
  stopArrivalRadiusMeters?: number;
  /** 判定 INCOMING_AT 即将到站的距离阈值（米），默认 80 */
  incomingRadiusMeters?: number;
  /** 估算 ETA 的默认巡航速度 (km/h)，默认 15 */
  defaultCruiseSpeedKmh?: number;
  /** 多线路得分差小于该阈值视为共线段歧义，默认 0.12 */
  ambiguityMargin?: number;
  /** 锁定线路的粘性加分，默认 0.12 */
  stickinessBonus?: number;
  /** 轨迹窗口最大保留点数，默认 12 */
  maxTrackPoints?: number;
  /** 连续偏离锁定线路多少帧后解除锁定，默认 2 */
  unlockAfterOffFrames?: number;
}

/**
 * 第二层核心函数（多线路版）：
 * 完成校区/车场围栏判定、多线路轨迹窗口打分、共线段歧义合并（如 "1号线/2号线"）与站点/ETA 推算。
 */
export function matchBusesToNetwork(
  buses: readonly NormalizedBus[],
  options: MatchNetworkOptions,
): MatchedBus[] {
  const network = options.network;
  const includeOutOfCampus = options.includeOutOfCampus ?? false;
  const maxOffRoute = options.maxOffRouteMeters ?? 60;
  const arrivalRadius = options.stopArrivalRadiusMeters ?? 35;
  const incomingRadius = options.incomingRadiusMeters ?? 80;
  const cruiseKmh = options.defaultCruiseSpeedKmh ?? 15;
  const ambiguityMargin = options.ambiguityMargin ?? 0.12;
  const stickinessBonus = options.stickinessBonus ?? 0.12;
  const maxTrackPoints = options.maxTrackPoints ?? 12;
  const unlockAfterOffFrames = options.unlockAfterOffFrames ?? 2;

  const prevMap = new Map<string, MatchedBus>();
  if (options.previous) {
    for (const m of options.previous) {
      prevMap.set(m.bus.id, m);
    }
  }

  const matched: MatchedBus[] = [];

  for (const bus of buses) {
    const campus = findCampus(bus.wgs84, network.campusRegions);
    const inCampus = campus !== null;
    if (!inCampus && !includeOutOfCampus) continue;

    const depotName = inCampus ? findDepot(bus.wgs84, network.depots) : null;
    const inDepot = depotName !== null;

    const track = updateTrack(options.tracks, bus, inDepot, maxTrackPoints);
    const prevBus = prevMap.get(bus.id);

    // 全局站点池找最近物理站点
    let globalNearestStop: NetworkStop | null = null;
    let globalMinStopDist = Infinity;
    for (const s of network.stops) {
      const d = distanceMeters(bus.wgs84, s.wgs84);
      if (d < globalMinStopDist) {
        globalMinStopDist = d;
        globalNearestStop = s;
      }
    }

    // 对每条线路打分
    const allEvaluated: RouteMatchCandidate[] = network.routes.map((route) => {
      const prevCand = prevBus?.candidateRoutes.find(
        (c) => c.routeId === route.id,
      );
      return evaluateRouteCandidate(bus, route, track, prevCand, {
        maxOffRoute,
        arrivalRadius,
        incomingRadius,
        cruiseKmh,
        stickinessBonus,
      });
    });

    // 筛选在容差范围内的候选线路并按得分降序排列
    const validCandidates =
      inCampus && !inDepot
        ? allEvaluated
            .filter((c) => c.offRouteMeters <= maxOffRoute)
            .sort((a, b) => b.score - a.score)
        : [];

    const onRoute = validCandidates.length > 0;

    // 迟滞解锁检查：若当前锁定线路不在有效候选中，累计偏离帧数，达到阈值则解锁并截断旧轨迹
    if (track.lockedRouteId) {
      const lockedInValid = validCandidates.some(
        (c) => c.routeId === track.lockedRouteId,
      );
      if (!lockedInValid) {
        track.consecutiveOffLockCount += 1;
        if (track.consecutiveOffLockCount >= unlockAfterOffFrames) {
          track.lockedRouteId = null;
          track.lockedDirection = "unknown";
          track.consecutiveOffLockCount = 0;
          // 只保留最近 2 个点以便快速重新匹配新线路
          if (track.points.length > 2) {
            track.points = track.points.slice(-2);
          }
        }
      } else {
        track.consecutiveOffLockCount = 0;
      }
    }

    let routeId: string | null = null;
    let displayRouteName: string | null = null;
    let isAmbiguous = false;
    let routeConfidence = 0;
    let primary: RouteMatchCandidate | null = null;
    let nextStop: RouteStop | null = null;
    let distanceToNextStopMeters: number | null = null;
    let etaSeconds: number | null = null;
    let stopStatus: GtfsStopStatus | null = null;

    if (onRoute) {
      const top = validCandidates[0];
      primary = top;

      if (validCandidates.length === 1) {
        routeId = top.routeId;
        displayRouteName = top.shortName;
        isAmbiguous = false;
        routeConfidence = Math.min(1, Math.max(0.7, top.score));
        if (track.points.length >= 2) {
          track.lockedRouteId = top.routeId;
          track.lockedDirection = top.direction;
        }
        nextStop = top.nextStop;
        distanceToNextStopMeters = top.distanceToNextStopMeters;
        etaSeconds = top.etaSeconds;
        stopStatus = top.stopStatus;
      } else {
        const second = validCandidates[1];
        if (top.score - second.score >= ambiguityMargin) {
          // 明确胜出
          routeId = top.routeId;
          displayRouteName = top.shortName;
          isAmbiguous = false;
          routeConfidence = Math.round(Math.min(1, top.score) * 100) / 100;
          if (track.points.length >= 2) {
            track.lockedRouteId = top.routeId;
            track.lockedDirection = top.direction;
          }
          nextStop = top.nextStop;
          distanceToNextStopMeters = top.distanceToNextStopMeters;
          etaSeconds = top.etaSeconds;
          stopStatus = top.stopStatus;
        } else {
          // 共线段歧义态：拼接所有并列高分候选线路名（如 "1号线/2号线"）
          const tied = validCandidates.filter(
            (c) => top.score - c.score < ambiguityMargin,
          );
          isAmbiguous = true;
          routeId = null;
          displayRouteName = tied.map((c) => c.shortName).join("/");
          routeConfidence = Math.round((1 / tied.length) * 100) / 100;

          // 如果所有并列候选的下一站相同（共线段共站），仍然给出确定下一站
          const firstNextId = tied[0].nextStop?.id ?? null;
          const allSameNext =
            firstNextId !== null &&
            tied.every((c) => c.nextStop?.id === firstNextId);
          if (allSameNext) {
            nextStop = tied[0].nextStop;
            distanceToNextStopMeters = tied[0].distanceToNextStopMeters;
            etaSeconds = tied[0].etaSeconds;
          }

          // 若所有并列候选的到站状态一致（如在共用站停靠 STOPPED_AT），保留状态
          const firstStatus = tied[0].stopStatus;
          if (tied.every((c) => c.stopStatus === firstStatus)) {
            stopStatus = firstStatus;
          }
        }
      }
    }

    let operationalStatus: OperationalStatus;
    if (!inCampus) {
      operationalStatus = "out_of_campus";
    } else if (bus.motionStatus === "stale_suspected") {
      operationalStatus = "stale_suspected";
    } else if (inDepot) {
      operationalStatus = "parked";
    } else if (onRoute) {
      operationalStatus = "in_service";
    } else {
      operationalStatus = "off_route";
    }

    matched.push({
      bus,
      inCampus,
      campus,
      inDepot,
      depotName,
      onRoute,
      operationalStatus,
      routeId,
      displayRouteName,
      isAmbiguous,
      routeConfidence,
      candidateRoutes: validCandidates,
      snappedPosition: primary?.snappedPosition ?? null,
      snappedWgs84: primary?.snappedWgs84 ?? null,
      offRouteMeters: primary?.offRouteMeters ?? null,
      distanceAlongRouteMeters: primary?.distanceAlongRouteMeters ?? null,
      progress: primary?.progress ?? null,
      direction: primary?.direction ?? "unknown",
      nearestStop: primary?.nearestStop ?? globalNearestStop,
      distanceToNearestStopMeters:
        primary?.distanceToNearestStopMeters ??
        (globalNearestStop ? Math.round(globalMinStopDist * 10) / 10 : null),
      nextStop,
      distanceToNextStopMeters,
      etaSeconds,
      stopStatus,
    });
  }

  return matched;
}

/**
 * 将整个多线路路网（所有线路折线 + 去重站点）导出为 GeoJSON
 */
export function networkToGeoJson(
  network: TransitNetwork,
  options: RouteGeoJsonOptions = {},
): GeoJsonFeatureCollection {
  const crs = options.crs ?? "wgs84";

  const routeFeatures: GeoJsonFeature[] = network.routes.map((route) => ({
    type: "Feature",
    id: route.id,
    geometry: {
      type: "LineString",
      coordinates: route.shape.map((p) => {
        const c = convertCrs(p, crs);
        return [roundCoord(c.lng, 6), roundCoord(c.lat, 6)] as [number, number];
      }),
    },
    properties: {
      kind: "route",
      id: route.id,
      shortName: route.shortName,
      longName: route.longName,
      totalLengthMeters: route.totalLengthMeters,
      isLoop: route.isLoop,
      crs,
    },
  }));

  const stopFeatures: GeoJsonFeature[] = network.stops.map((s) => {
    const c = convertCrs(s.wgs84, crs);
    const servedRoutes = network.routes
      .filter((r) => r.stops.some((rs) => rs.id === s.id))
      .map((r) => r.shortName);
    return {
      type: "Feature",
      id: s.id,
      geometry: {
        type: "Point",
        coordinates: [roundCoord(c.lng, 6), roundCoord(c.lat, 6)] as [number, number],
      },
      properties: {
        kind: "stop",
        id: s.id,
        name: s.name,
        routes: servedRoutes,
        crs,
      },
    };
  });

  return {
    type: "FeatureCollection",
    features: [...routeFeatures, ...stopFeatures],
  };
}
