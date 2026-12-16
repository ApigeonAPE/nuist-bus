import {
  bearingDegrees,
  convertCrs,
  distanceMeters,
  pixelToWgs84,
  roundCoord,
} from "./coords.ts";
import type {
  BusMotionStatus,
  CRS,
  NormalizedBus,
  RawBusPosition,
  XbMapConfig,
} from "./types.ts";

export interface ConvertOptions {
  /** 地图仿射配置（必填，由外部从 config/*.map.json 加载） */
  config: XbMapConfig;
  /** 输出坐标系，默认 wgs84 */
  crs?: CRS;
  /** 上一帧标准定位快照，用于推算航向和识别离线缓存车 */
  previous?: readonly NormalizedBus[];
  /** 观测时间，默认当前时间 */
  observedAt?: Date | string;
  /** 位移超过该距离（米）才更新航向，默认 5 米 */
  minHeadingMoveMeters?: number;
}

/**
 * 第一层核心函数：纯坐标转换 + 运动学信号清洗。
 * 不做校区/车场围栏假设，也不静默丢弃任何有效坐标点。
 */
export function convertPositions(
  rawList: readonly RawBusPosition[],
  options: ConvertOptions,
): NormalizedBus[] {
  const crs = options.crs ?? "wgs84";
  const config = options.config;
  const minMove = options.minHeadingMoveMeters ?? 5;
  const observedAt =
    typeof options.observedAt === "string"
      ? options.observedAt
      : (options.observedAt ?? new Date()).toISOString();

  const prevMap = new Map<string, NormalizedBus>();
  if (options.previous) {
    for (const b of options.previous) {
      prevMap.set(b.id, b);
    }
  }

  const results: NormalizedBus[] = [];

  for (const raw of rawList) {
    const x = Number(raw.x);
    const y = Number(raw.y);
    const speedKmh = Math.max(0, Number(raw.speed) || 0);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;

    const { wgs84: rawWgs, affineRegion } = pixelToWgs84(x, y, {
      config,
      flipY: true,
    });

    const wgs84 = {
      lng: roundCoord(rawWgs.lng, 6),
      lat: roundCoord(rawWgs.lat, 6),
    };
    const converted = convertCrs(rawWgs, crs);
    const position = {
      lng: roundCoord(converted.lng, 6),
      lat: roundCoord(converted.lat, 6),
    };

    const prev = prevMap.get(String(raw.id));
    let headingDeg: number | null = prev?.headingDeg ?? null;
    let movedMeters: number | null = null;

    if (prev) {
      movedMeters = distanceMeters(prev.wgs84, rawWgs);
      if (movedMeters >= minMove) {
        headingDeg = Math.round(bearingDegrees(prev.wgs84, rawWgs) * 10) / 10;
      }
    }

    let motionStatus: BusMotionStatus;
    if (movedMeters !== null && movedMeters < 1 && speedKmh > 0) {
      // 两帧完全未移动却报告非零车速（如离线终端缓存的最后一条非零速度记录）
      motionStatus = "stale_suspected";
    } else if (speedKmh > 0 || (movedMeters !== null && movedMeters >= minMove)) {
      motionStatus = "moving";
    } else {
      motionStatus = "stopped";
    }

    results.push({
      id: String(raw.id),
      label: String(raw.name).trim(),
      wgs84,
      position,
      crs,
      speedKmh,
      speedMs: Math.round((speedKmh / 3.6) * 100) / 100,
      headingDeg,
      affineRegion,
      motionStatus,
      observedAt,
      rawPixel: { x, y },
    });
  }

  return results;
}
