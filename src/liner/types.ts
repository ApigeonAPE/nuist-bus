import type { CRS, LngLat, NormalizedBus } from "../converter/types.ts";

export interface CampusBoundingBox {
  name?: string;
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}

export interface GeofenceCircle {
  name: string;
  lng: number;
  lat: number;
  radiusMeters: number;
}

export interface RawStopPoint {
  id: string;
  name: string;
  x: number;
  y: number;
}

export type RouteDirection = "forward" | "reverse" | "unknown";

/**
 * 第二层运营语义状态（结合校区范围、车场、路网偏离与运动学状态）
 */
export type OperationalStatus =
  | "in_service"
  | "parked"
  | "off_route"
  | "stale_suspected"
  | "out_of_campus";

/**
 * 对齐 GTFS-RT VehicleStopStatus 枚举
 */
export type GtfsStopStatus = "INCOMING_AT" | "STOPPED_AT" | "IN_TRANSIT_TO";

/**
 * 独立站点池中的物理站台（多条线路可共用同一个 stop.id）
 */
export interface NetworkStop {
  id: string;
  name: string;
  wgs84: LngLat;
}

/**
 * 某条线路上的站点投影信息
 */
export interface RouteStop extends NetworkStop {
  sequence: number;
  /** 站点投影到该线路上的累计里程（米） */
  distanceAlongRouteMeters: number;
  /** 站点到该线路的垂直偏离（米） */
  offsetMeters: number;
}

/**
 * 单条线路定义（支持环线或双向/单向常规线）
 */
export interface NetworkRoute {
  id: string;
  shortName: string;
  longName: string;
  isLoop: boolean;
  /** 是否允许逆向行驶（常规双向线为 true，单向环线可设 false 或 true） */
  bidirectional?: boolean;
  /** 线路折线顶点（WGS-84） */
  shape: LngLat[];
  /** 每个顶点对应的累计里程（米） */
  cumDistMeters: number[];
  totalLengthMeters: number;
  /** 该线路途经的有序站点（引用独立站点池） */
  stops: RouteStop[];
}

/**
 * 多线路校园公交路网模型（站点与线路多对多解耦）
 */
export interface TransitNetwork {
  agencyId: string;
  agencyName: string;
  agencyUrl: string;
  timezone: string;
  /** 独立站点池（去重） */
  stops: NetworkStop[];
  /** 多条公交线路 */
  routes: NetworkRoute[];
  /** 业务校区地理围栏 */
  campusRegions: CampusBoundingBox[];
  /** 车场/充电区地理围栏 */
  depots: GeofenceCircle[];
}

/**
 * 车辆在单条候选线路上的匹配结果
 */
export interface RouteMatchCandidate {
  routeId: string;
  shortName: string;
  /** 综合匹配得分 (0 - 1) */
  score: number;
  direction: RouteDirection;
  snappedPosition: LngLat;
  snappedWgs84: LngLat;
  offRouteMeters: number;
  distanceAlongRouteMeters: number;
  progress: number;
  nearestStop: RouteStop | null;
  distanceToNearestStopMeters: number | null;
  nextStop: RouteStop | null;
  distanceToNextStopMeters: number | null;
  etaSeconds: number | null;
  stopStatus: GtfsStopStatus | null;
}

/**
 * 单车滑动轨迹窗口与迟滞锁定状态（用于跨帧多线路动态归属与自由调度切换）
 */
export interface VehicleTrackState {
  vehicleId: string;
  /** 最近有效轨迹点（按时间升序） */
  points: { wgs84: LngLat; timestampMs: number; headingDeg: number | null }[];
  /** 当前高置信度锁定的线路 ID */
  lockedRouteId: string | null;
  lockedDirection: RouteDirection;
  /** 连续偏离当前锁定线路的帧数 */
  consecutiveOffLockCount: number;
  /** 在车场或首末站静止停靠的起始时间 */
  dwellStartMs: number | null;
}

/**
 * 第二层 liner 输出：具备空间围栏、多线路归属、共线段歧义表达与站点语义的车辆数据
 */
export interface MatchedBus {
  bus: NormalizedBus;
  inCampus: boolean;
  campus: string | null;
  inDepot: boolean;
  depotName: string | null;
  onRoute: boolean;
  operationalStatus: OperationalStatus;
  /**
   * 唯一确定的线路 ID；处于共线段歧义态或脱线时为 null。
   * 若需要展示所有可能线路，请使用 displayRouteName 或 candidateRoutes。
   */
  routeId: string | null;
  /** 面向展示的线路名：唯一确定时如 "1号线"，共线段歧义时如 "1号线/2号线"，脱线时为 null */
  displayRouteName: string | null;
  /** 是否处于多线路共线段歧义态 */
  isAmbiguous: boolean;
  /** 主归属置信度 (0 - 1) */
  routeConfidence: number;
  /** 所有处于合理误差范围内的候选线路（按得分降序） */
  candidateRoutes: RouteMatchCandidate[];
  /** 主候选（或最近线路）的投影与站点信息 */
  snappedPosition: LngLat | null;
  snappedWgs84: LngLat | null;
  offRouteMeters: number | null;
  distanceAlongRouteMeters: number | null;
  progress: number | null;
  direction: RouteDirection;
  nearestStop: NetworkStop | null;
  distanceToNearestStopMeters: number | null;
  /** 若所有高分候选线路的下一站一致（或唯一线路确定），则给出确定下一站，否则为 null */
  nextStop: RouteStop | null;
  distanceToNextStopMeters: number | null;
  etaSeconds: number | null;
  stopStatus: GtfsStopStatus | null;
}

export interface GtfsStaticFiles {
  "agency.txt": string;
  "routes.txt": string;
  "stops.txt": string;
  "shapes.txt": string;
}

export interface GtfsRtFeedMessage {
  header: {
    gtfs_realtime_version: "2.0";
    incrementality: "FULL_DATASET";
    timestamp: number;
  };
  entity: GtfsRtVehicleEntity[];
}

export interface GtfsRtVehicleEntity {
  id: string;
  vehicle: {
    trip?: {
      route_id: string;
      direction_id?: number;
      schedule_relationship: "UNSCHEDULED";
    };
    vehicle: {
      id: string;
      label: string;
    };
    position: {
      latitude: number;
      longitude: number;
      bearing?: number;
      speed?: number;
    };
    current_stop_sequence?: number;
    stop_id?: string;
    current_status?: GtfsStopStatus;
    timestamp: number;
  };
}

export interface RouteGeoJsonOptions {
  crs?: CRS;
}
