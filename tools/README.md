# tools/ · 全量逐日历史 (tables.daily_history)

本目录是 `sago-hydro-data` 仓库自带的数据生成/校验工具，不参与 App 下载路径。

## 为什么要有它

旧版 App 除水位外的曲线（入库、出库、净流量、蓄量、日蓄量差）只读 `tables.recent`（近 30 天），
而 `monitor` 里其实已有 2004 年至今的逐日全量监测序列。`tools/daily_history.js` 负责：

1. 从 `hydro.json` 的 `monitor`（`t0` + `level/inflow/outflow/storage` 数组）生成全量逐日对象数组 `tables.daily_history`；
2. 在 `meta.daily_history` 写入来源分段、口径、字段说明、缺测规则和与 `tables.recent` 的重叠校验结果；
3. 校验与 `tables.recent` 重叠日期逐字段一致（不一致直接失败、不写文件）；
4. 按现有 `sago-hydro-manifest/1` 规则更新 `data/manifest.json` 的 `bytes` / `sha256` / `window` / `generated_at`。

`tables.recent`、`monitor`、其余字段与 `hourly.json` 都保持不动（旧版 App 完全兼容）。
`hydro.json` 原有字节格式（Python 单行紧凑 JSON、`173.0` 浮点写法、CRLF 结尾）原样保留，
只在 `tables` / `meta` 对象末尾插入或替换 `daily_history` 成员。

## 数据结构（契约）

`tables.daily_history`：按 `date` 升序、日期连续的数组，每行 7 个字段：

| 字段 | 含义 | 类型/精度 | 缺测 |
|---|---|---|---|
| `date` | 北京时间日历日 `YYYY-MM-DD` | string，升序连续无重复 | 不会缺行 |
| `level_m` | 坝前水位（吴淞基面读数，逐日 8 时） | number，m，2 位小数 | `null` |
| `inflow_m3s` | 入库流量（逐日 8 时口径） | number，m³/s，1 位小数 | `null` |
| `outflow_m3s` | 出库流量（逐日 8 时口径） | number，m³/s，1 位小数 | `null` |
| `net_m3s` | `inflow_m3s − outflow_m3s` | number，m³/s，1 位小数 | 入/出库任一缺测则 `null` |
| `storage_e8` | 蓄量 `V(level_m)`（DEM 库容曲线 + 官方锚点校正） | number，亿 m³，2 位小数 | `null` |
| `dv_e8` | `当日 storage_e8 − 前一日 storage_e8` | number，亿 m³，2 位小数 | 当日或前一日蓄量缺测则 `null` |

缺测日仍保留在序列中（`date` 连续），缺测字段一律 `null`，不插值、不填 0。

`tables.recent` 字段与 `tables.daily_history` 的对应（同一份数据的旧命名）：

| `tables.recent` | `tables.daily_history` |
|---|---|
| `z_m` | `level_m` |
| `qin` | `inflow_m3s` |
| `qout` | `outflow_m3s` |
| `net` | `net_m3s` |
| `v_e8` | `storage_e8` |
| `dv_e8` | `dv_e8` |

`meta.daily_history`：`schema`（`sago-hydro-daily-history/1`）、`rows`、`window`、`date_order`、
`source`、`caliber`、`resolution`、`complete_days` / `partial_days` / `missing_days`、`missing_policy`、
`fields`（逐字段说明）、`sources`（按日期分段的来源与口径）、`overlap_with_recent`（重叠校验结果）。

### 来源分段（写在 `meta.daily_history.sources`）

| 日期范围 | source | 来源与口径 |
|---|---|---|
| 2004-06-01 ~ 2011-04-16 | `wang2024` | Wang2024 表（王老师 2024 xlsx），逐日 8 时；吴淞基面读数；该表出入库本身不闭合 |
| 2011-04-17 ~ 2021-04-30 | `hist` | 第三方转载三峡水情（jprmaulion/tgrdaily），逐日 8 时；导出时剔除孤立水位毛刺 |
| 2021-05-01 ~ 至今 | `cjhdj/tgr_daily_model_2021_2026` | 长江航道局公报 → `tgr_daily_model`（秭归坝前近似 −0.1 m），逐日 8 时 |

流量是 8 时单点相位，不是日均；与官方月均比较时注意口径（与 `meta.source_table` 一致）。

## 当前生成结果（2026-12-20 数据）

- 行数：**8238**（`2004-06-01` ~ `2026-12-20`，逐日连续）
- 完整日（水位/入库/出库均有值）：8211；部分缺测：6；全缺测：21
- 与 `tables.recent` 重叠：`2026-11-21` ~ `2026-12-20`，30/30 行、逐字段完全一致

## 用法

```powershell
# 生成/更新 tables.daily_history + meta.daily_history，并更新 manifest
node tools/daily_history.js apply --repo .

# 只校验：结构、日期连续性、与 monitor 可复现、与 recent 一致性、manifest 字节数/sha256
node tools/daily_history.js validate --repo .
```

`apply` 是幂等的：数据没变时不会改写 `hydro.json`，也不会改 `manifest.generated_at`；
需要指定时间戳时可加 `--generated-at 2026-12-20T23:55:29+08:00`。

## 接入采集/推送流程

采集机每次生成/复制出新的 `hydro.json` 后、`git add`/`commit`/`push` 之前执行一次：

```powershell
node <仓库目录>\tools\daily_history.js apply --repo <仓库目录>
```

这样每次推送都会从最新的 `monitor` 重新带出全量 `daily_history`，并同步刷新 manifest；
若采集机没有 Node，可按 `daily_history.js` 里的同一规则（`buildDailyHistory` / `buildMeta`）
在 `export_hydro_native.py` 里生成等价字段，再运行 `validate` 校验。
