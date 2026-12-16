export type CRS = "wgs84" | "gcj02" | "bd09";

export interface GeoAffineRegion {
  name?: string;
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
  a1: number;
  b1: number;
  c1: number;
  a2: number;
  b2: number;
  c2: number;
}

export interface XbMapConfig {
  /** 上游校园地图站点根地址，如 https://map.nuist.edu.cn */
  baseUrl?: string;
  /** 可选自定义实时校车接口路径，默认 /schoolbus/positions */
  positionsPath?: string;
  /** 可选自定义官网站点接口路径，默认 /japi/get_poi_by_sort_xq?sortcode=010013 */
  stopsPath?: string;
  /** 画布像素高度（用于 /schoolbus/positions Y 轴翻转） */
  mapHeight: number;
  /** 各校区 6 参数仿射变换矩阵 */
  geo: GeoAffineRegion[];
}

/**
 * 第一层纯运动学状态（不涉及校区、车场等业务围栏）
 */
export type BusMotionStatus = "moving" | "stopped" | "stale_suspected";

/**
 * map.nuist.edu.cn/schoolbus/positions 原始返回项
 */
export interface RawBusPosition {
  id: string;
  name: string;
  x: number | string;
  y: number | string;
  speed: number | string;
}

export interface LngLat {
  lng: number;
  lat: number;
}

/**
 * 第一层 converter 输出的纯标准定位数据（不静默过滤任何点）
 */
export interface NormalizedBus {
  id: string;
  label: string;
  /** 标准 WGS-84 经纬度（始终提供） */
  wgs84: LngLat;
  /** 按目标 crs 转换后的经纬度（默认等于 wgs84） */
  position: LngLat;
  crs: CRS;
  /** 上报速度 (km/h) */
  speedKmh: number;
  /** 上报速度 (m/s) */
  speedMs: number;
  /** 通过连续帧差分估算的航向角 (0-360°, 正北为 0, 顺时针)，未知时为 null */
  headingDeg: number | null;
  /** 命中的仿射变换有效区域名（仅表示数学矩阵路由结果，未命中时使用主矩阵反算并为 null） */
  affineRegion: string | null;
  /** 纯运动学状态 */
  motionStatus: BusMotionStatus;
  /** 本帧观测时间戳 (ISO 8601) */
  observedAt: string;
  /** 原始画布像素坐标（供调试） */
  rawPixel: { x: number; y: number };
}

export interface GeoJsonPointFeature<P = Record<string, unknown>> {
  type: "Feature";
  id?: string;
  geometry: {
    type: "Point";
    coordinates: [number, number];
  };
  properties: P;
}

export interface GeoJsonLineStringFeature<P = Record<string, unknown>> {
  type: "Feature";
  id?: string;
  geometry: {
    type: "LineString";
    coordinates: [number, number][];
  };
  properties: P;
}

export type GeoJsonFeature<P = Record<string, unknown>> =
  | GeoJsonPointFeature<P>
  | GeoJsonLineStringFeature<P>;

export interface GeoJsonFeatureCollection<P = Record<string, unknown>> {
  type: "FeatureCollection";
  features: GeoJsonFeature<P>[];
}
