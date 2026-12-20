#!/usr/bin/env node
/**
 * sago-hydro-data :: tables.daily_history 生成与校验
 *
 * 作用
 * ----
 * 把 hydro.json 里的全量逐日监测序列 (monitor) 展开成按日期升序的对象数组，
 * 写入 tables.daily_history，并在 meta.daily_history 里写清来源/口径/缺测规则。
 * 同时校验它与旧版兼容字段 tables.recent 在重叠日期上完全一致（recent 本身不改）。
 * apply 后按现有 manifest 规则更新 data/manifest.json（bytes / sha256 / window / generated_at）。
 *
 * 用法
 * ----
 *   node tools/daily_history.js apply    --repo <仓库目录> [--generated-at <ISO时间>]
 *   node tools/daily_history.js validate --repo <仓库目录>
 *
 * 每次采集写出 hydro.json 后、推送前运行一次 apply，即可保证以后每次推送都带全量历史。
 * 依赖：Node.js >= 18，仅用内置模块。
 *
 * 实现说明：hydro.json 是 Python 生成的单行紧凑 JSON（浮点写成 173.0），
 * 为避免无意义地改写原有字段格式，apply 只在原文的 meta / tables 对象末尾
 * 插入（或替换）daily_history 成员，其余字节原样保留。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DAY_MS = 86400000;
const FIELDS = ['date', 'level_m', 'inflow_m3s', 'outflow_m3s', 'net_m3s', 'storage_e8', 'dv_e8'];

/** recent 字段 -> daily_history 字段（同一数值的不同命名） */
const RECENT_TO_DAILY = [
  ['z_m', 'level_m'],
  ['qin', 'inflow_m3s'],
  ['qout', 'outflow_m3s'],
  ['net', 'net_m3s'],
  ['v_e8', 'storage_e8'],
  ['dv_e8', 'dv_e8'],
];

/**
 * monitor 的实际来源分段（与 export_hydro_native.py 的 load_daily 覆盖顺序一致：
 * wang2024 -> hist 覆盖 2011-04-17 起 -> tgr_daily_model 覆盖 2021-05-01 起）。
 */
const SOURCE_SEGMENTS = [
  {
    from: '2004-06-01',
    to: '2011-04-16',
    source: 'wang2024',
    name: 'Wang2024 表（王老师 2024 xlsx）',
    resolution: '逐日 8 时',
    caliber: '坝前水位 m（吴淞基面读数，未统一到 1985 国家高程）；入库/出库 m³/s；该表出入库本身不闭合，2011 前唯一连续源',
  },
  {
    from: '2011-04-17',
    to: '2021-04-30',
    source: 'hist',
    name: '第三方转载三峡水情（hist，jprmaulion/tgrdaily）',
    resolution: '逐日 8 时',
    caliber: '坝前水位 m；入库/出库 m³/s；转载基准面未声明（按三峡惯例推断）；导出时剔除孤立水位毛刺',
  },
  {
    from: '2021-05-01',
    to: null,
    source: 'cjhdj/tgr_daily_model_2021_2026',
    name: '长江航道局公报 → tgr_daily_model（秭归坝前近似 −0.1 m）',
    resolution: '逐日 8 时',
    caliber: '坝前水位 m（公报口径）；三峡入库/出库 m³/s；8 时是日变过程的单点相位，不是日均',
  },
];

const FIELD_DOC = {
  date: 'YYYY-MM-DD（北京时间日历日），升序连续，无重复',
  level_m: '坝前水位，m，2 位小数；缺测 null',
  inflow_m3s: '入库流量，m³/s，1 位小数；缺测 null',
  outflow_m3s: '出库流量，m³/s，1 位小数；缺测 null',
  net_m3s: '净流量 = inflow_m3s − outflow_m3s，m³/s，1 位小数；任一项缺测则 null',
  storage_e8: '蓄量 = V(level_m)（DEM 库容曲线 + 官方锚点校正），亿 m³，2 位小数；缺测 null',
  dv_e8: '日蓄量差 = 当日 storage_e8 − 前一日 storage_e8，亿 m³，2 位小数；当日或前一日缺测则 null',
};

function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/** 保留 digits 位小数；非有限数返回 null */
function rnd(v, digits) {
  if (!isNum(v)) return null;
  const p = Math.pow(10, digits);
  const sign = v < 0 ? -1 : 1;
  return sign * Math.round((Math.abs(v) + 1e-9) * p) / p;
}

/** 水位/流量/蓄量都大于 0；null/0/负数/非有限数一律视为缺测 */
function positiveOrNull(v) {
  if (!isNum(v) || v <= 0) return null;
  return v;
}

function parseDay(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof s === 'string' ? s : '');
  if (!m) throw new Error('非法日期（需要 YYYY-MM-DD）: ' + JSON.stringify(s));
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (new Date(ms).toISOString().slice(0, 10) !== s) throw new Error('非法日期: ' + s);
  return ms;
}

function dateAt(t0Ms, i) {
  return new Date(t0Ms + i * DAY_MS).toISOString().slice(0, 10);
}

/** 当前时间格式化为 +08:00 的 ISO 8601（与现有 manifest 一致，精确到秒） */
function isoCst(d) {
  const t = new Date(d.getTime() + 8 * 3600 * 1000);
  return t.toISOString().slice(0, 19) + '+08:00';
}

/** 从 hydro.monitor 生成全量逐日历史行 */
function buildDailyHistory(hydro) {
  const m = hydro.monitor;
  if (!m || typeof m !== 'object') throw new Error('hydro.json 缺少 monitor');
  if (!Array.isArray(m.level)) throw new Error('monitor.level 不是数组');
  const n = m.level.length;
  if (n === 0) throw new Error('monitor.level 为空');
  for (const k of ['inflow', 'outflow', 'storage']) {
    if (!Array.isArray(m[k])) throw new Error('monitor.' + k + ' 不是数组');
    if (m[k].length !== n) {
      throw new Error('monitor.' + k + ' 长度 ' + m[k].length + ' != monitor.level 长度 ' + n);
    }
  }
  const t0Ms = parseDay(m.t0);
  const rows = new Array(n);
  const counts = { complete_days: 0, partial_days: 0, missing_days: 0 };
  let prevStorage = null;

  for (let i = 0; i < n; i++) {
    const date = dateAt(t0Ms, i);
    const lvRaw = positiveOrNull(m.level[i]);
    const qinRaw = positiveOrNull(m.inflow[i]);
    const qoutRaw = positiveOrNull(m.outflow[i]);
    const stRaw = positiveOrNull(m.storage[i]);

    const level = rnd(lvRaw, 2);
    const inflow = rnd(qinRaw, 1);
    const outflow = rnd(qoutRaw, 1);
    const storage = rnd(stRaw, 2);
    const net = inflow !== null && outflow !== null ? rnd(inflow - outflow, 1) : null;
    const dv = storage !== null && prevStorage !== null ? rnd(storage - prevStorage, 2) : null;

    rows[i] = {
      date: date,
      level_m: level,
      inflow_m3s: inflow,
      outflow_m3s: outflow,
      net_m3s: net,
      storage_e8: storage,
      dv_e8: dv,
    };
    if (level === null && inflow === null && outflow === null) counts.missing_days++;
    else if (level !== null && inflow !== null && outflow !== null) counts.complete_days++;
    else counts.partial_days++;
    prevStorage = storage;
  }

  return {
    rows: rows,
    counts: counts,
    window: [rows[0].date, rows[n - 1].date],
  };
}

/** 与 tables.recent 在重叠日期逐字段核对 */
function validateOverlap(hydro, rows) {
  const recent = hydro.tables && hydro.tables.recent;
  if (!Array.isArray(recent)) throw new Error('hydro.json 缺少 tables.recent');
  const byDate = new Map(rows.map((r) => [r.date, r]));
  const issues = [];
  let matched = 0;
  for (const r of recent) {
    const row = byDate.get(r.date);
    if (!row) {
      issues.push('recent ' + r.date + ' 不在 daily_history 中');
      continue;
    }
    let ok = true;
    for (const pair of RECENT_TO_DAILY) {
      const rk = pair[0];
      const dk = pair[1];
      if (r[rk] !== row[dk]) {
        issues.push(r.date + ': recent.' + rk + '=' + r[rk] + ' != daily_history.' + dk + '=' + row[dk]);
        ok = false;
      }
    }
    if (ok) matched++;
  }
  return {
    checked: recent.length,
    matched: matched,
    mismatched: recent.length - matched,
    overlap_window: recent.length > 0 ? [recent[0].date, recent[recent.length - 1].date] : [],
    issues: issues,
  };
}

function buildMeta(built, overlap) {
  const last = built.window[1];
  const segments = SOURCE_SEGMENTS.map((s) => ({
    from: s.from,
    to: s.to === null ? last : s.to,
    source: s.source,
    name: s.name,
    resolution: s.resolution,
    caliber: s.caliber,
  }));
  return {
    schema: 'sago-hydro-daily-history/1',
    rows: built.rows.length,
    window: built.window,
    date_order: 'asc',
    source: 'hydro.monitor（与 monitor 全量监测曲线同源；已合并 Wang2024 / hist / cjhdj→tgr_daily_model 逐日序列）',
    caliber: '逐日 8 时口径：水位 m（坝前，吴淞基面读数）、入库/出库/净流量 m³/s、蓄量/日蓄量差 亿 m³；流量为 8 时单点相位，不是日均，跨源/与官方月均比较需注意口径',
    resolution: '逐日 08 时',
    complete_days: built.counts.complete_days,
    partial_days: built.counts.partial_days,
    missing_days: built.counts.missing_days,
    missing_policy: '缺测一律 null（不插值、不填 0）；缺测日仍保留在序列中，date 连续升序；字段级缺测只置空该字段；dv_e8 在当日或前一日蓄量缺测时为 null',
    fields: FIELD_DOC,
    sources: segments,
    overlap_with_recent: {
      checked: overlap.checked,
      matched: overlap.matched,
      mismatched: overlap.mismatched,
      window: overlap.overlap_window,
      note: 'tables.recent（旧字段名 z_m/qin/qout/net/v_e8/dv_e8）保留不动；重叠日期的数值与 daily_history 完全一致',
    },
  };
}

// ---------------------------------------------------------------------------
// 保持原文格式的 JSON 局部编辑（只处理紧凑单行 JSON）
// ---------------------------------------------------------------------------

function isWs(ch) {
  return ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t';
}

/** text[i] 是引号，返回字符串结束后的下标 */
function skipString(text, i) {
  if (text[i] !== '"') throw new Error('JSON 字符串起始位置错误 @' + i);
  i++;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '"') return i + 1;
    i++;
  }
  throw new Error('JSON 字符串未闭合');
}

/** 返回从 i 开始的一个 JSON 值结束后的下标 */
function skipValue(text, i) {
  while (i < text.length && isWs(text[i])) i++;
  const ch = text[i];
  if (ch === '"') return skipString(text, i);
  if (ch === '{' || ch === '[') {
    let depth = 0;
    while (i < text.length) {
      const c = text[i];
      if (c === '"') {
        i = skipString(text, i);
        continue;
      }
      if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') {
        depth--;
        if (depth === 0) return i + 1;
      }
      i++;
    }
    throw new Error('JSON 容器未闭合');
  }
  const start = i;
  while (i < text.length && text[i] !== ',' && text[i] !== '}' && text[i] !== ']' && !isWs(text[i])) i++;
  if (i === start) throw new Error('JSON 值缺失 @' + i);
  return i;
}

/** 在根对象里找某个键的值范围：{ valueStart, valueEnd } */
function rootMemberValueRange(text, key) {
  let i = 0;
  while (i < text.length && isWs(text[i])) i++;
  if (text[i] !== '{') throw new Error('hydro.json 根不是 JSON 对象');
  i++;
  while (true) {
    while (i < text.length && isWs(text[i])) i++;
    if (text[i] === '}') break;
    if (text[i] !== '"') throw new Error('根对象键格式错误 @' + i);
    const ks = i;
    const ke = skipString(text, i);
    const k = JSON.parse(text.slice(ks, ke));
    i = ke;
    while (i < text.length && isWs(text[i])) i++;
    if (text[i] !== ':') throw new Error('根对象缺少冒号 @' + i);
    i++;
    const vs = i;
    const ve = skipValue(text, i);
    if (k === key) return { valueStart: vs, valueEnd: ve };
    i = ve;
    while (i < text.length && isWs(text[i])) i++;
    if (text[i] === ',') {
      i++;
      continue;
    }
    if (text[i] === '}') break;
    throw new Error('根对象分隔符错误 @' + i);
  }
  throw new Error('根对象缺少键: ' + key);
}

/** 在 [openIdx, closeIdx] 对象内找键成员；返回 { start, end } 供整段删除 */
function findMemberRange(text, openIdx, closeIdx, key) {
  let i = openIdx + 1;
  let prevComma = -1;
  while (i < closeIdx) {
    while (i < closeIdx && isWs(text[i])) i++;
    if (i >= closeIdx) return null;
    if (text[i] !== '"') throw new Error('对象键格式错误 @' + i);
    const ks = i;
    const ke = skipString(text, i);
    const k = JSON.parse(text.slice(ks, ke));
    i = ke;
    while (i < closeIdx && isWs(text[i])) i++;
    if (text[i] !== ':') throw new Error('对象缺少冒号 @' + i);
    i++;
    const vs = i;
    const ve = skipValue(text, i);
    let j = ve;
    while (j < closeIdx && isWs(text[j])) j++;
    if (k === key) {
      if (j < closeIdx && text[j] === ',') return { start: ks, end: j + 1 };
      if (prevComma >= 0) return { start: prevComma, end: ve };
      return { start: ks, end: ve };
    }
    if (j < closeIdx && text[j] === ',') {
      prevComma = j;
      i = j + 1;
      continue;
    }
    if (j >= closeIdx) return null;
    throw new Error('对象分隔符错误 @' + j);
  }
  return null;
}

/** 在对象末尾插入或替换 key:valueJson，其余字节不动 */
function upsertObjectMember(text, openIdx, closeIdx, key, valueJson) {
  let out = text;
  let close = closeIdx;
  const existing = findMemberRange(out, openIdx, close, key);
  if (existing) {
    out = out.slice(0, existing.start) + out.slice(existing.end);
    close -= existing.end - existing.start;
  }
  let p = close - 1;
  while (p > openIdx && isWs(out[p])) p--;
  const member = JSON.stringify(key) + ':' + valueJson;
  if (p === openIdx) {
    return out.slice(0, openIdx + 1) + member + out.slice(close);
  }
  return out.slice(0, close) + ',' + member + out.slice(close);
}

/** Python json.dumps 风格浮点：整数也带 .0 */
function pyNum(v) {
  if (v === null || v === undefined) return 'null';
  if (Number.isInteger(v)) return v.toFixed(1);
  return String(v);
}

function rowsToJson(rows) {
  const parts = new Array(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    parts[i] = '{"date":' + JSON.stringify(r.date) +
      ',"level_m":' + pyNum(r.level_m) +
      ',"inflow_m3s":' + pyNum(r.inflow_m3s) +
      ',"outflow_m3s":' + pyNum(r.outflow_m3s) +
      ',"net_m3s":' + pyNum(r.net_m3s) +
      ',"storage_e8":' + pyNum(r.storage_e8) +
      ',"dv_e8":' + pyNum(r.dv_e8) + '}';
  }
  return '[' + parts.join(',') + ']';
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function detectEol(text) {
  return text.indexOf('\r\n') >= 0 ? '\r\n' : '\n';
}

function updateManifest(repoDir, hydroBuffer, built, generatedAt) {
  const manifestPath = path.join(repoDir, 'data', 'manifest.json');
  let manifestStyle = null;
  let manifest = null;
  if (fs.existsSync(manifestPath)) {
    manifestStyle = fs.readFileSync(manifestPath, 'utf8');
    manifest = JSON.parse(manifestStyle);
  } else {
    manifest = { schema: 'sago-hydro-manifest/1', generated_at: '', files: {} };
  }
  if (!manifest.files || typeof manifest.files !== 'object') manifest.files = {};

  const oldEntry = manifest.files['hydro.json'] || {};
  const entry = {
    path: 'data/hydro.json',
    bytes: hydroBuffer.length,
    sha256: sha256(hydroBuffer),
    window: built.window,
  };
  const sameEntry =
    oldEntry.path === entry.path &&
    oldEntry.bytes === entry.bytes &&
    oldEntry.sha256 === entry.sha256 &&
    Array.isArray(oldEntry.window) &&
    oldEntry.window[0] === entry.window[0] &&
    oldEntry.window[1] === entry.window[1] &&
    Object.keys(oldEntry).sort().join(',') === 'bytes,path,sha256,window';
  const sameSchema = manifest.schema === 'sago-hydro-manifest/1';
  const hasGeneratedAt = typeof manifest.generated_at === 'string' && manifest.generated_at.length > 0;
  const unchanged = sameSchema && sameEntry && hasGeneratedAt;
  if (!unchanged || generatedAt) manifest.generated_at = generatedAt || isoCst(new Date());
  manifest.files['hydro.json'] = entry;

  const eol = manifestStyle === null ? '\r\n' : detectEol(manifestStyle);
  let out = JSON.stringify(manifest, null, 2);
  if (eol === '\r\n') out = out.replace(/\n/g, '\r\n');
  if (manifestStyle === null || /\r?\n$/.test(manifestStyle)) out += eol;
  fs.writeFileSync(manifestPath, out, 'utf8');
  return { manifest: manifest, manifestPath: manifestPath, unchanged: unchanged && !generatedAt };
}

function cmdApply(repoDir, generatedAt) {
  const hydroPath = path.join(repoDir, 'data', 'hydro.json');
  const oldText = fs.readFileSync(hydroPath, 'utf8');
  const hydro = JSON.parse(oldText);
  if (!hydro.tables || typeof hydro.tables !== 'object') throw new Error('hydro.json 缺少 tables');
  if (!hydro.meta || typeof hydro.meta !== 'object') throw new Error('hydro.json 缺少 meta');
  if (hydro.meta.daily_history) delete hydro.meta.daily_history;
  if (hydro.tables.daily_history) delete hydro.tables.daily_history;

  const built = buildDailyHistory(hydro);
  const overlap = validateOverlap(hydro, built.rows);
  if (overlap.issues.length > 0) {
    throw new Error('与 tables.recent 不一致，拒绝写入:\n  ' + overlap.issues.slice(0, 20).join('\n  '));
  }
  const meta = buildMeta(built, overlap);
  const rowsJson = rowsToJson(built.rows);
  const metaJson = JSON.stringify(meta);
  if (/NaN|Infinity/.test(rowsJson + metaJson)) throw new Error('输出包含 NaN/Infinity');

  // 1) tables.daily_history
  const tablesRange = rootMemberValueRange(oldText, 'tables');
  if (oldText[tablesRange.valueStart] !== '{') throw new Error('tables 不是对象');
  let next = upsertObjectMember(oldText, tablesRange.valueStart, tablesRange.valueEnd - 1, 'daily_history', rowsJson);
  // 2) meta.daily_history（在前一步之后重新定位）
  const metaRange = rootMemberValueRange(next, 'meta');
  if (next[metaRange.valueStart] !== '{') throw new Error('meta 不是对象');
  next = upsertObjectMember(next, metaRange.valueStart, metaRange.valueEnd - 1, 'daily_history', metaJson);

  const changed = next !== oldText;
  if (changed) fs.writeFileSync(hydroPath, next, 'utf8');
  const hydroBuffer = Buffer.from(next, 'utf8');
  const manifestInfo = updateManifest(repoDir, hydroBuffer, built, generatedAt);

  const oldBuffer = Buffer.from(oldText, 'utf8');
  console.log(JSON.stringify({
    command: 'apply',
    hydro_changed: changed,
    rows: built.rows.length,
    window: built.window,
    complete_days: built.counts.complete_days,
    partial_days: built.counts.partial_days,
    missing_days: built.counts.missing_days,
    overlap: { checked: overlap.checked, matched: overlap.matched, mismatched: overlap.mismatched, window: overlap.overlap_window },
    bytes_before: oldBuffer.length,
    bytes_after: hydroBuffer.length,
    bytes_delta: hydroBuffer.length - oldBuffer.length,
    sha256: sha256(hydroBuffer),
    manifest_generated_at: manifestInfo.manifest.generated_at,
    manifest_path: manifestInfo.manifestPath,
  }, null, 2));
  return 0;
}

function extraKeys(keys) {
  return keys.filter((k) => FIELDS.indexOf(k) < 0);
}

function cmdValidate(repoDir) {
  const errors = [];
  const hydroPath = path.join(repoDir, 'data', 'hydro.json');
  const manifestPath = path.join(repoDir, 'data', 'manifest.json');
  const hydroText = fs.readFileSync(hydroPath, 'utf8');
  const hydro = JSON.parse(hydroText);

  const rows = hydro.tables && hydro.tables.daily_history;
  if (!Array.isArray(rows)) errors.push('缺少 tables.daily_history');
  if (!hydro.meta || !hydro.meta.daily_history) errors.push('缺少 meta.daily_history');
  if (!Array.isArray(rows)) {
    console.log(JSON.stringify({ command: 'validate', ok: false, errors: errors }, null, 2));
    return 1;
  }

  // 1) 与 monitor 重新生成结果逐行比对（保证字段/取整/顺序可重复）
  let built = null;
  try {
    built = buildDailyHistory(hydro);
  } catch (e) {
    errors.push('无法从 monitor 生成: ' + e.message);
  }
  if (built) {
    if (rows.length !== built.rows.length) {
      errors.push('行数不一致: daily_history=' + rows.length + ' monitor=' + built.rows.length);
    } else {
      outer:
      for (let i = 0; i < rows.length; i++) {
        const a = rows[i];
        const b = built.rows[i];
        for (const f of FIELDS) {
          if (a[f] !== b[f]) {
            errors.push('第 ' + (i + 1) + ' 行 ' + b.date + ' 字段 ' + f + ': ' + a[f] + ' != ' + b[f]);
            break outer;
          }
        }
      }
    }
  }

  // 2) 行结构、日期升序连续、无非法数值
  let prevMs = null;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r || typeof r !== 'object') {
      errors.push('第 ' + (i + 1) + ' 行不是对象');
      break;
    }
    for (const f of FIELDS) {
      if (!(f in r)) {
        errors.push('第 ' + (i + 1) + ' 行缺字段 ' + f);
        break;
      }
      if (f === 'date') {
        if (typeof r.date !== 'string') errors.push('第 ' + (i + 1) + ' 行 date 非字符串');
      } else if (r[f] !== null && !isNum(r[f])) {
        errors.push('第 ' + (i + 1) + ' 行 ' + f + ' 非数值且非 null');
      }
    }
    if (extraKeys(Object.keys(r)).length) errors.push('第 ' + (i + 1) + ' 行有未声明字段: ' + extraKeys(Object.keys(r)).join(','));
    let ms;
    try {
      ms = parseDay(r.date);
    } catch (e) {
      errors.push(e.message);
      break;
    }
    if (prevMs !== null && ms - prevMs !== DAY_MS) {
      errors.push('日期不连续/降序: ' + rows[i - 1].date + ' -> ' + r.date);
      if (errors.length > 20) break;
    }
    prevMs = ms;
  }

  // 3) 与 recent 重叠一致性
  let overlap = null;
  try {
    overlap = validateOverlap(hydro, rows);
    for (const issue of overlap.issues.slice(0, 20)) errors.push('overlap: ' + issue);
  } catch (e) {
    errors.push('recent 校验失败: ' + e.message);
  }

  // 4) meta.daily_history 完整性
  const meta = hydro.meta && hydro.meta.daily_history;
  if (meta) {
    if (meta.rows !== rows.length) errors.push('meta.daily_history.rows=' + meta.rows + ' != ' + rows.length);
    if (!Array.isArray(meta.window) || !rows.length || meta.window[0] !== rows[0].date || meta.window[1] !== rows[rows.length - 1].date) {
      errors.push('meta.daily_history.window 与数据首尾不一致');
    }
    for (const k of ['schema', 'source', 'caliber', 'missing_policy', 'fields', 'sources', 'overlap_with_recent']) {
      if (!meta[k]) errors.push('meta.daily_history 缺 ' + k);
    }
    if (meta.overlap_with_recent && meta.overlap_with_recent.mismatched !== 0) {
      errors.push('meta.daily_history.overlap_with_recent.mismatched != 0');
    }
    if (meta.missing_policy && !/null/.test(meta.missing_policy)) errors.push('meta.daily_history.missing_policy 未说明 null');
  }

  // 5) manifest 与文件一致
  let manifest = null;
  if (!fs.existsSync(manifestPath)) {
    errors.push('缺少 data/manifest.json');
  } else {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const buf = fs.readFileSync(hydroPath);
    const entry = manifest.files && manifest.files['hydro.json'];
    if (!entry) errors.push('manifest.files 缺 hydro.json');
    else {
      if (entry.bytes !== buf.length) errors.push('manifest bytes=' + entry.bytes + ' != 实际 ' + buf.length);
      if (String(entry.sha256).toLowerCase() !== sha256(buf)) errors.push('manifest sha256 与 hydro.json 不一致');
      if (!Array.isArray(entry.window) || !rows.length || entry.window[0] !== rows[0].date || entry.window[1] !== rows[rows.length - 1].date) {
        errors.push('manifest window 与 daily_history 首尾不一致');
      }
    }
    if (typeof manifest.generated_at !== 'string' || !manifest.generated_at) errors.push('manifest 缺 generated_at');
    const hourlyPath = path.join(repoDir, 'data', 'hourly.json');
    const hourlyEntry = manifest.files && manifest.files['hourly.json'];
    if (hourlyEntry && fs.existsSync(hourlyPath)) {
      const hbuf = fs.readFileSync(hourlyPath);
      if (hourlyEntry.bytes !== hbuf.length) errors.push('manifest hourly.json bytes 与文件不一致');
      if (String(hourlyEntry.sha256).toLowerCase() !== sha256(hbuf)) errors.push('manifest hourly.json sha256 与文件不一致');
    }
  }

  // 6) 原有兼容字段仍在
  if (!Array.isArray(hydro.tables.recent)) errors.push('tables.recent 丢失');
  if (!hydro.monitor || !Array.isArray(hydro.monitor.level)) errors.push('monitor 丢失');
  if (!hydro.meta || !Array.isArray(hydro.meta.window)) errors.push('meta.window 丢失');
  if (!Array.isArray(hydro.meta && hydro.meta.source_table)) errors.push('meta.source_table 丢失');

  const ok = errors.length === 0;
  console.log(JSON.stringify({
    command: 'validate',
    ok: ok,
    rows: rows.length,
    window: rows.length ? [rows[0].date, rows[rows.length - 1].date] : [],
    complete_days: built ? built.counts.complete_days : null,
    partial_days: built ? built.counts.partial_days : null,
    missing_days: built ? built.counts.missing_days : null,
    overlap: overlap ? { checked: overlap.checked, matched: overlap.matched, mismatched: overlap.mismatched, window: overlap.overlap_window } : null,
    manifest_generated_at: manifest ? manifest.generated_at : null,
    manifest_bytes: manifest && manifest.files && manifest.files['hydro.json'] ? manifest.files['hydro.json'].bytes : null,
    errors: errors.slice(0, 30),
  }, null, 2));
  return ok ? 0 : 1;
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const cmd = args[0];
  let repoDir = path.resolve(__dirname, '..');
  let generatedAt = null;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--repo') {
      repoDir = path.resolve(args[++i] || '');
    } else if (args[i] === '--generated-at') {
      generatedAt = args[++i] || null;
    } else {
      throw new Error('未知参数: ' + args[i]);
    }
  }
  return { cmd: cmd, repoDir: repoDir, generatedAt: generatedAt };
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv);
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  if (opts.cmd === 'apply') {
    try {
      return cmdApply(opts.repoDir, opts.generatedAt);
    } catch (e) {
      console.error('[daily_history] apply 失败: ' + e.message);
      return 1;
    }
  }
  if (opts.cmd === 'validate') {
    try {
      return cmdValidate(opts.repoDir);
    } catch (e) {
      console.error('[daily_history] validate 失败: ' + e.message);
      return 1;
    }
  }
  console.error('用法: node tools/daily_history.js <apply|validate> [--repo <dir>] [--generated-at <ISO>]');
  return 2;
}

process.exitCode = main();
