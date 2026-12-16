# nuist-bus

适用于南信校园地图和校园公交数据接口的 Typescript 库，由 `converter` 和 `liner` 两个部分组成，可组合使用也可单独使用。本库同时也适用于其他使用迅邦校园地图的高校。

另附请求接口+提供API的 `worker` 供参考和使用

## converter
将校园地图从私有坐标转换成标准坐标，并输出 GeoJSON。通过 `crs` 参数可指定输出的坐标系。

目前支持的坐标系有：
- wgs84: 默认
- gcj02: 火星坐标
- bd09: 百度坐标

配置文件：`config/map.json`

## liner
将返回的校园公交定位拟合到线路上，并输出标准 GTFS / GTFS-RT 格式数据。

可以搭配 `converter` 使用，在无需 `converter` 转换时也可单独使用。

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

- `config/map.json` (`map.json.sample`)：接口地址、仿射系数、画布尺寸、校区围栏
- `config/network.json` (`network.json.sample`)：路网、站点、车场围栏、校区围栏（仅当单独使用 liner 时需要）

## 快速使用

```ts
import mapConfig from "./config/map.json" with { type: "json" };
import networkJson from "./config/network.json" with { type: "json" };
import { convertPositions, busesToGeoJson } from "./src/converter/index.ts";
import {
  createTransitNetwork,
  matchBusesToNetwork,
  buildGtfsRtVehiclePositions,
  buildGtfsStatic,
} from "./src/liner/index.ts";

// converter
const buses = convertPositions(rawPositions, { config: mapConfig, crs: "wgs84" });
const geojson = busesToGeoJson(buses);

// liner
const network = createTransitNetwork(networkJson);
const matched = matchBusesToNetwork(buses, { network, tracks });
const gtfsRt = buildGtfsRtVehiclePositions(matched);
const gtfsStatic = buildGtfsStatic(network);
```

## 工具 (`tools/`)

- **同步网页配置 (CLI)**：抓取网页 `window.XB_CFG` 更新 `config/map.json`，拉取最新网页站点与校区范围智能合并到 `config/network.json`（保留已有 `routes`、`depots` 与手动新增站点）：
  ```bash
  # 同步全部
  npm run sync
  # 只同步 map 或 network
  node tools/sync-upstream.ts --only map
  node tools/sync-upstream.ts --only network
  # 指定 URL
  node tools/sync-upstream.ts --url https://map.nuist.edu.cn/
  ```
- **可视化编辑器**：用浏览器打开 `tools/network-editor.html`，在地图上放置站点、绘制路线、配置车场围栏并导出标准 `config/network.json`。

## 运行测试

```bash
npm test
```
