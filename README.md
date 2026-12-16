# nuist-bus

适用于南信大 (NUIST) 校园地图和校园公交数据接口的 TypeScript 库，由 `converter` 和 `liner` 两个部分组成，可组合使用也可单独使用。本库同时也适用于其他使用迅邦校园地图的高校。

零运行时依赖，要求 Node.js `>= 18`。另附请求接口并提供 API 的 Cloudflare Worker（`worker/`）供参考和部署。

## 安装

```bash
npm install nuist-bus
```

## converter

将校园地图的私有像素坐标转换为标准经纬度，并输出 GeoJSON。通过 `crs` 参数可指定输出坐标系：

- `wgs84`（默认）
- `gcj02`（火星坐标）
- `bd09`（百度坐标）

支持根据连续定位推算航向和运动学状态（`moving` / `stopped` / `stale_suspected`）。

配置文件：`config/map.json`

## liner

将定位数据拟合到线路路网与站点上，判定校区/车场围栏与运营状态（`in_service` / `parked` / `off_route` / `stale_suspected` / `out_of_campus`），并输出标准 GTFS Static / GTFS-RT 2.0 数据。

- 支持多条线路共用物理站点与路段；
- 支持滑动轨迹窗口打分与迟滞锁定，应对车辆自由调度；
- 共线段处于歧义态时，`routeId` 为 `null`，`displayRouteName` 输出所有可能线路（如 `1号线/2号线`）；导出 GTFS-RT 时省略 `trip` 并在 `vehicle.label` 中附带标注。

可以搭配 `converter` 使用，上游本身就是标准经纬度时也可单独使用。

配置文件：`config/network.json`

## 架构

```text
原始接口 (/schoolbus/positions)
  │
  │ [converter] config/map.json
  ▼
NormalizedBus[] ──────────────────────────► GeoJSON (busesToGeoJson)
  │
  │ [liner] config/network.json
  ▼
MatchedBus[] ─────────────────────────────► GTFS Static / GTFS-RT 2.0
---
[worker] worker/index.ts ── 请求原始接口 ──► converter / liner ──► REST API (带 CORS)
```

## 配置 (`config/`)

- `config/map.json`（样本：`config/map.json.sample`）：上游根地址 `baseUrl`、画布高度 `mapHeight`、各校区仿射矩阵 `geo`
- `config/network.json`（样本：`config/network.json.sample`）：运营主体、站点、线路、车场围栏；`campusRegions` 可省略，构建时传入 `{ mapConfig }` 会自动从 `map.json` 继承（仅单独使用 `liner` 或需自定义范围时填写）

## 快速使用

```ts
import mapConfig from "./config/map.json" with { type: "json" };
import networkJson from "./config/network.json" with { type: "json" };
import { convertPositions, busesToGeoJson } from "nuist-bus/converter";
import {
  createTransitNetwork,
  matchBusesToNetwork,
  buildGtfsRtVehiclePositions,
  buildGtfsStatic,
} from "nuist-bus/liner";
import type { NormalizedBus, RawBusPosition } from "nuist-bus/converter";
import type { VehicleTrackState } from "nuist-bus/liner";

// 跨帧状态（用于航向差分、轨迹窗口打分与线路锁定）
let prevBuses: NormalizedBus[] = [];
const tracks = new Map<string, VehicleTrackState>();
const network = createTransitNetwork(networkJson, { mapConfig });

// 1. 拉取原始定位数据
const res = await fetch(`${mapConfig.baseUrl}/schoolbus/positions`);
const rawPositions = (await res.json()) as RawBusPosition[];

// 2. converter：坐标转换与 GeoJSON
const buses = convertPositions(rawPositions, {
  config: mapConfig,
  crs: "wgs84",
  previous: prevBuses,
});
prevBuses = buses;
const geojson = busesToGeoJson(buses);

// 3. liner：多线路拟合与 GTFS / GTFS-RT
const matched = matchBusesToNetwork(buses, { network, tracks });
const gtfsRt = buildGtfsRtVehiclePositions(matched);
const gtfsStatic = buildGtfsStatic(network);
```

也可以统一从根入口 `nuist-bus` 导入全部函数与类型。

## 主要导出 API

- **`nuist-bus/converter`**
  - `convertPositions(rawList, { config, crs?, previous?, observedAt? })`
  - `busesToGeoJson(buses)`
  - `pixelToWgs84(x, y, { config, flipY? })` / `wgs84ToPixel(lng, lat, { config, flipY? })`
  - `wgs84ToGcj02` / `gcj02ToBd09` / `convertCrs` / `distanceMeters` / `bearingDegrees`
- **`nuist-bus/liner`**
  - `createTransitNetwork(networkInput, { mapConfig? })`
  - `matchBusesToNetwork(buses, { network, tracks?, previous?, includeOutOfCampus? })`
  - `networkToGeoJson(network, { crs? })`
  - `buildGtfsStatic(network)`
  - `buildGtfsRtVehiclePositions(matched, { onlyOnRoute?, annotateAmbiguousLabel? })`
  - `convertRawStops(rawStops, mapConfig)`

## Worker (`worker/`)

参考部署（Cloudflare Workers）：

```bash
cd worker
npx wrangler deploy
```

环境变量（均可选，详见 `worker/wrangler.toml`）：
- `UPSTREAM_POSITIONS_URL`：覆盖上游定位接口地址
- `CACHE_TTL_MS`：上游拉取缓存时间（毫秒，默认 `2000`）
- `MAP_CONFIG_JSON`：覆盖默认 `config/map.json`
- `NETWORK_JSON`：传入 `network.json` 内容以启用 `liner` 与 GTFS 端点（也可在代码中通过 `createWorkerHandler({ mapConfig, network })` 注入）

API 端点（均带 CORS）：
- `GET /api/buses?crs=wgs84|gcj02|bd09`
- `GET /api/buses.geojson?crs=wgs84|gcj02|bd09&includeNetwork=false`
- `GET /api/matched?crs=wgs84|gcj02|bd09&includeOutOfCampus=false`
- `GET /api/network.geojson?crs=wgs84|gcj02|bd09`
- `GET /api/gtfs-rt/vehicle-positions.json?onlyOnRoute=false`
- `GET /api/gtfs/static` 及 `/api/gtfs/{agency.txt|routes.txt|stops.txt|shapes.txt}`

## 工具 (`tools/`)

- **同步网页配置 (CLI)**：抓取网页 `window.XB_CFG` 更新 `config/map.json`；当 `config/network.json` 不存在或传入 `--sync-stops` 时，同步官网站点并保留已有 `routes`、`depots` 与手动新增站点：
  ```bash
  # 同步全部
  npm run sync
  # 只同步 map 或 network
  node tools/sync-upstream.ts --only map
  node tools/sync-upstream.ts --only network --sync-stops
  # 指定 URL
  node tools/sync-upstream.ts --url https://map.nuist.edu.cn
  ```
- **可视化编辑器**：用浏览器打开 `tools/network-editor.html`，在地图上放置站点、绘制路线、配置车场围栏并导出标准 `config/network.json`。

## 运行测试

```bash
npm run build
npm test
```

## License

MIT
