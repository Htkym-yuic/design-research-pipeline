#!/usr/bin/env node
/**
 * dis-2.0 の完了分析に、dis-2.1 の追加項目（units[].layoutArchetype・caseSelection）を「新しいファイルとして」後付けする。
 *   入力: candidates/dis/<日付>/<ID>.v2.analysis.json（LP-0001は <ID>.analysis.json）と、scripts/dis/migration/schema-2-1-overlay.json
 *   出力: 同じフォルダの <ID>.v2_1.analysis.json（新規のみ。既存は上書きしない）
 * 元ファイルは変更しない。出力は、元の本文・ID・画像参照のすべてを保ち、追加項目と schemaVersion/analysisVersion/schemaMigration だけが違う。
 * 外部（Dropbox・Notion・CBS）には書かない。
 *
 * 使い方: node scripts/dis/add-schema-21.mjs [--write]   （既定はドライラン。--write で新規ファイルを作る）
 */
import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { validateAnalysis, hasArchetype, ARCHETYPES, ARCHETYPE_UNCLASSIFIED, SCHEMA_CURRENT } from "./lib/analysis-schema.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, "../..");
const readJson = async (f) => JSON.parse(await fs.readFile(f, "utf8"));
const exists = (f) => fs.access(f).then(() => true, () => false);

/** units の各要素に layoutArchetype（と任意の layoutArchetypeNote）を、roleType（なければ sectionRef）の直後に差し込む。 */
function withArchetype(u, [type, note]) {
  const out = {};
  let put = false;
  const add = () => { out.layoutArchetype = type; if (note) out.layoutArchetypeNote = note; put = true; };
  for (const [k, v] of Object.entries(u)) {
    out[k] = v;
    if (!put && (k === "roleType" || (k === "sectionRef" && !("roleType" in u)))) add();
  }
  if (!put) add();
  return out;
}

export function migrate(src, item, { date }) {
  const out = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === "schemaVersion") out.schemaVersion = SCHEMA_CURRENT;
    else if (k === "analysisVersion") out.analysisVersion = "2.1";
    else if (k === "sectionCoverage") { out.caseSelection = item.caseSelection; out.sectionCoverage = v; }
    else if (k === "units") out.units = hasArchetype(src.media) ? v.map((u) => { const t = item.archetypes?.[u.id]; if (!t) throw new Error(`${src.disId} ${u.id} の型が overlay にない`); return withArchetype(u, t); }) : v;
    else out[k] = v;
  }
  out.schemaMigration = { from: src.schemaVersion, fromFile: item.file, migratedAt: date, note: "dis-2.1 の追加項目（layoutArchetype・caseSelection）だけを足した。本文・画像参照・IDは変更していない。型・事例選びの項目は、既存分析の本文から付けた（画像は再確認していない）。" };
  return out;
}

/** 元の分析と、移行後の分析を比べて、追加・変更されたパスを返す（本文の変更を検出するため）。 */
export function diffPaths(a, b, p = "") {
  if (a === b) return [];
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object" || Array.isArray(a) !== Array.isArray(b)) return [{ path: p, kind: "changed" }];
  const out = [];
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (!(k in a)) out.push({ path: `${p}/${k}`, kind: "added" });
    else if (!(k in b)) out.push({ path: `${p}/${k}`, kind: "removed" });
    else out.push(...diffPaths(a[k], b[k], `${p}/${k}`));
  }
  return out;
}
const ALLOWED_ADDED = /^(\/caseSelection|\/schemaMigration|\/units\/\d+\/layoutArchetype(Note)?)$/;
const ALLOWED_CHANGED = new Set(["/schemaVersion", "/analysisVersion"]);

async function main() {
  const { values: args } = parseArgs({ options: { write: { type: "boolean", default: false }, root: { type: "string", default: REPO }, date: { type: "string", default: new Date().toISOString().slice(0, 10) } } });
  const overlay = await readJson(path.join(args.root, "scripts/dis/migration/schema-2-1-overlay.json"));
  const report = { written: [], skipped: [], errors: [], unclassified: [], archetypeCounts: {} };
  for (const [disId, item] of Object.entries(overlay.items)) {
    const srcFile = path.join(args.root, "candidates/dis", item.file);
    const dstFile = srcFile.replace(/(\.v2)?\.analysis\.json$/, ".v2_1.analysis.json");
    const src = await readJson(srcFile);
    const out = migrate(src, item, { date: args.date });
    const bad = diffPaths(src, out).filter((d) => !(d.kind === "added" && ALLOWED_ADDED.test(d.path)) && !(d.kind === "changed" && ALLOWED_CHANGED.has(d.path)));
    if (bad.length) { report.errors.push(`${disId}: 想定外の差分 ${JSON.stringify(bad)}`); continue; }
    const v = validateAnalysis(out);
    if (!v.ok) { report.errors.push(`${disId}: 検証エラー ${v.errors.join(" / ")}`); continue; }
    for (const u of out.units) if (u.layoutArchetype) {
      report.archetypeCounts[u.layoutArchetype] = (report.archetypeCounts[u.layoutArchetype] || 0) + 1;
      if (u.layoutArchetype === ARCHETYPE_UNCLASSIFIED) report.unclassified.push({ disId, unit: u.id, name: u.name, note: u.layoutArchetypeNote || "" });
    }
    if (await exists(dstFile)) { report.skipped.push(`${path.relative(args.root, dstFile)}（既にある。上書きしない）`); continue; }
    if (args.write) await fs.writeFile(dstFile, JSON.stringify(out, null, 2) + "\n", { flag: "wx" });
    report.written.push(path.relative(args.root, dstFile));
  }
  console.log(JSON.stringify({ mode: args.write ? "write" : "dry-run", archetypes: ARCHETYPES.length, ...report }, null, 2));
  if (report.errors.length) process.exitCode = 1;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
