import type {
  GtfsRtFeedMessage,
  GtfsRtVehicleEntity,
  MatchedBus,
} from "./types.ts";

export interface GtfsRtOptions {
  /** 是否只导出在线路上的运营车辆，默认 false（导出所有校内车辆） */
  onlyOnRoute?: boolean;
  /** Feed 时间戳（Unix 秒），默认取当前时间 */
  timestampSec?: number;
  /**
   * 共线段歧义态下，是否在合法的 vehicle.label 自由文本中附带候选线路提示
   * （如 "NXD3 (1号线/2号线)"），默认 true。
   * 不会填充非法 trip.route_id，100% 保持 GTFS-RT 2.0 规范兼容。
   */
  annotateAmbiguousLabel?: boolean;
}

/**
 * 将第二层 liner 拟合后的车辆数据导出为标准 GTFS-Realtime (VehiclePositions) JSON。
 * - 唯一确定线路时：完整输出 trip.route_id / stop_id / current_stop_sequence / current_status。
 * - 共线段歧义态时：省略 optional 的 trip（不伪造假 route_id），若共站则仍保留 stop_id 与 current_status，
 *   并可选通过 vehicle.label 合法展示 "NXD3 (1号线/2号线)"。
 */
export function buildGtfsRtVehiclePositions(
  matched: readonly MatchedBus[],
  options: GtfsRtOptions = {},
): GtfsRtFeedMessage {
  const onlyOnRoute = options.onlyOnRoute ?? false;
  const annotateAmbiguousLabel = options.annotateAmbiguousLabel ?? true;
  const nowSec = options.timestampSec ?? Math.floor(Date.now() / 1000);

  const entities: GtfsRtVehicleEntity[] = [];

  for (const m of matched) {
    if (!m.inCampus) continue;
    if (onlyOnRoute && !m.onRoute) continue;

    const observedSec = Math.floor(Date.parse(m.bus.observedAt) / 1000) || nowSec;
    const label =
      annotateAmbiguousLabel && m.isAmbiguous && m.displayRouteName
        ? `${m.bus.label} (${m.displayRouteName})`
        : m.bus.label;

    const entity: GtfsRtVehicleEntity = {
      id: `vehicle-${m.bus.id}`,
      vehicle: {
        vehicle: {
          id: m.bus.id,
          label,
        },
        position: {
          latitude: m.bus.wgs84.lat,
          longitude: m.bus.wgs84.lng,
          ...(m.bus.headingDeg !== null ? { bearing: m.bus.headingDeg } : {}),
          speed: m.bus.speedMs,
        },
        timestamp: observedSec,
      },
    };

    if (m.onRoute) {
      if (!m.isAmbiguous && m.routeId) {
        // 唯一确定线路：完整填 trip + stop_sequence
        entity.vehicle.trip = {
          route_id: m.routeId,
          ...(m.direction !== "unknown"
            ? { direction_id: m.direction === "forward" ? 0 : 1 }
            : {}),
          schedule_relationship: "UNSCHEDULED",
        };
        const targetStop =
          m.stopStatus === "STOPPED_AT"
            ? m.candidateRoutes[0]?.nearestStop
            : m.nextStop ?? m.candidateRoutes[0]?.nearestStop;
        if (targetStop) {
          entity.vehicle.stop_id = targetStop.id;
          entity.vehicle.current_stop_sequence = targetStop.sequence;
        }
        if (m.stopStatus) {
          entity.vehicle.current_status = m.stopStatus;
        }
      } else {
        // 共线段歧义态：不填 trip，仅在各候选线路共站时安全填 stop_id 与 current_status
        const targetStop =
          m.stopStatus === "STOPPED_AT" ? m.nearestStop : m.nextStop;
        if (targetStop) {
          entity.vehicle.stop_id = targetStop.id;
        }
        if (m.stopStatus) {
          entity.vehicle.current_status = m.stopStatus;
        }
      }
    }

    entities.push(entity);
  }

  return {
    header: {
      gtfs_realtime_version: "2.0",
      incrementality: "FULL_DATASET",
      timestamp: nowSec,
    },
    entity: entities,
  };
}
