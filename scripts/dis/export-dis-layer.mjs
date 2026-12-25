#!/usr/bin/env node
/**
 * DIS 層の書き出し（dis-layer export）。docs/DIS_LAYER_EXPORT.md の設計に対応する。
 *   入力: candidates/dis/**\/*.v2_1.analysis.json（dis-2.1 以降。lpSectionType・caseSelection を持つもののみ）
 *        と data/dis-relations.json（disId -> primaryId・relation の対応）
 *   出力: 1ファイルに集約した dis-layer-export.json（既定は data/。実際の Dropbox 共有フォルダへは、現段階では書かない）
 * 元の分析ファイル・dis-relations.json・Notion・Dropbox は一切変更しない（読むだけ）。
 *
 * 書き出す対象は relation === "same_lp"（CBS の既存ライブラリーに紐づく事例）のみ。
 * reserved_for_library（まだライブラリー未登録の新規候補）は、cbsPolicy により対象外（ライブラリー登録後、同じ primaryId で same_lp に切り替わってから書き出す）。
 *
 * 使い方: node scripts/dis/export-dis-layer.mjs [--write] [--out <path>]   （既定はドライラン。--write でファイルを作る）
 */
import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { AXIS_KEYS, AXES } from "./lib/analysis-schema.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, "../..");
const readJson = async (f) => JSON.parse(await fs.readFile(f, "utf8"));
const AXIS_LABEL = Object.fromEntries(AXES.map((a) => [a.key, a.label]));

/** candidates/dis 配下の *.v2_1.analysis.json を再帰的に探す。 */
async function findV21Files(dir) {
  const out = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await findV21Files(p)));
    else if (e.isFile() && e.name.endsWith(".v2_1.analysis.json")) out.push(p);
  }
  return out;
}

/** 1件の dis-2.1 分析と、その disId のライブラリー対応から、dis-layer レコードを作る。対象外（same_lp でない）なら null。 */
export function toLayerRecord(analysis, relationEntry) {
  if (!relationEntry || relationEntry.relation !== "same_lp") return null;
  const axes = (analysis.axes || []).map((a) => ({
    key: a.key,
    label: a.label || AXIS_LABEL[a.key] || a.key,
    score: a.score,
    evidence: a.evidence,
    confidence: a.confidence,
  }));
  const sections = (analysis.units || []).map((u) => {
    const s = {
      id: u.id,
      range: u.sectionRef,
      mustReplace: u.mustReplace || [],
      reuseStructure: u.reuseStructure,
      confidence: u.confidence,
    };
    if (u.lpSectionType) s.lpSectionType = u.lpSectionType;
    if (u.lpSectionTypeNote) s.lpSectionTypeNote = u.lpSectionTypeNote;
    return s;
  });
  return {
    disId: analysis.disId,
    primaryId: relationEntry.primaryId,
    relation: relationEntry.relation,
    media: analysis.media,
    reviewState: analysis.reviewState,
    generatedAt: analysis.generatedAt,
    caseSelection: analysis.caseSelection,
    axes,
    sections,
    rights: analysis.rights || null,
  };
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      write: { type: "boolean", default: false },
      root: { type: "string", default: REPO },
      out: { type: "string", default: "" },
      date: { type: "string", default: new Date().toISOString() },
    },
  });
  const outPath = args.out || path.join(args.root, "data/dis-layer-export.json");
  const relations = await readJson(path.join(args.root, "data/dis-relations.json"));
  const byDisId = new Map(relations.relations.map((r) => [r.disId, r]));

  const files = await findV21Files(path.join(args.root, "candidates/dis"));
  const report = { exported: [], skippedNotSameLp: [], skippedNoRelation: [], errors: [] };
  const records = [];
  for (const f of files) {
    const rel = path.relative(args.root, f);
    let analysis;
    try {
      analysis = await readJson(f);
    } catch (e) {
      report.errors.push(`${rel}: 読み込みエラー ${e.message}`);
      continue;
    }
    const relationEntry = byDisId.get(analysis.disId);
    if (!relationEntry) { report.skippedNoRelation.push(`${rel}（disId: ${analysis.disId}）`); continue; }
    if (relationEntry.relation !== "same_lp") {
      report.skippedNotSameLp.push(`${rel}（disId: ${analysis.disId}, relation: ${relationEntry.relation}, primaryId候補: ${relationEntry.primaryId}）`);
      continue;
    }
    const record = toLayerRecord(analysis, relationEntry);
    records.push(record);
    report.exported.push(`${rel} → primaryId: ${record.primaryId}`);
  }

  const payload = { schemaVersion: "dis-layer-1.0", generatedAt: args.date, records };
  if (args.write) {
    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, JSON.stringify(payload, null, 2) + "\n");
  }
  console.log(JSON.stringify({
    mode: args.write ? "write" : "dry-run",
    outPath,
    v21FilesFound: files.length,
    recordCount: records.length,
    axisKeys: AXIS_KEYS,
    ...report,
  }, null, 2));
  if (report.errors.length) process.exitCode = 1;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
