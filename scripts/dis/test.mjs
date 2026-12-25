import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { normalizeUrl, brandKey, KnownIndex } from "./lib/dedupe.mjs";
import { selectOne, interleaveBySource, tieHash } from "./lib/select.mjs";
import { writesAllowed } from "./lib/write-guard.mjs";
import { emptyAnalysis, validateAnalysis, AXES, AXIS_KEYS, analysisToMarkdown, ARCHETYPES, ARCHETYPE_UNCLASSIFIED } from "./lib/analysis-schema.mjs";
import { emptyAnnotations, validateAnnotations } from "./lib/annotations.mjs";
import { buildTextIndex, searchIndexes, tokenize } from "./lib/text-index.mjs";
import { idempotencyKey } from "./lib/ledger.mjs";
import { extractDetailLinks, parseDetail, collectFromSource, extractRdlpCards, parseRdlpDetail, cleanTitle, outboundHosts, looksLikeNonWork, isSponsoredUrl, pickBannerImage } from "./lib/collect.mjs";
import { loadConfig } from "./lib/config.mjs";
import { dropboxFolder, buildNotionProps, chunkText, buildNotionBlocks, markdownToBlocks, DEFAULT_PROPERTY_MAP, resolveSpec } from "./lib/adapters.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);

test("normalizeUrl: utm/hash/www/末尾スラッシュを無視", () => {
  assert.equal(normalizeUrl("https://www.Example.com/a/?utm_source=x#top"), normalizeUrl("https://example.com/a"));
});
test("brandKey: 表記ゆれを吸収", () => assert.equal(brandKey("Dup Brand｜LP"), brandKey("dup brand lp")));

test("KnownIndex: URL一致は常に重複、ブランド一致は180日窓内のみ", () => {
  const k = new KnownIndex();
  k.add({ id: "A", url: "https://x.example/p", brand: "Old Brand", date: "2025-01-01" });
  k.add({ id: "B", url: "https://y.example/p", brand: "New Brand", date: "2026-10-01" });
  assert.equal(k.check({ pageUrl: "https://x.example/p/" }, { today: "2026-11-07" }).duplicate, true);
  assert.equal(k.check({ brand: "Old Brand" }, { today: "2026-11-07" }).duplicate, false);
  assert.equal(k.check({ brand: "New Brand" }, { today: "2026-11-07" }).duplicate, true);
});

test("selectOne: 規約不明・重複・取得不可を除外し最高スコアを選ぶ", () => {
  const w = { a: 50, b: 50 };
  const mk = (brand, v, extra = {}) => ({ brand, pageUrl: `https://${brand}.example/`, termsStatus: "known", signals: { a: v, b: v }, ...extra });
  const res = selectOne([mk("one", 0.9), mk("two", 0.95, { termsStatus: "unknown" }), mk("three", 0.99, { fetchError: "403" }), mk("four", 0.8)], {
    weights: w, minScore: 55, dupCheck: (c) => ({ duplicate: c.brand === "one", reason: "url", of: "X" }),
  });
  assert.equal(res.selected.brand, "four");
  assert.equal(selectOne([], { weights: w, minScore: 1, dupCheck: () => ({}) }).skippedReason, "候補なし");
});
test("selectOne: 最大5候補のみ比較", () => {
  const cands = Array.from({ length: 8 }, (_, i) => ({ brand: `b${i}`, pageUrl: `https://b${i}.example/`, termsStatus: "known", signals: { a: i === 7 ? 1 : 0.7 } }));
  const res = selectOne(cands, { weights: { a: 100 }, minScore: 1, maxCandidates: 5, dupCheck: () => ({ duplicate: false }) });
  assert.equal(res.evaluated.filter((e) => e.inComparison).length, 5);
  assert.notEqual(res.selected.brand, "b7");
});

test("writesAllowed: 3条件が揃うときのみ", () => {
  const on = { DIS_ENABLE_WRITES: "true", DRY_RUN: "false" };
  assert.equal(writesAllowed({ apply: true, env: on }), true);
  assert.equal(writesAllowed({ apply: false, env: on }), false);
  assert.equal(writesAllowed({ apply: true, env: { DRY_RUN: "false" } }), false);
  assert.equal(writesAllowed({ apply: true, env: { DIS_ENABLE_WRITES: "true" } }), false);
  assert.equal(writesAllowed({ apply: true, env: { DIS_ENABLE_WRITES: "true", DRY_RUN: "true" } }), false);
  assert.equal(writesAllowed({ apply: true, env: {} }), false);
});

const imp = (n) => ({ issue: `課題${n}`, evidence: `根拠${n}`, change: `変更${n}`, expected: `期待${n}`, metric: `指標${n}` });
function completeAnalysis() {
  const a = emptyAnalysis({ media: "lp", disId: "DIS-LP-20261107", pageUrl: "https://a.example/", brand: "A" });
  Object.assign(a, { status: "complete", summary: "s", selectionReason: "r", sourceImageRefs: ["pc_01.jpg"] });
  a.caseSelection = { conversionGoal: "purchase", goalNote: "", mindStage: "productAware", priceBand: "mid", priceNote: "", considerationWeight: "light", evidence: "価格表記あり", confidence: "medium" };
  a.units = [{ id: "U1", name: "FV", sectionRef: "pc_01", lpSectionType: "hero", role: "訴求の提示", observation: "o", evidence: "e", confidence: "medium", reuseStructure: "見出し＋ボタン", mustReplace: ["写真"], unknowns: [{ item: "動き", impact: "低", nextCheck: "実機確認" }], annotation: "n" }];
  a.sectionCoverage = { sourceUnitCount: 1, analyzedUnitCount: 1 };
  a.axes = AXES.map((x) => ({ key: x.key, label: x.label, score: 4, scope: "全体", evidence: "e", confidence: "medium", unverified: "なし" }));
  a.improvements = { top: [imp(1)], priority: [imp(2)], ideas: [imp(3)] };
  a.reproduction = Object.fromEntries(["Canva", "Photoshop", "Elementor"].map((k) => [k, { structureSteps: ["構造"], replaceSteps: ["差替"] }]));
  a.reuse = { reusableStructures: ["構造A"], mustReplaceElements: ["写真"] };
  return a;
}
function completeAnnotations(a) {
  const n = emptyAnnotations(a);
  n.annotations = a.units.map((u, i) => ({ id: `N${i + 1}`, unitId: u.id, image: "pc_01.jpg", bbox: { x: 0.1, y: 0.1, w: 0.5, h: 0.2 }, label: "見出し", evidence: "e", confidence: "low" }));
  return n;
}
test("validateAnalysis: テンプレートは不合格、完成形は合格", () => {
  assert.equal(validateAnalysis(emptyAnalysis({ media: "lp", disId: "x", pageUrl: "u", brand: "b" })).ok, false);
  assert.deepEqual(validateAnalysis(completeAnalysis()).errors, []);
});
test("9軸は原本の定義（目的適合・訴求・コピー など）", () => {
  assert.deepEqual(AXIS_KEYS, ["purpose_fit", "information_hierarchy", "visual_flow", "message_copy", "trust_safety", "color_legibility", "layout_spacing", "visual_brand", "implementation_reuse"]);
  assert.equal(AXES.find((x) => x.key === "purpose_fit").label, "目的適合");
});
test("validateAnalysis: 根拠・確信度・未確認事項・対象範囲が欠けると不合格", () => {
  const a = completeAnalysis(); a.axes[0].evidence = ""; a.axes[1].confidence = null; a.axes[2].unverified = ""; a.axes[3].scope = "";
  assert.equal(validateAnalysis(a).errors.length, 4);
});
test("validateAnalysis: score 0（評価不能）は理由が必須で、1〜5の範囲外・小数は拒否", () => {
  const a = completeAnalysis(); a.axes[0].score = 0;
  assert.equal(validateAnalysis(a).errors.length, 1);
  a.axes[0].notEvaluableReason = "画像から判断できない";
  assert.deepEqual(validateAnalysis(a).errors, []);
  a.axes[1].score = 6; a.axes[2].score = 3.5;
  assert.equal(validateAnalysis(a).errors.length, 2);
});
test("validateAnalysis: sectionCoverage（source＝analyzed＝units）が一致しないと不合格", () => {
  const a = completeAnalysis(); a.sectionCoverage = { sourceUnitCount: 3, analyzedUnitCount: 1 };
  assert.ok(validateAnalysis(a).errors.some((e) => e.includes("sectionCoverage")));
});
test("validateAnalysis: 改善案の5項目・再現手順の構造/差替・再利用構造・既存分析比較・外部同期の記録が必須", () => {
  const a = completeAnalysis(); a.improvements.top[0].metric = ""; a.reproduction.Canva.replaceSteps = []; a.reuse.reusableStructures = []; a.existingAnalysisComparison = { existing: false }; a.externalSync.notion = "";
  assert.equal(validateAnalysis(a).errors.length, 5);
});
test("validateAnalysis: 転用禁止・順位づけのフィールドを拒否／旧形式(dis-1.0)は公開不可", () => {
  const a = completeAnalysis(); a.verbatimCopy = "x"; a.totalScore = 30;
  assert.equal(validateAnalysis(a).errors.length, 2);
  const r = validateAnalysis({ schemaVersion: "dis-1.0" });
  assert.equal(r.ok, false); assert.match(r.errors[0], /旧形式/);
});
test("dis-2.1: lpSectionType（19種または未分類）と caseSelection が必須。dis-2.0は無くてもよい", () => {
  assert.equal(ARCHETYPES.length, 19);
  const a = completeAnalysis(); a.units[0].lpSectionType = ARCHETYPE_UNCLASSIFIED;
  assert.deepEqual(validateAnalysis(a).errors, []);
  a.units[0].lpSectionType = "cards"; // 案の型（形による分類）は19種に無い
  assert.ok(validateAnalysis(a).errors.some((e) => e.includes("lpSectionType")));
  delete a.units[0].lpSectionType;
  assert.ok(validateAnalysis(a).errors.some((e) => e.includes("lpSectionType")));
  const b = completeAnalysis(); delete b.caseSelection;
  assert.ok(validateAnalysis(b).errors.some((e) => e.includes("caseSelection")));
  // dis-2.0（旧版）は、追加項目が無くても合格
  const c = completeAnalysis(); c.schemaVersion = "dis-2.0"; delete c.caseSelection; delete c.units[0].lpSectionType;
  assert.deepEqual(validateAnalysis(c).errors, []);
  // dis-2.0でも、あれば不正な値は拒否
  c.units[0].lpSectionType = "x";
  assert.ok(validateAnalysis(c).errors.some((e) => e.includes("lpSectionType")));
});
test("dis-2.1: caseSelection は列挙値・根拠・確信度を検証し、other は内容が必須", () => {
  const a = completeAnalysis(); a.caseSelection.priceBand = "cheap"; a.caseSelection.evidence = ""; a.caseSelection.confidence = null;
  assert.equal(validateAnalysis(a).errors.length, 3);
  const b = completeAnalysis(); b.caseSelection.conversionGoal = "other";
  assert.ok(validateAnalysis(b).errors.some((e) => e.includes("goalNote")));
  b.caseSelection.goalNote = "体験版への誘導";
  assert.deepEqual(validateAnalysis(b).errors, []);
});
test("dis-2.1: バナー（要素単位）には lpSectionType を付けない。emptyAnalysis は dis-2.1", () => {
  const e = emptyAnalysis({ media: "banner", disId: "x", pageUrl: "u", brand: "b" });
  assert.equal(e.schemaVersion, "dis-2.1"); assert.equal("lpSectionType" in e.units[0], false);
  assert.equal("lpSectionType" in emptyAnalysis({ media: "web", disId: "x", pageUrl: "u", brand: "b" }).units[0], true);
  const a = completeAnalysis(); a.media = "banner"; a.units[0].roleType = "CTA";
  assert.ok(validateAnalysis(a).errors.some((e) => e.includes("LP・Web のみ")));
  delete a.units[0].lpSectionType;
  assert.deepEqual(validateAnalysis(a).errors, []);
});
test("add-schema-21: 実在の7件を、本文を変えずに dis-2.1 へ後付けできる（出力はファイルに書かず検証のみ）", async () => {
  const root = path.resolve(here, "../..");
  const overlay = JSON.parse(await fs.readFile(path.join(root, "scripts/dis/migration/schema-2-1-overlay.json"), "utf8"));
  const { migrate, diffPaths } = await import("./add-schema-21.mjs");
  assert.equal(Object.keys(overlay.items).length, 7);
  for (const item of Object.values(overlay.items)) {
    const src = JSON.parse(await fs.readFile(path.join(root, "candidates/dis", item.file), "utf8"));
    const out = migrate(src, item, { date: "2026-12-10" });
    assert.deepEqual(validateAnalysis(out).errors, []);
    for (const d of diffPaths(src, out)) assert.ok(d.kind === "added" || ["/schemaVersion", "/analysisVersion"].includes(d.path), `${src.disId}: ${d.kind} ${d.path}`);
  }
});
test("validateAnnotations: 座標は0〜1、全Unitに注釈、Unit/ID整合を検証", () => {
  const a = completeAnalysis();
  assert.deepEqual(validateAnnotations(completeAnnotations(a), a).errors, []);
  const n = completeAnnotations(a); n.annotations[0].bbox = { x: 0.8, y: 0.1, w: 0.5, h: 0.2 };
  assert.ok(validateAnnotations(n, a).errors.some((e) => e.includes("はみ出")));
  const m = completeAnnotations(a); m.annotations = [];
  assert.ok(validateAnnotations(m, a).errors.some((e) => e.includes("注釈がない")));
  const k = completeAnnotations(a); k.analysisRef = "OTHER"; k.annotations[0].unitId = "U9";
  assert.equal(validateAnnotations(k, a).errors.length, 3); // ID不一致・存在しないUnit・U1に注釈なし
});
test("text-index: 日本語・英語を含む索引を作り、自然言語の質問で近い分析を返す", () => {
  const a1 = completeAnalysis(); a1.summary = "キャンペーンLP。応募方法を番号付きの手順で見せる"; a1.disId = "DIS-LP-1";
  const a2 = completeAnalysis(); a2.summary = "ECサイト。大きな英語の見出しで商品を見せる"; a2.disId = "DIS-WB-1"; a2.media = "web";
  const idx = [buildTextIndex(a1), buildTextIndex(a2)];
  assert.ok(tokenize("応募方法").includes("応募") && tokenize("Design System").includes("design"));
  assert.equal(searchIndexes(idx, "応募方法の手順")[0].id, "DIS-LP-1");
  assert.equal(searchIndexes(idx, "商品 見出し")[0].id, "DIS-WB-1");
  assert.deepEqual(searchIndexes(idx, "まったく無関係な語zzz").length, 0);
});
test("analysisToMarkdown(v2): 主要項目を含み、9軸の表は6列", () => {
  const md = analysisToMarkdown(completeAnalysis());
  for (const w of ["分析版: 2.1", "事例選びの項目", "型: hero", "元分析参照", "外部同期", "再利用構造と差替必須要素", "既存分析との比較", "Section / Unit（1/1）", "| 軸 | 評価 | 確信度 | 対象範囲 | 根拠 | 未確認 |", "課題: 課題1 ／ 根拠: 根拠1", "固有素材の差替"]) assert.ok(md.includes(w), w);
});

test("idempotencyKey: 日付によらず同一URLは同一キー", () => {
  assert.equal(idempotencyKey("lp", "https://A.example/x/?utm_a=1"), idempotencyKey("lp", "https://a.example/x"));
});

test("collect: 一覧から詳細リンク抽出・詳細パース", () => {
  const html = '<a href="/web/a/">A</a><a href="/web/a/">dup</a><a href="/tag/x/">t</a><a href="https://other.example/web/z">ext</a><a href="/web/b/">B</a>';
  const links = extractDetailLinks(html, { listUrl: "https://s.example/", detailPathIncludes: "/web/" });
  assert.deepEqual(links, ["https://s.example/web/a/", "https://s.example/web/b/"]);
  const d = parseDetail('<meta property="og:title" content="T"><meta property="og:image" content="/i.png"><a href="https://real.example/">go</a>', "https://s.example/web/a/");
  assert.deepEqual([d.title, d.image, d.pageUrl], ["T", "https://s.example/i.png", "https://real.example/"]);
});

test("config: ユーザー承認済み(LPアーカイブ)以外はtermsStatus!=known／Notion collectionが仕様どおり", async () => {
  const cfg = await loadConfig();
  assert.deepEqual(cfg.sources.filter((s) => s.termsStatus === "known").map((s) => s.key).sort(), ["81-web", "awwwards", "banner-hiroba", "banner-library", "banner-matome", "bannnner", "cssda", "gdweb", "ikesai", "io3000", "kasou", "landbook", "lapaninja", "muuuuu", "onepagelove", "rdlp", "retrobanner", "s5-style", "sankou-web", "siteinspire", "wdc-web"]);
  assert.ok(cfg.sources.filter((s) => s.termsStatus === "known").every((s) => s.termsApproval));
  assert.ok(cfg.sources.filter((s) => s.termsStatus !== "known").every((s) => ["sankou-lp", "lp-advance", "wdc-lp", "lp-kanji"].includes(s.key) || cfg.media[s.media]));
  assert.equal(cfg.media.lp.notion.collection, "collection://39624d4f-a671-8094-ba0c-000b11fefbd0");
  assert.equal(cfg.media.banner.notion.collection, "collection://01516eed-b32f-464e-bbdf-68bf9e7b87f9");
  assert.equal(cfg.media.web.notion.collection, "collection://72c6fadb-ee7b-4721-a04c-e5a73126c09f");
  assert.equal(dropboxFolder(cfg, "lp", "2026-11-07", "DIS-LP-20261107", {}), "/design/Design_Research_Library/LP_Research_Library/99_Needs_Review/2026-11-07/dis-daily/DIS-LP-20261107");
});

test("buildNotionProps: スキーマにあるプロパティだけ設定", () => {
  const props = buildNotionProps({ "タイトル": { type: "title" }, "参考URL": { type: "url" } }, { disId: "D", title: "D B", brand: "B", pageUrl: "https://a.example/", date: "2026-11-07", summary: "s" });
  assert.deepEqual(Object.keys(props).sort(), ["タイトル", "参考URL"]);
});

/** 媒体別フォルダ（LP / バナー / Web）の中の、最初の案件フォルダ（連番_日付_ブランド）。 */
async function itemDirOf(tmp, folder) {
  const base = path.join(tmp, "out", folder);
  const n = (await fs.readdir(base)).filter((x) => /^\d{4}_/.test(x)).sort()[0];
  return path.join(base, n);
}

test("E2E(ドライラン): フィクスチャで選定→テンプレ→検証→公開計画。外部書込み・台帳更新なし", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-e2e-"));
  const ledger = path.join(tmp, "ledger.json");
  const base = [path.join(here, "run.mjs"), "--fixture", path.join(here, "fixtures/sample-candidates.json"), "--snapshot", path.join(here, "fixtures/known-snapshot.json"), "--out", path.join(tmp, "out"), "--ledger", ledger, "--date", "2026-11-07"];
  const env = { ...process.env, DRY_RUN: "true", DIS_ENABLE_WRITES: "" };
  const run = (extra) => spawnSync(process.execPath, [...base, ...extra], { env, encoding: "utf8" });

  let r = run(["--stage", "collect,select,template,validate"]);
  assert.equal(r.status, 0, r.stderr);
  const s = JSON.parse(r.stdout);
  assert.match(s.media.lp.stages.select, /Alpha Dental LP/);
  assert.equal(s.media.banner.stages.select.startsWith("selected"), true);
  assert.equal(s.media.web.status, "skipped"); // 低スコアのみ→スキップ
  assert.match(s.media.web.reason, /^最高スコアが閾値\d+未満$/);
  assert.equal(s.media.lp.stages.validate.ok, false); // テンプレのまま

  const sel = JSON.parse(await fs.readFile(path.join(tmp, "out/2026-11-07/lp/selection.json"), "utf8"));
  assert.ok(sel.evaluated.find((e) => e.brand === "Dup Brand LP").blockers.some((b) => b.startsWith("重複")));
  assert.ok(sel.evaluated.find((e) => e.brand === "Unknown Terms LP").blockers.includes("参照元の利用条件が未確認"));

  // 完成分析を置いて公開(ドライラン)
  const a = completeAnalysis(); a.disId = "DIS-LP-0001"; a.pageUrl = sel.selected.pageUrl; a.brand = sel.selected.brand;
  await fs.writeFile(path.join(await itemDirOf(tmp, "LP"), "analysis.json"), JSON.stringify(a));
  // 注釈データがないと公開できない
  r = run(["--stage", "validate,publish", "--media", "lp"]);
  assert.equal(JSON.parse(r.stdout).media.lp.stages.publish, "blocked: analysis not complete");
  await fs.writeFile(path.join(await itemDirOf(tmp, "LP"), "annotations.json"), JSON.stringify(completeAnnotations(a)));
  // 選定基準（13/18点）が未判定のままでは公開できない
  r = run(["--stage", "validate,publish", "--media", "lp"]);
  assert.match(JSON.parse(r.stdout).media.lp.stages.publish, /選定基準13\/18点が未判定/);
  // 評価: 12点（基準未達）→ スキップ、18点 → 選定されて公開計画へ
  assert.equal(run(["--stage", "review", "--media", "lp"]).status, 0);
  const lpDir = path.join(tmp, "out/2026-11-07/lp");
  const rv = JSON.parse(await fs.readFile(path.join(lpDir, "review/review.json"), "utf8"));
  const mine = rv.items.find((i) => i.pageUrl === sel.selected.pageUrl);
  await fs.writeFile(path.join(lpDir, "learning.json"), JSON.stringify({ items: [{ no: mine.no, criteria: crit(2), reason: "総合的に良い" }] }));
  r = run(["--stage", "rescore", "--media", "lp"]);
  assert.equal(JSON.parse(r.stdout).media.lp.status, "skipped"); // 基準未達はその媒体だけスキップ
  assert.match(JSON.parse(r.stdout).media.lp.stages.rescore, /基準未達/);
  await fs.writeFile(path.join(lpDir, "learning.json"), JSON.stringify({ items: [{ no: mine.no, criteria: crit(3), reason: "非常に明快" }] }));
  r = run(["--stage", "rescore", "--media", "lp"]);
  assert.match(JSON.parse(r.stdout).media.lp.stages.rescore, /18\/18点/);
  r = run(["--stage", "validate,publish", "--media", "lp"]);
  assert.equal(r.status, 0, r.stderr);
  const pub = JSON.parse(await fs.readFile(path.join(await itemDirOf(tmp, "LP"), "publish-result.json"), "utf8"));
  assert.equal(pub.dryRun, true);
  assert.ok(pub.dropboxFolder.includes("/99_Needs_Review/2026-11-07/dis-daily/DIS-LP-0001"));
  for (const f of ["03_Analysis/annotations.json", "03_Analysis/text-index.json", "03_Analysis/analysis.json", "03_Analysis/analysis.md"]) assert.ok(pub.dropboxPlan.some((p) => p.endsWith(f)), f);
  await assert.rejects(fs.access(ledger)); // 台帳は書かれない

  // --apply だけでは書込めない（DIS_ENABLE_WRITES/DRY_RUN不足）→ドライランのまま
  r = run(["--stage", "publish", "--media", "lp", "--apply"]);
  assert.equal(JSON.parse(r.stdout).mode, "DRY_RUN");

  // 再実行で選定結果が再利用される（冪等）
  r = run(["--stage", "collect,select", "--media", "lp"]);
  assert.equal(JSON.parse(r.stdout).media.lp.stages.select, "reused");
});

test("rdlp: カード/詳細パース（カテゴリ一覧は拾わない）", async () => {
  const list = '<a href="/lp-archive/taste/beige/">ベージュ系のLPデザイン3,682件</a><div class="lp-card lp-show-wrap"><div class="lp-card-img"><a href="/lp-archive/foo-lp/"><img src="/t.jpg" alt="Foo"></a></div><div class="lp-card-label"><a href="/lp-archive/foo-lp/">Foo LPタイトル</a></div><span class="company">Foo社</span><input name="post_id" value="123"></div>';
  const cards = extractRdlpCards(list, "https://rdlp.jp/lp-archive/");
  assert.deepEqual(cards.map((c) => [c.url, c.title, c.postId, c.company]), [["https://rdlp.jp/lp-archive/foo-lp/", "Foo LPタイトル", "123", "Foo社"]]);
  const d = parseRdlpDetail('<a class="url_check" href="https://foo.example/lp"><img src="/pc.png"></a>', "https://rdlp.jp/lp-archive/foo-lp/");
  assert.deepEqual([d.pageUrl, d.image], ["https://foo.example/lp", "https://rdlp.jp/pc.png"]);
  assert.equal((await loadConfig()).sources.find((x) => x.key === "rdlp").parser, "rdlp");
});

test("collectFromSource: getterで403は回避せずfetchError、成功時は候補化", async () => {
  const src = { media: "lp", key: "k", name: "K", termsStatus: "known", listUrl: "https://s.example/", detailPathIncludes: "/lp/" };
  const blocked = { robots: async () => true, get: async () => ({ ok: false, status: 403, text: "" }) };
  const r1 = await collectFromSource(src, { getter: blocked });
  assert.match(r1[0].fetchError, /403/);
  const pages = { "https://s.example/": '<a href="/lp/a/">a</a>', "https://s.example/lp/a/": '<meta property="og:title" content="A LP"><a href="https://real.example/lp">x</a>' };
  const ok = { robots: async () => true, get: async (u) => ({ ok: true, status: 200, text: pages[u] }) };
  const r2 = await collectFromSource(src, { getter: ok });
  assert.deepEqual([r2[0].brand, r2[0].pageUrl], ["A LP", "https://real.example/lp"]);
});

test("chunkText: 全文を落とさず1900文字以内に分割／長い1行も分割", () => {
  const text = Array.from({ length: 400 }, (_, i) => `行${i} ${"あ".repeat(40)}`).join("\n") + "\n" + "い".repeat(5000);
  const chunks = chunkText(text);
  assert.ok(chunks.every((c) => c.length <= 1900));
  assert.equal(chunks.join("\n").replace(/\n/g, "").length, text.replace(/\n/g, "").length);
});

test("markdownToBlocks: 見出し・箇条書き・番号・表を変換し、全文を落とさない", () => {
  const md = ["# タイトル", "", "## 概要", "本文", "", "- 項目A", "1. 手順1", "| 軸 | 評価 | 確信度 | 根拠 | 未確認 |", "|---|---|---|---|---|", "| 配色 | 4 | medium | 根拠**太字** | なし |", "**最優先**: やること", "x".repeat(4000)].join("\n");
  const b = markdownToBlocks(md);
  const types = b.map((x) => x.type);
  assert.ok(!types.includes("heading_1")); // 先頭H1は省く
  assert.deepEqual(types.slice(0, 5), ["heading_2", "paragraph", "bulleted_list_item", "numbered_list_item", "bulleted_list_item"]);
  const text = b.map((x) => x[x.type].rich_text[0].text.content).join("\n");
  assert.ok(text.includes("配色（評価 4 ／ 確信度 medium）根拠: 根拠太字 ／ 未確認: なし"));
  assert.ok(!text.includes("**"));
  assert.equal(b.filter((x) => x.type === "paragraph").map((x) => x.paragraph.rich_text[0].text.content).join("").replace("本文", "").replace("最優先: やること", "").length, 4000);
  assert.ok(b.every((x) => x[x.type].rich_text[0].text.content.length <= 1900));
});

test("buildNotionBlocks: 実際の分析Markdownを全て変換できる", async () => {
  const a = JSON.parse(await fs.readFile(path.join(here, "../../candidates/dis/2026-11-07/DIS-LP-20261107.analysis.json"), "utf8"));
  const { analysisToMarkdown } = await import("./lib/analysis-schema.mjs");
  const b = buildNotionBlocks(a, analysisToMarkdown(a));
  assert.ok(b.length > 50);
  assert.ok(b.some((x) => x.type === "heading_2"));
  assert.ok(!b.some((x) => /^#{1,3} /.test(x[x.type].rich_text[0].text.content)));
});

test("extractDetailLinks: detailPathRegexでカテゴリ・ナビを除外", () => {
  const html = '<a href="/web/a/">a</a><a href="/web/">idx</a><a href="/category/lp/">c</a><a href="/about/">ab</a><a href="/web/b/">b</a>';
  assert.deepEqual(extractDetailLinks(html, { listUrl: "https://s.example/", detailPathRegex: "^/web/[^/]+/?$", detailPathIncludes: "/web/" }), ["https://s.example/web/a/", "https://s.example/web/b/"]);
  assert.deepEqual(extractDetailLinks('<a href="/about/">x</a><a href="/news/">n</a><a href="/works/z/">z</a>', { listUrl: "https://s.example/", detailPathIncludes: "/" }), ["https://s.example/works/z/"]);
});

test("interleaveBySource: 参照元を交互に並べ、5件枠が1つの参照元に偏らない", () => {
  const mk = (k, n) => Array.from({ length: n }, (_, i) => ({ sourceKey: k, pageUrl: `https://${k}${i}.example/` }));
  const out = interleaveBySource([...mk("a", 3), ...mk("b", 3), ...mk("c", 3)]);
  const k = out.slice(0, 5).map((c) => c.sourceKey);
  assert.deepEqual(new Set(k.slice(0, 3)), new Set(["a", "b", "c"])); // 先頭3件は3参照元が1件ずつ
  assert.deepEqual(k.slice(0, 3), k.slice(3, 6).length === 3 ? k.slice(0, 3) : k.slice(0, 3));
  assert.deepEqual(k.slice(3, 5), k.slice(0, 2)); // 2巡目も同じ順で1件ずつ
});

test("selectOne: 同点は日付で決定的にばらける（同じ日は同じ結果）", () => {
  const cands = Array.from({ length: 5 }, (_, i) => ({ brand: `b${i}`, pageUrl: `https://b${i}.example/`, termsStatus: "known", signals: { a: 0.7 } }));
  const run = (seed) => selectOne(cands, { weights: { a: 100 }, minScore: 1, dupCheck: () => ({ duplicate: false }), tieSeed: seed }).selected.brand;
  assert.equal(run("2026-11-07"), run("2026-11-07"));
  const days = new Set(Array.from({ length: 10 }, (_, i) => run(`2026-11-${10 + i}`)));
  assert.ok(days.size > 1);
  assert.equal(tieHash("x", "y"), tieHash("x", "y"));
});

test("interleaveBySource: 参照元の順序が日替わりで回り、15サイトでも枠が固定されない", () => {
  const cands = Array.from({ length: 15 }, (_, i) => ({ sourceKey: `s${i}`, pageUrl: `https://s${i}.example/` }));
  const first5 = (seed) => interleaveBySource(cands, seed).slice(0, 5).map((c) => c.sourceKey).join(",");
  assert.equal(first5("2026-11-07"), first5("2026-11-07"));
  const seen = new Set();
  for (let d = 10; d < 40; d++) first5(`2026-11-${d}`).split(",").forEach((k) => seen.add(k));
  assert.equal(seen.size, 15); // 30日間で全サイトが一度は枠に入る
});

test("run: 取得失敗は枠を消費せず、fetchFailuresに記録される", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-fail-"));
  const fx = { lp: [], banner: [], web: [
    { media: "web", sourceKey: "bad", sourceName: "Bad", termsStatus: "known", fetchError: "HTTP 403（回避しない）" },
    ...Array.from({ length: 6 }, (_, i) => ({ media: "web", sourceKey: `s${i}`, sourceName: "S", termsStatus: "known", brand: `W${i}`, pageUrl: `https://w${i}.example/`, sourceDetailUrl: `https://d.example/${i}`, signals: { learningValue: 0.9, freshness: 0.9, originalSource: 1, assetsAvailable: 1, rightsClarity: 0.9 } }))] };
  await fs.writeFile(path.join(tmp, "fx.json"), JSON.stringify(fx));
  const r = spawnSync(process.execPath, [path.join(here, "run.mjs"), "--fixture", path.join(tmp, "fx.json"), "--out", path.join(tmp, "out"), "--ledger", path.join(tmp, "l.json"), "--date", "2026-11-07", "--media", "web", "--stage", "collect,select"], { env: { ...process.env, DRY_RUN: "true" }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const sel = JSON.parse(await fs.readFile(path.join(tmp, "out/2026-11-07/web/selection.json"), "utf8"));
  assert.equal(sel.fetchFailures.length, 1);
  assert.equal(sel.evaluated.filter((e) => e.inComparison).length, 5);
  assert.ok(sel.selected);
});

test("cleanTitle: エンティティ復元と「｜サイト名」除去", () => {
  assert.equal(cleanTitle("Baseline Design | I/O 3000 | Webデザインギャラリー"), "Baseline Design");
  assert.equal(cleanTitle("おせち先行予約販売_400 x 400 | バナー広場 | まとめ"), "おせち先行予約販売_400 x 400");
  assert.equal(cleanTitle("A &amp; B"), "A & B");
  assert.equal(cleanTitle("SONYのバナー｜Bannnner.com"), "SONYのバナー"); // 全角バーは前後に空白がなくても区切る
});

test("collectFromSource: 既知URLは詳細取得前に除外して次を使う／バナーは原典なしでも画像があれば候補／reportを返す", async () => {
  const src = { media: "banner", key: "k", name: "K", termsStatus: "known", listUrl: "https://s.example/", detailPathIncludes: "/archives/" };
  const pages = { "https://s.example/": ["a", "b", "c", "d"].map((x) => `<a href="/archives/${x}/">x</a>`).join("") };
  for (const x of ["c", "d"]) pages[`https://s.example/archives/${x}/`] = `<meta property="og:title" content="Banner ${x} | K"><meta property="og:image" content="/i${x}.png">`;
  const fetched = [];
  const getter = { robots: async () => true, get: async (u) => { fetched.push(u); return { ok: true, status: 200, text: pages[u] || "" }; } };
  const known = new Set(["https://s.example/archives/a/", "https://s.example/archives/b/"]);
  const out = await collectFromSource(src, { getter, detailLimit: 2, isKnown: (u) => known.has(u) });
  assert.deepEqual(out.map((c) => c.brand), ["Banner c", "Banner d"]);
  assert.ok(!fetched.includes("https://s.example/archives/a/"));
  assert.ok(out.every((c) => c.originUnresolved && c.pageUrl === c.sourceDetailUrl));
  assert.deepEqual([out.report.linksFound, out.report.skippedKnown, out.report.fetched], [4, 2, 2]);
});

test("collectFromSource: 詳細リンク0件は理由つきでreportに残る", async () => {
  const src = { media: "web", key: "k", name: "K", termsStatus: "known", listUrl: "https://s.example/", detailPathIncludes: "/x/" };
  const out = await collectFromSource(src, { getter: { robots: async () => true, get: async () => ({ ok: true, status: 200, text: "<html></html>" }) } });
  assert.equal(out.length, 0);
  assert.match(out.report.error, /URL形式/);
});

test("selectOne: 重複・取得失敗は比較枠を消費せず、その後ろの有効候補が5件まで比較される", () => {
  const mk = (i, extra = {}) => ({ brand: `b${i}`, pageUrl: `https://b${i}.example/`, termsStatus: "known", signals: { a: i === 7 ? 1 : 0.7 }, ...extra });
  const cands = [mk(0), mk(1), mk(2), mk(3, { fetchError: "403" }), mk(4), mk(5), mk(6), mk(7), mk(8)];
  const res = selectOne(cands, { weights: { a: 100 }, minScore: 1, maxCandidates: 5, dupCheck: (c) => ({ duplicate: ["b0", "b1"].includes(c.brand), reason: "url", of: "X" }) });
  assert.deepEqual(res.evaluated.filter((e) => e.inComparison).map((e) => e.brand), ["b2", "b4", "b5", "b6", "b7"]);
  assert.equal(res.selected.brand, "b7");
});

test("collect: サイト共通の外部リンク（一覧にも出るホスト／複数ページに共通）を実ページURLにしない", async () => {
  const src = { media: "web", key: "k", name: "K", termsStatus: "known", listUrl: "https://s.example/", detailPathIncludes: "/w/" };
  const chrome = '<a href="https://operator.example/">op</a>';
  const pages = {
    "https://s.example/": '<a href="/w/a/">a</a><a href="/w/b/">b</a><a href="/w/c/">c</a>' + chrome,
    "https://s.example/w/a/": '<meta property="og:title" content="A">' + chrome + '<a href="https://real-a.example/">go</a>',
    "https://s.example/w/b/": '<meta property="og:title" content="B">' + chrome + '<a href="https://shared.example/">x</a>',
    "https://s.example/w/c/": '<meta property="og:title" content="C">' + chrome + '<a href="https://shared.example/">x</a>',
  };
  const getter = { robots: async () => true, get: async (u) => ({ ok: !!pages[u], status: pages[u] ? 200 : 404, text: pages[u] || "" }) };
  const out = await collectFromSource(src, { getter, detailLimit: 3 });
  assert.deepEqual(out.map((c) => c.pageUrl), ["https://real-a.example/", null, null]); // 共通のoperator/sharedは外れ、Aは実サイトが残る
  assert.ok(outboundHosts(pages["https://s.example/"], "https://s.example/").has("operator.example"));
});

test("collect(banner): 共通リンクを外した後、画像があれば掲載元ページを実ページにして原典未確認と記録", async () => {
  const src = { media: "banner", key: "k", name: "K", termsStatus: "known", listUrl: "https://s.example/", detailPathIncludes: "/b/" };
  const pages = { "https://s.example/": '<a href="/b/1/">1</a><a href="/b/2/">2</a>',
    "https://s.example/b/1/": '<meta property="og:title" content="B1"><meta property="og:image" content="/1.png"><a href="https://ops.example/">o</a>',
    "https://s.example/b/2/": '<meta property="og:title" content="B2"><meta property="og:image" content="/2.png"><a href="https://ops.example/">o</a>' };
  const getter = { robots: async () => true, get: async (u) => ({ ok: !!pages[u], status: 200, text: pages[u] || "" }) };
  const out = await collectFromSource(src, { getter, detailLimit: 2 });
  assert.ok(out.every((c) => c.originUnresolved && c.pageUrl === c.sourceDetailUrl));
});

test("looksLikeNonWork: トップ・一覧・問い合わせ・サイト名だけのタイトルは作品ではない", () => {
  const src = { name: "KASOU" };
  for (const bad of ["Webデザイン一覧（All Web Designs）", "Webサイト制作のご依頼・ご相談", "Webデザインを「探す」ならKASOU", "One Page Website Inspiration", "掲載制作会社一覧"]) assert.equal(looksLikeNonWork(bad, src, ""), true, bad);
  assert.equal(looksLikeNonWork("イケサイ WEBデザイナーのポータルサイト", { name: "IKESAI" }, ""), true);
  assert.equal(looksLikeNonWork("Home", { name: "X" }, "Home"), true);
  for (const good of ["Baseline Design", "MOGUTA", "Justin Jefferson - Awwwards SOTD", "FREDRIK ONLINE STORE"]) assert.equal(looksLikeNonWork(good, { name: "Awwwards" }, "Awwwards"), false, good);
});

test("isSponsoredUrl: ref= / utm_ 付きは広告・提携とみなす", () => {
  assert.equal(isSponsoredUrl("https://www.moving.parts/?ref=lapaninja"), true);
  assert.equal(isSponsoredUrl("https://a.example/?utm_source=x"), true);
  assert.equal(isSponsoredUrl("https://a.example/page?id=3"), false);
});

test("probe: 内部リンクのパターン集約と外部リンクの要約", async () => {
  const { summarizeListLinks, summarizeOutbound } = await import("./probe.mjs");
  const html = '<a href="/works/a/">1</a><a href="/works/b/">2</a><a href="/works/c/">3</a><a href="/about/">x</a><a href="https://other.example/">o</a>';
  const g = summarizeListLinks(html, "https://s.example/");
  assert.equal(g[0].pattern, "/works/*/");
  assert.equal(g[0].count, 3);
  const o = summarizeOutbound('<a class="visit" href="https://real.example/x?ref=a"><span>Visit site</span></a><a href="/in">i</a>', "https://s.example/w/1/");
  assert.deepEqual([o[0].host, o[0].text, o[0].class, o[0].query], ["real.example", "Visit site", "visit", "query付き"]);
});

test("collect: 言語トップ(/en/)や自サイト名入りのリンクは候補にしない", async () => {
  assert.deepEqual(extractDetailLinks('<a href="/en/">en</a><a href="/archives/1/">x</a>', { listUrl: "https://s.example/", detailPathIncludes: "/" }), ["https://s.example/archives/1/"]);
  assert.equal(looksLikeNonWork("Blue Landing Pages: 1179 Design Examples", { name: "Lapa Ninja" }, ""), true);
  const src = { media: "web", key: "lapaninja", name: "Lapa Ninja", termsStatus: "known", listUrl: "https://s.example/", detailPathIncludes: "/p/" };
  const pages = { "https://s.example/": '<a href="/p/a/">a</a>', "https://s.example/p/a/": '<meta property="og:title" content="Real Work"><a href="https://try.webflow.com/lapaninja">ad</a><a href="https://real.example/">go</a>' };
  const out = await collectFromSource(src, { getter: { robots: async () => true, get: async (u) => ({ ok: !!pages[u], status: 200, text: pages[u] || "" }) } });
  assert.equal(out[0].pageUrl, "https://real.example/");
});

test("looksLikeNonWork: 運営者メッセージ・規約系ページも作品ではない", () => {
  for (const bad of ["運営者の想い| Webデザインギャラリー・参考サイト集・アワード", "利用規約", "広告掲載について"]) assert.equal(looksLikeNonWork(bad, { name: "MUUUUU.ORG" }, ""), true, bad);
  assert.equal(looksLikeNonWork("Baseline Design", { name: "I/O 3000" }, ""), false);
});

test("downloadBanner: 中身で形式判定（拡張子が違ってもOK）／画像でないデータは保存せず理由つきで失敗", async () => {
  const { downloadBanner, sniffImage } = await import("./lib/capture.mjs");
  const sharp = (await import("sharp")).default;
  const webp = await sharp({ create: { width: 50, height: 30, channels: 3, background: "#09f" } }).webp().toBuffer();
  const mk = (buf, type) => async () => ({ ok: true, status: 200, headers: { get: () => type }, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) });
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-bn-"));
  assert.equal(sniffImage(webp), "webp");
  const files = await downloadBanner("https://x.example/banner.png", tmp, mk(webp, "image/webp")); // 拡張子はpngだが中身はwebp
  assert.equal(files[0].rel, "01_Normal_Images/banner.webp");
  await fs.access(path.join(tmp, "02_Notion_Images/banner_notion.jpg"));
  const tmp2 = await fs.mkdtemp(path.join(os.tmpdir(), "dis-bn2-"));
  await assert.rejects(downloadBanner("https://x.example/b.png", tmp2, mk(Buffer.from("<html>blocked</html>"), "text/html")), /画像として読めない/);
  await assert.rejects(fs.access(path.join(tmp2, "01_Normal_Images/banner.png"))); // 保存されない
});

test("parseDetail/pickBannerImage: og:imageが無いときページ自身を画像にしない／ロゴ等を除いて本文画像を選ぶ", () => {
  const page = "https://s.example/banner_1/";
  const d = parseDetail('<meta property="og:title" content="T"><img src="/img/logo.png"><img src="/wp-content/uploads/2026/11/ad.png">', page);
  assert.equal(d.image, "https://s.example/wp-content/uploads/2026/11/ad.png");
  assert.equal(parseDetail('<meta property="og:title" content="T">', page).image, null); // 以前はページ自身のURLになっていた
  assert.equal(parseDetail('<meta property="og:image" content="' + page + '">', page).image, null); // og:imageがページ自身でも画像にしない
  assert.equal(pickBannerImage('<img src="/a-150x150.jpg"><img data-src="/real.webp">', page), "https://s.example/real.webp");
});

test("buildNotionProps: 列の型に合わせて組み立て、無い列・型違い・選択肢にない値は省く（理由を残す）", () => {
  const schema = {
    "タイトル": { type: "title" }, "公式サイトURL": { type: "url" }, "ドメイン": { type: "rich_text" },
    "参照元": { type: "select", select: { options: [{ name: "その他" }] } },
    "PC/SP": { type: "multi_select", multi_select: { options: [{ name: "PC" }, { name: "SP" }] } },
    "権利区分": { type: "multi_select", multi_select: { options: [{ name: "reference_only" }] } },
    "バナー画像": { type: "files" },
    "ステータス": { type: "select", select: { options: [{ name: "候補" }] } },
  };
  const map = { "タイトル": "title", "公式サイトURL": "pageUrl", "ドメイン": "domain", "参照元": "=その他", "PC/SP": ["PC", "SP"], "権利区分": ["reference_only", "unknown_x"], "ステータス": "=レビュー待ち", "存在しない列": "title", "バナー画像": "title" };
  const skipped = [];
  const p = buildNotionProps(schema, { title: "T", pageUrl: "https://a.example/", domain: "a.example" }, map, {}, skipped);
  assert.deepEqual(Object.keys(p).sort(), ["PC/SP", "ドメイン", "タイトル", "公式サイトURL", "参照元", "権利区分"].sort());
  assert.deepEqual(p["PC/SP"].multi_select.map((x) => x.name), ["PC", "SP"]);
  assert.deepEqual(p["権利区分"].multi_select.map((x) => x.name), ["reference_only"]); // 選択肢にない値は省く
  assert.ok(skipped.some((s) => s.col === "存在しない列") && skipped.some((s) => s.col === "ステータス") && skipped.some((s) => s.col === "バナー画像"));
  assert.equal(resolveSpec("=x", {}), "x");
});

test("buildNotionProps: analysis.notionProps（extra）も列の型・選択肢で検証される", () => {
  const schema = { "タイトル": { type: "title" }, "主要CTA": { type: "rich_text" }, "構成タイプ": { type: "multi_select", multi_select: { options: [{ name: "サービス理解型" }] } } };
  const p = buildNotionProps(schema, { title: "T" }, { "タイトル": "title" }, { "主要CTA": "Send", "構成タイプ": ["サービス理解型", "なし"] });
  assert.equal(p["主要CTA"].rich_text[0].text.content, "Send");
  assert.deepEqual(p["構成タイプ"].multi_select.map((x) => x.name), ["サービス理解型"]);
});

test("config: バナー・Webの登録先の列マップが、実在する列名を使っている", async () => {
  const cfg = await loadConfig();
  assert.equal(cfg.media.web.notion.propertyMap["公式サイトURL"], "pageUrl");
  assert.deepEqual(cfg.media.web.notion.urlProps, ["公式サイトURL"]);
  assert.equal(cfg.media.banner.notion.fileProp, "バナー画像");
  assert.equal(cfg.media.banner.notion.propertyMap["掲載元URL"], "detailUrl");
});

test("config: 取得できない参照元は enabled:false と理由つきで無効化されている", async () => {
  const cfg = await loadConfig();
  const off = cfg.sources.filter((s) => s.enabled === false).map((s) => s.key).sort();
  assert.deepEqual(off, ["awwwards", "cssda", "landbook", "lapaninja", "lp-advance", "lp-kanji", "onepagelove", "sankou-lp", "sankou-web", "siteinspire", "wdc-lp"]);
  // 運用方針: LPはrdlpのみ。Webは日本のサイトのみ（海外は無効）
  assert.deepEqual(cfg.sources.filter((s) => s.enabled !== false && s.media === "lp").map((s) => s.key), ["rdlp"]);
  assert.ok(cfg.sources.filter((s) => s.enabled === false).every((s) => s.disabledReason));
});

test("buildContactSheet: 番号付き一覧画像を作り、画像が取れない候補は空欄＋理由", async () => {
  const { buildContactSheet } = await import("./lib/review.mjs");
  const sharp = (await import("sharp")).default;
  const png = await sharp({ create: { width: 400, height: 300, channels: 3, background: "#09f" } }).png().toBuffer();
  const fetchImpl = async (u) => u.endsWith("ok.png")
    ? { ok: true, status: 200, arrayBuffer: async () => png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength) }
    : u.endsWith("html") ? { ok: true, status: 200, arrayBuffer: async () => Buffer.from("<html>").buffer } : { ok: false, status: 404 };
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-rev-"));
  const out = path.join(tmp, "sheet.jpg");
  const res = await buildContactSheet([{ imageUrl: "https://a.example/ok.png" }, { imageUrl: "https://a.example/missing.png" }, { imageUrl: "https://a.example/html" }, { imageUrl: null }], out, { fetchImpl });
  assert.deepEqual(res.map((r) => r.image), ["あり", "なし（HTTP 404）", "なし（画像として読めない）", "なし（画像URLなし）"]);
  const meta = await sharp(out).metadata();
  assert.equal(meta.width, 10 + 3 * 370); // 3列
  assert.equal(meta.height, 10 + 2 * 250); // 4件＝2行
});

const crit = (n) => ({ clarity: n, uniqueness: n, reproducibility: n, practicality: n, materials: n, sourcing: n });
test("applyLearning: 6項目×0〜3点の合計を反映し、欠け・範囲外・理由なし・未知の候補は拒否", async () => {
  const { applyLearning } = await import("./lib/review.mjs");
  const cands = [{ pageUrl: "https://a.example/", signals: { learningValue: 0.5 } }, { pageUrl: "https://b.example/", signals: { learningValue: 0.5 } }];
  const review = [{ no: 1, pageUrl: "https://a.example/" }, { no: 2, pageUrl: "https://b.example/" }];
  const r = applyLearning(cands, { items: [{ no: 1, criteria: { ...crit(2), clarity: 3 }, reason: "構成が明快" }, { pageUrl: "https://b.example/", criteria: crit(1), reason: "既存と似る" }] }, review);
  assert.equal(r.applied, 2); assert.deepEqual(r.errors, []);
  assert.deepEqual([cands[0].reviewTotal, cands[1].reviewTotal, cands[0].reviewReason], [13, 6, "構成が明快"]);
  assert.equal(cands[0].signals.learningValue, 13 / 18);
  const bad = applyLearning(cands, { items: [{ no: 1, criteria: { ...crit(2), clarity: 4 }, reason: "x" }, { no: 2, criteria: crit(2), reason: "" }, { no: 9, criteria: crit(2), reason: "x" }, { no: 1, criteria: { clarity: 2 }, reason: "x" }, { no: 2, learningValue: 0.9, reason: "x" }] }, review);
  assert.equal(bad.applied, 0); assert.equal(bad.errors.length, 5);
});

test("suggestCriteria: 資料の十分さ・出典の健全さの目安", async () => {
  const { suggestCriteria } = await import("./lib/review.mjs");
  assert.deepEqual(suggestCriteria({ pageUrl: "https://a/", termsStatus: "known" }, "web"), { materials: 3, sourcing: 3 });
  assert.deepEqual(suggestCriteria({ pageUrl: "https://d/", originUnresolved: true, imageUrl: "https://i/", termsStatus: "known" }, "banner"), { materials: 3, sourcing: 1 });
  assert.deepEqual(suggestCriteria({ pageUrl: "https://d/", originUnresolved: true }, "banner"), { materials: 0, sourcing: 2 });
});

test("selectOne: 選定基準13/18点。評価済みで基準未達は選ばれず、reviewedOnlyでは評価なしも対象外（基準未達でスキップ）", () => {
  const w = { learningValue: 40 };
  const mk = (n, total) => ({ brand: `b${n}`, pageUrl: `https://b${n}.example/`, termsStatus: "known", signals: { learningValue: 0.5 }, ...(total == null ? {} : { reviewReason: "評価", reviewTotal: total }) });
  const common = { weights: w, minScore: 0, passScore: 13, dupCheck: () => ({ duplicate: false }) };
  assert.equal(selectOne([mk(1, 12), mk(2, 13), mk(3, 16)], common).selected.brand, "b3");
  assert.equal(selectOne([mk(1, 12), mk(2, 12)], { ...common, reviewedOnly: true }).selected, null);
  assert.match(selectOne([mk(1, 12), mk(2, null)], { ...common, reviewedOnly: true }).skippedReason, /基準未達/);
  assert.equal(selectOne([mk(1, 13), mk(2, null)], { ...common, reviewedOnly: true }).selected.brand, "b1");
});

test("E2E: review→learning.json→rescore で学習価値の高い候補に選定が切り替わる（公開済みは拒否）", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-resc-"));
  const sig = { learningValue: 0.5, freshness: 0.7, originalSource: 1, assetsAvailable: 0.3, rightsClarity: 0.5 };
  const mk = (n) => ({ media: "web", sourceKey: `s${n}`, sourceName: "S", termsStatus: "known", brand: `W${n}`, pageUrl: `https://w${n}.example/`, sourceDetailUrl: `https://d.example/${n}`, signals: { ...sig } });
  await fs.writeFile(path.join(tmp, "fx.json"), JSON.stringify({ lp: [], banner: [], web: [1, 2, 3, 4].map(mk) }));
  const run = (extra) => spawnSync(process.execPath, [path.join(here, "run.mjs"), "--fixture", path.join(tmp, "fx.json"), "--out", path.join(tmp, "out"), "--ledger", path.join(tmp, "l.json"), "--date", "2026-11-07", "--media", "web", ...extra], { env: { ...process.env, DRY_RUN: "true" }, encoding: "utf8" });
  let r = run(["--stage", "collect,select,review"]);
  assert.equal(r.status, 0, r.stderr);
  const dir = path.join(tmp, "out/2026-11-07/web");
  const review = JSON.parse(await fs.readFile(path.join(dir, "review/review.json"), "utf8"));
  assert.equal(review.items.length, 4);
  await fs.access(path.join(dir, "review/contact_sheet.jpg"));
  const before = JSON.parse(await fs.readFile(path.join(dir, "selection.json"), "utf8")).selected.brand;
  const target = review.items.find((i) => i.brand !== before); // 現在の選定とは別の候補を高評価にする
  await fs.writeFile(path.join(dir, "learning.json"), JSON.stringify({ items: [{ no: target.no, criteria: crit(3), reason: "構成が最も明快" }] }));
  r = run(["--stage", "rescore"]);
  assert.equal(r.status, 0, r.stderr);
  const after = JSON.parse(await fs.readFile(path.join(dir, "selection.json"), "utf8"));
  assert.equal(after.selected.brand, target.brand);
  assert.equal(after.selected.reviewReason, "構成が最も明快");
  assert.equal(after.selected.reviewTotal, 18);
  // 誤ったlearning.jsonは拒否
  await fs.writeFile(path.join(dir, "learning.json"), JSON.stringify({ items: [{ no: 1, learningValue: 2, reason: "x" }] })); // criteria なしは拒否
  assert.notEqual(run(["--stage", "rescore"]).status, 0);
});

test("collect: 候補の画像が参照元自身のog:imageと同じなら、サイト共通の画像として作品扱いしない", async () => {
  const src = { media: "web", key: "k", name: "Gallery Site", termsStatus: "known", listUrl: "https://s.example/", detailPathIncludes: "/w/" };
  const pages = {
    "https://s.example/": '<meta property="og:image" content="/site-ogp.png"><a href="/w/about/">a</a><a href="/w/work1/">w</a>',
    "https://s.example/w/about/": '<meta property="og:title" content="Our mission story"><meta property="og:image" content="/site-ogp.png"><a href="https://x.example/">x</a>',
    "https://s.example/w/work1/": '<meta property="og:title" content="Work One"><meta property="og:image" content="/work1.png"><a href="https://work1.example/">go</a>',
  };
  const getter = { robots: async () => true, get: async (u) => ({ ok: !!pages[u], status: pages[u] ? 200 : 404, text: pages[u] || "" }) };
  const out = await collectFromSource(src, { getter });
  assert.deepEqual(out.map((c) => c.brand), ["Work One"]);
  assert.equal(out.report.skippedNonWork, 1);
});

test("prepSummary: 媒体ごとの件数・スキップ理由を1行にまとめる", async () => {
  const { prepSummary } = await import("./prep-summary.mjs");
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-sum-"));
  const put = async (m, files) => { for (const [f, data] of Object.entries(files)) { const p = path.join(tmp, "2026-11-08", m, f); await fs.mkdir(path.dirname(p), { recursive: true }); await fs.writeFile(p, JSON.stringify(data)); } };
  await put("lp", { "selection.json": { selected: null, skippedReason: "候補なし" } });
  await put("banner", { "selection.json": { selected: { brand: "B" } }, "review/review.json": { items: [1, 2, 3] } });
  assert.equal(await prepSummary(tmp, "2026-11-08"), "LP スキップ（候補なし） / バナー 3件 / Web 未実行/失敗");
});

test("daily-prep.sh: 書き込み系の環境変数を外し(DRY_RUN=true)、ログを残し、失敗は非0で返す", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-prep-"));
  const repo = path.resolve(here, "../..");
  const base = { ...process.env, DIS_NOTIFY: "0", DIS_ENABLE_WRITES: "true", DRY_RUN: "false" };
  // 子プロセス側で環境を出力するコマンドに差し替え
  const ok = spawnSync("bash", [path.join(here, "daily-prep.sh")], { env: { ...base, DIS_RUN_CMD: 'echo "W=${DIS_ENABLE_WRITES:-unset} D=$DRY_RUN"' }, encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  const date = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const logFile = path.join(repo, "outputs/dis/logs", `prep-${date}.log`);
  const log = await fs.readFile(logFile, "utf8");
  assert.match(log, /W=unset D=true/);
  assert.match(log, /終了コード 0/);
  const ng = spawnSync("bash", [path.join(here, "daily-prep.sh")], { env: { ...base, DIS_RUN_CMD: "exit 7" }, encoding: "utf8" });
  assert.equal(ng.status, 7);
  assert.match(await fs.readFile(logFile, "utf8"), /終了コード 7/);
  await fs.rm(logFile, { force: true });
});

test("シェルスクリプト: 変数の直後に日本語を置かない（macOSのBash 3.2は日本語を変数名に含めてしまう）", async () => {
  for (const f of ["daily-prep.sh", "install-schedule.sh"]) {
    const src = await fs.readFile(path.join(here, f), "utf8");
    const bad = src.split("\n").map((l, i) => [i + 1, l]).filter(([, l]) => /\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/.test(l.replace(/\$\{[^}]*\}/g, "")));
    assert.deepEqual(bad, [], `${f}: ${JSON.stringify(bad)}`);
  }
});

test("tileFit: 縦長は上端(north)を切り出し、横長・通常は全体を余白つきで収める（バナーの中央切り抜きを防ぐ）", async () => {
  const { tileFit } = await import("./lib/review.mjs");
  assert.deepEqual(tileFit({ width: 400, height: 3000 }), { fit: "cover", position: "north" });
  assert.equal(tileFit({ width: 728, height: 90 }).fit, "contain"); // 横長バナー
  assert.equal(tileFit({ width: 300, height: 250 }).fit, "contain");
  const sharp = (await import("sharp")).default;
  const { buildContactSheet } = await import("./lib/review.mjs");
  // 縦長: 上100pxが赤、残りが青 → 切り出し後の左上付近（バッジの外）は赤であること
  const tall = await sharp({ create: { width: 200, height: 1000, channels: 3, background: "#00f" } }).composite([{ input: await sharp({ create: { width: 200, height: 100, channels: 3, background: "#f00" } }).png().toBuffer(), left: 0, top: 0 }]).png().toBuffer();
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-fit-"));
  const out = path.join(tmp, "s.jpg");
  await buildContactSheet([{ imageUrl: "https://x/tall" }], out, { fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => tall.buffer.slice(tall.byteOffset, tall.byteOffset + tall.byteLength) }) });
  const { data } = await sharp(out).extract({ left: 10 + 180, top: 10 + 10, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
  assert.ok(data[0] > 180 && data[2] < 80, `RGB=${[...data]}`); // 赤
});

test("selectOne: 評価済みの候補は、機械的なスコアが低くても評価の高い順に選ばれ、閾値も免除される", () => {
  const w = { learningValue: 40, assetsAvailable: 15, freshness: 15 };
  const mk = (n, lv, assets, reviewed) => ({ brand: `b${n}`, pageUrl: `https://b${n}.example/`, termsStatus: "known", signals: { learningValue: lv, assetsAvailable: assets, freshness: 0.7 }, ...(reviewed ? { reviewReason: "評価" } : {}) });
  // b1: 評価0.8だが画像なし(スコア低)、b2: 評価0.7で画像あり(スコア高)
  const res = selectOne([mk(2, 0.7, 1, true), mk(1, 0.8, 0.3, true), mk(3, 0.5, 1, false)], { weights: w, minScore: 60, dupCheck: () => ({ duplicate: false }) });
  assert.equal(res.selected.brand, "b1");
  const b1 = res.evaluated.find((e) => e.brand === "b1");
  assert.ok(b1.score < 60); // 閾値未満でも評価済みなので選ばれる
  // 評価のない候補しかなければ、従来どおり閾値で足切り
  assert.equal(selectOne([mk(4, 0.5, 0.3, false)], { weights: w, minScore: 60, dupCheck: () => ({ duplicate: false }) }).selected, null);
  // 重複は、評価が高くても除外
  assert.equal(selectOne([mk(5, 1, 1, true)], { weights: w, minScore: 0, dupCheck: () => ({ duplicate: true, reason: "url", of: "X" }) }).selected, null);
});

test("validate: 分析のdisId・pageUrlは選定結果で上書きされ、brand=AUTOは選定のブランド名になる", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-auto-"));
  const sig = { learningValue: 0.9, freshness: 0.9, originalSource: 1, assetsAvailable: 1, rightsClarity: 0.9 };
  await fs.writeFile(path.join(tmp, "fx.json"), JSON.stringify({ lp: [], banner: [], web: [{ media: "web", sourceKey: "s", sourceName: "S", termsStatus: "known", brand: "Real Brand", pageUrl: "https://real.example/", sourceDetailUrl: "https://d.example/1", signals: sig }] }));
  const run = (extra) => spawnSync(process.execPath, [path.join(here, "run.mjs"), "--fixture", path.join(tmp, "fx.json"), "--out", path.join(tmp, "out"), "--ledger", path.join(tmp, "l.json"), "--date", "2026-11-09", "--media", "web", ...extra], { env: { ...process.env, DRY_RUN: "true" }, encoding: "utf8" });
  assert.equal(run(["--stage", "collect,select,template"]).status, 0); // 採番はテンプレート作成時
  const a = completeAnalysis(); a.media = "web"; a.disId = "WRONG"; a.pageUrl = "https://wrong.example/"; a.brand = "AUTO";
  const f = path.join(await itemDirOf(tmp, "Web"), "analysis.json");
  await fs.writeFile(f, JSON.stringify(a));
  const r = run(["--stage", "validate"]);
  assert.equal(r.status, 0, r.stderr);
  const after = JSON.parse(await fs.readFile(f, "utf8"));
  assert.deepEqual([after.disId, after.pageUrl, after.brand], ["DIS-WB-0001", "https://real.example/", "Real Brand"]);
});

test("config: 参照元URLは原本レジストリに一致（BANNER LIBRARY・Banner Matome・GDWEB・IKESAI）", async () => {
  const cfg = await loadConfig();
  const url = (k) => cfg.sources.find((s) => s.key === k).listUrl;
  assert.equal(url("banner-library"), "https://design-library.jp/");
  assert.equal(url("banner-matome"), "http://bannermatome.com/");
  assert.equal(url("gdweb"), "https://www.gdweb.co.jp/");
  assert.equal(url("ikesai"), "https://www.ikesai.com/");
});

test("capture: SPの撮影幅は375px（原本のLP取り込み手順）", async () => {
  const src = await fs.readFile(path.join(here, "lib/capture.mjs"), "utf8");
  assert.ok(src.includes('["sp", { width: 375'));
});

test("captureFullPage + checkAssetSet: 原本の形（01_Normal_Images／02_Notion_Images、6＋4枚、幅・サイズ基準）で撮影でき、スマホ用設定のないページでもSPは375px幅になる", async () => {
  const http = await import("node:http");
  const { captureFullPage } = await import("./lib/capture.mjs");
  const { checkAssetSet } = await import("./lib/asset-check.mjs");
  const html = '<!doctype html><meta charset=utf-8><style>body{margin:0;font:40px sans-serif}section{height:1100px;display:flex;align-items:center;justify-content:center}</style>' + ["#e84", "#4a8", "#48e"].map((c, i) => `<section style="background:${c}">S${i}</section>`).join("");
  const server = http.createServer((q, r) => { r.setHeader("content-type", "text/html; charset=utf-8"); r.end(html); });
  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  try {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-cap-"));
    const id = "DIS-WB-20261109";
    const files = await captureFullPage(`http://127.0.0.1:${server.address().port}/`, tmp, { id });
    const rels = files.map((f) => f.rel);
    for (const k of ["PC_full", "PC_first_view", "PC_sections", "SP_full", "SP_first_view", "SP_sections"]) assert.ok(rels.includes(`01_Normal_Images/${id}_${k}.png`), k);
    for (const k of ["PC_first_view", "PC_sections", "SP_first_view", "SP_sections"]) assert.ok(rels.includes(`02_Notion_Images/${id}_${k}_notion.jpg`), k);
    assert.ok(rels.some((r) => /^01_Normal_Images\/sections\/pc_01\.jpg$/.test(r)) && rels.some((r) => /^01_Normal_Images\/sections\/sp_01\.jpg$/.test(r)));
    assert.ok(files.warnings.some((w) => w.includes("再撮影"))); // スマホ用の設定がなく980px幅になったため
    assert.deepEqual(await checkAssetSet(tmp, { id, media: "web" }), { ok: true, errors: [], warnings: [] });
    await fs.rm(path.join(tmp, `01_Normal_Images/${id}_SP_first_view.png`)); // 欠けを検出できること
    const ng = await checkAssetSet(tmp, { id, media: "web" });
    assert.equal(ng.ok, false); assert.match(ng.errors[0], /SP_first_view/);
  } finally { server.close(); }
});

test("captureFullPage + checkAssetSet: PCのみ／SPのみ（devices）では、片方だけ撮影・検査し、SP専用URL（spUrl）はSPの撮影だけに使う", async () => {
  const http = await import("node:http");
  const { captureFullPage } = await import("./lib/capture.mjs");
  const { checkAssetSet } = await import("./lib/asset-check.mjs");
  const page = (t) => `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width"><style>body{margin:0;font:40px sans-serif}section{height:1100px;display:flex;align-items:center;justify-content:center}</style>${["#e84", "#4a8", "#48e"].map((c) => `<section style="background:${c}">${t}</section>`).join("")}`;
  const hits = [];
  const server = http.createServer((q, r) => { hits.push(q.url); r.setHeader("content-type", "text/html; charset=utf-8"); r.end(page(q.url)); });
  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const id = "DIS-WB-20261110";
    const pcOnly = await fs.mkdtemp(path.join(os.tmpdir(), "dis-pc-"));
    const f1 = await captureFullPage(`${base}/pc`, pcOnly, { id, targets: ["pc"] });
    assert.ok(f1.every((f) => !/SP_|sp_/.test(f.rel)) && f1.some((f) => f.rel.includes("PC_full")));
    assert.equal((await checkAssetSet(pcOnly, { id, media: "web", devices: ["pc"] })).ok, true);
    assert.equal((await checkAssetSet(pcOnly, { id, media: "web" })).ok, false); // 両方が必要な通常の案件では不足

    const spOnly = await fs.mkdtemp(path.join(os.tmpdir(), "dis-sp-"));
    const f2 = await captureFullPage(`${base}/sp`, spOnly, { id, targets: ["sp"] });
    assert.ok(f2.every((f) => !/PC_|pc_/.test(f.rel)) && f2.some((f) => f.rel.includes("SP_full")));
    assert.equal((await checkAssetSet(spOnly, { id, media: "web", devices: ["sp"] })).ok, true);

    hits.length = 0;
    const both = await fs.mkdtemp(path.join(os.tmpdir(), "dis-both-"));
    await captureFullPage(`${base}/pc`, both, { id, spUrl: `${base}/sp` });
    assert.ok(hits.includes("/pc") && hits.includes("/sp")); // PCは/pc、SPは/sp
    assert.equal((await checkAssetSet(both, { id, media: "web" })).ok, true);
  } finally { server.close(); }
});

test("checkAssetSet(banner): 原本とNotion用JPEGが必要", async () => {
  const { checkAssetSet } = await import("./lib/asset-check.mjs");
  const sharp = (await import("sharp")).default;
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-bn-chk-"));
  assert.equal((await checkAssetSet(tmp, { id: "X", media: "banner" })).ok, false);
  await fs.mkdir(path.join(tmp, "01_Normal_Images")); await fs.mkdir(path.join(tmp, "02_Notion_Images"));
  const img = await sharp({ create: { width: 300, height: 250, channels: 3, background: "#f00" } });
  await img.clone().png().toFile(path.join(tmp, "01_Normal_Images/banner.png"));
  await img.clone().jpeg().toFile(path.join(tmp, "02_Notion_Images/banner_notion.jpg"));
  assert.equal((await checkAssetSet(tmp, { id: "X", media: "banner" })).ok, true);
});

test("toNotionJpeg: 約720px幅（拡大しない）・5MB未満", async () => {
  const { toNotionJpeg } = await import("./lib/capture.mjs");
  const sharp = (await import("sharp")).default;
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-nj-"));
  await sharp({ create: { width: 1440, height: 3000, channels: 3, background: "#369" } }).png().toFile(path.join(tmp, "a.png"));
  await toNotionJpeg(path.join(tmp, "a.png"), path.join(tmp, "a.jpg"));
  const m = await sharp(path.join(tmp, "a.jpg")).metadata();
  assert.equal(m.width, 720);
  await sharp({ create: { width: 375, height: 800, channels: 3, background: "#369" } }).png().toFile(path.join(tmp, "b.png"));
  await toNotionJpeg(path.join(tmp, "b.png"), path.join(tmp, "b.jpg"));
  assert.equal((await sharp(path.join(tmp, "b.jpg")).metadata()).width, 375);
  assert.ok((await fs.stat(path.join(tmp, "a.jpg"))).size < 5 * 1024 * 1024);
});

test("migrate v1→v2: 登録済み6件が、原本の9軸・注釈・検証を満たす形に移行できる（旧分析は変更しない）", async () => {
  const { migrate, bboxFromRef } = await import("./migrate-v1-to-v2.mjs");
  const root = path.resolve(here, "../..");
  const overlays = JSON.parse(await fs.readFile(path.join(here, "migration/overlays.json"), "utf8"));
  assert.equal(Object.keys(overlays).length, 6);
  for (const [id, ov] of Object.entries(overlays)) {
    const date = id.endsWith("20261107") ? "2026-11-07" : "2026-11-08";
    const v1 = JSON.parse(await fs.readFile(path.join(root, "candidates/dis", date, `${id}.analysis.json`), "utf8"));
    const before = JSON.stringify(v1);
    const { v2, annotations } = migrate(v1, ov, { now: new Date("2026-11-09T00:00:00Z") });
    assert.deepEqual(validateAnalysis(v2).errors, [], id);
    assert.deepEqual(validateAnnotations(annotations, v2).errors, [], id);
    assert.equal(JSON.stringify(v1), before); // 旧分析は変更しない
    assert.equal(v2.units.length, v1.units.length);
    assert.deepEqual(v2.axes.map((x) => x.key), AXIS_KEYS);
    assert.ok(v2.axes.every((x) => x.score <= 5));
    // 統合した「配色・可読性」は、旧2軸の平均の切り捨て
    const o = (n) => v1.axes.find((x) => x.axis === n).score;
    assert.equal(v2.axes.find((x) => x.key === "color_legibility").score, Math.floor((o("配色") + o("タイポグラフィ")) / 2));
    // 保存済みの出力が、最新の移行結果と一致している
    const saved = JSON.parse(await fs.readFile(path.join(root, "candidates/dis", date, `${id}.v2.analysis.json`), "utf8"));
    assert.deepEqual(saved.axes, v2.axes);
  }
  assert.deepEqual(bboxFromRef("pc_02 下部〜pc_03 上部"), { image: "pc_02.jpg", bbox: { x: 0, y: 0.6, w: 1, h: 0.4 } });
  assert.deepEqual(bboxFromRef("PC pc_01 最上部／SP sp_01 最上部").bbox, { x: 0, y: 0, w: 1, h: 0.15 });
  assert.equal(bboxFromRef("PC 後半（ピンクのパネル）"), null);
});

test("supplement: 台帳の実URL・IDで検証し、既存を触らず新規サブフォルダ向けの4ファイルを作る／書込みは三重ガード", async () => {
  const { buildSupplement, SUBDIR } = await import("./supplement.mjs");
  const root = path.resolve(here, "../..");
  const ledger = JSON.parse(await fs.readFile(path.join(root, "data/dis-ledger.json"), "utf8"));
  const legacy = ledger.entries.filter((e) => /-\d{8}$/.test(e.disId)); // v2ファイルがあるのは、旧形式（日付ID）の登録済み6件
  assert.equal(legacy.length, 6);
  for (const e of legacy) {
    const base = path.join(root, "candidates/dis", e.date, e.disId);
    const a = JSON.parse(await fs.readFile(`${base}.v2.analysis.json`, "utf8"));
    const n = JSON.parse(await fs.readFile(`${base}.v2.annotations.json`, "utf8"));
    const s = buildSupplement(e, a, n);
    assert.deepEqual(s.errors, [], e.disId);
    assert.equal(s.files.length, 4);
    assert.equal(JSON.parse(s.files[0].body).pageUrl, e.pageUrl);
    assert.ok(s.remoteDir.startsWith(e.dropbox.folder + "/") && s.remoteDir.endsWith(SUBDIR));
    assert.ok(!e.dropbox.uploaded.some((u) => u.startsWith(s.remoteDir))); // 既存ファイルと衝突しない
  }
  const r = spawnSync("node", [path.join(here, "supplement.mjs"), "--apply"], { env: { ...process.env, DRY_RUN: "true", DIS_ENABLE_WRITES: "" }, encoding: "utf8" });
  assert.match(r.stdout, /ドライラン/);
});

test("probe-all: 見える／要調整／見えない（403・robots禁止・通信エラー）を判定し、回避しない", async () => {
  const { probeSource, formatTable } = await import("./probe-all.mjs");
  const mk = (map, robots = true) => ({ robots: async () => robots, get: async (u) => { const r = map[u]; if (r instanceof Error) throw r; return r || { ok: false, status: 404, text: "" }; } });
  const src = { key: "x", media: "web", listUrl: "https://ex.test/list/", detailPathRegex: "^/work/" };
  const html = '<a href="/work/a1/">a</a><a href="/work/a2/">b</a>';
  assert.equal((await probeSource(src, mk({ "https://ex.test/list/": { ok: true, status: 200, text: html }, "https://ex.test/work/a1/": { ok: true, status: 200, text: "x" } }))).verdict, "見える");
  assert.equal((await probeSource(src, mk({ "https://ex.test/list/": { ok: true, status: 200, text: "<p>none</p>" } }))).verdict, "要調整");
  const r403 = await probeSource(src, mk({ "https://ex.test/list/": { ok: false, status: 403, text: "" } }));
  assert.equal(r403.verdict, "見えない"); assert.match(r403.note, /回避しない/);
  assert.equal((await probeSource(src, mk({}, false))).note, "robots.txtで禁止");
  assert.equal((await probeSource(src, mk({ "https://ex.test/list/": new Error("ECONNRESET") }))).verdict, "見えない");
  assert.match(formatTable([{ key: "x", media: "web", enabled: true, listStatus: "OK", links: 2, detailStatus: "OK", verdict: "見える", note: "" }]), /見える/);
});

test("manual: URL指定の候補を作り、重複・ID衝突だけ確認して選定する（基準は免除・拒否は回避しない）", async () => {
  const { buildManualCandidate, selectManual } = await import("./lib/manual.mjs");
  const html = '<html><head><title>テストLP｜Site</title><meta property="og:title" content="テストLP"><meta property="og:image" content="/ogp.png"></head></html>';
  const getter = (resp, robots = true) => ({ robots: async () => robots, get: async () => resp });
  const c = await buildManualCandidate("https://ex.test/lp/", "lp", getter({ ok: true, status: 200, text: html }));
  assert.equal(c.manual, true); assert.equal(c.pageUrl, "https://ex.test/lp/"); assert.equal(c.imageUrl, "https://ex.test/ogp.png"); assert.equal(c.brand, "テストLP");
  await assert.rejects(buildManualCandidate("https://ex.test/", "lp", getter({ ok: false, status: 403, text: "" })), /回避しません/);
  await assert.rejects(buildManualCandidate("https://ex.test/", "lp", getter(null, false)), /robots/);
  await assert.rejects(buildManualCandidate("ftp://ex.test/", "lp"), /http/);
  const b = await buildManualCandidate("https://ex.test/a/banner.png", "banner");
  assert.equal(b.imageUrl, "https://ex.test/a/banner.png");
  const ok = selectManual(c, { dupCheck: () => ({ duplicate: false }) });
  assert.equal(ok.selected.disId, null); assert.equal(ok.selected.manual, true); // IDは撮影/テンプレート時に連番で採番
  assert.match(selectManual(c, { dupCheck: () => ({ duplicate: true, reason: "同一URL" }) }).skippedReason, /重複/);
});

test("ids: 連番ID（媒体ごと0001から）。旧形式は連番に含めず、台帳と作業中の予約の最大値+1。欠番は再利用しない", async () => {
  const { formatDisId, nextSerial, isSerialId, reservedIdsFromOutputs } = await import("./lib/ids.mjs");
  assert.equal(formatDisId("DIS", "LP", 7), "DIS-LP-0007");
  assert.throws(() => formatDisId("DIS", "LP", 0));
  assert.equal(isSerialId("DIS-LP-0001", "DIS", "LP"), true);
  assert.equal(isSerialId("DIS-LP-20261107", "DIS", "LP"), false);
  const legacy = [{ disId: "DIS-LP-20261107" }, { disId: "DIS-BN-20261107" }];
  assert.equal(nextSerial({ ledgerEntries: legacy, prefix: "DIS", code: "LP" }), 1);
  assert.equal(nextSerial({ ledgerEntries: [...legacy, { disId: "DIS-LP-0003" }], prefix: "DIS", code: "LP" }), 4);
  assert.equal(nextSerial({ ledgerEntries: [{ disId: "DIS-LP-0001" }], reservedIds: ["DIS-LP-0005"], prefix: "DIS", code: "LP" }), 6);
  assert.equal(nextSerial({ ledgerEntries: [{ disId: "DIS-LP-0009" }], prefix: "DIS", code: "BN" }), 1); // 媒体ごと
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-ids-"));
  await fs.mkdir(path.join(tmp, "2030-01-01/lp"), { recursive: true });
  await fs.writeFile(path.join(tmp, "2030-01-01/lp/selection.json"), JSON.stringify({ selected: { disId: "DIS-LP-0002" } }));
  assert.deepEqual(await reservedIdsFromOutputs(tmp, "lp"), ["DIS-LP-0002"]);
  assert.deepEqual(await reservedIdsFromOutputs(tmp, "web"), []);
});

test("連番ID: 同じ日に手動指定（--url）を2件採番しても衝突せず、作業フォルダも分かれる", async () => {
  const { formatDisId } = await import("./lib/ids.mjs");
  assert.equal(formatDisId("DIS", "WB", 1), "DIS-WB-0001");
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-serial-"));
  const ids = [];
  const run = (url, stage, date = "2026-11-10") => spawnSync(process.execPath, [path.join(here, "run.mjs"), "--url", url, "--out", path.join(tmp, "out"), "--ledger", path.join(tmp, "l.json"), "--date", date, "--media", "banner", "--stage", stage], { env: { ...process.env, DRY_RUN: "true", DIS_ENABLE_WRITES: "" }, encoding: "utf8" });
  for (const [u, date] of [["https://ex.test/a/1.png", "2026-11-10"], ["https://ex.test/a/2.png", "2026-11-10"], ["https://ex.test/a/3.png", "2026-11-11"]]) {
    const r = run(u, "collect,select,template", date);
    assert.equal(r.status, 0, r.stderr);
    const dirs = (await fs.readdir(path.join(tmp, "out", date))).filter((x) => x.startsWith("banner-url-"));
    const sels = await Promise.all(dirs.map(async (x) => JSON.parse(await fs.readFile(path.join(tmp, "out", date, x, "selection.json"), "utf8")).selected));
    ids.push(sels.find((x) => x.pageUrl === u).disId);
  }
  assert.deepEqual(ids, ["DIS-BN-0001", "DIS-BN-0002", "DIS-BN-0003"]);
  // 同じURLを再実行しても、番号は変わらない（採番は1回だけ）
  const again = run("https://ex.test/a/1.png", "collect,select,template");
  assert.equal(again.status, 0, again.stderr);
  assert.equal(JSON.parse(again.stdout).media.banner.stages.disId, undefined);
});

test("manual: まとめサイト（rdlp）の紹介ページが渡されたら実LPのURLを対象にする。他のまとめサイトは実URLを求める", async () => {
  const { buildManualCandidate } = await import("./lib/manual.mjs");
  const sources = [{ key: "rdlp", name: "LPアーカイブ", listUrl: "https://rdlp.jp/lp-archive/", parser: "rdlp" }, { key: "wdc-lp", name: "WDC", listUrl: "https://lp.webdesignclip.com/" }];
  const html = '<meta property="og:title" content="KAKEDASHIのLPデザイン"><a class="url_check" href="https://real.example/lp/"><img src="/t.jpg"></a>';
  const getter = { robots: async () => true, get: async () => ({ ok: true, status: 200, text: html }) };
  const c = await buildManualCandidate("https://rdlp.jp/archives/otherdesign/lp/229605", "lp", getter, sources);
  assert.equal(c.pageUrl, "https://real.example/lp/"); assert.equal(c.sourceDetailUrl, "https://rdlp.jp/archives/otherdesign/lp/229605"); assert.equal(c.sourceKey, "rdlp");
  await assert.rejects(buildManualCandidate("https://lp.webdesignclip.com/x/", "lp", getter, sources), /実際/);
  const none = { robots: async () => true, get: async () => ({ ok: true, status: 200, text: "<p>x</p>" }) };
  await assert.rejects(buildManualCandidate("https://rdlp.jp/archives/a/1", "lp", none, sources), /取り出せません/);
  const direct = await buildManualCandidate("https://real.example/lp/", "lp", { robots: async () => true, get: async () => ({ ok: true, status: 200, text: "<title>X</title>" }) }, sources);
  assert.equal(direct.pageUrl, "https://real.example/lp/");
});

test("archive: 紹介ページの全体画像(full_N)だけを取り出し、PC/SPの一式を作る（関連作品のサムネイルは対象外・回避しない）", async () => {
  const { parseArchiveFullImages, captureFromArchive } = await import("./lib/capture.mjs");
  const sharp = (await import("sharp")).default;
  const html = '<img src="/image/lp-archive/104201/full_1.jpg.webp"><img src="/image/lp-archive/104201/full_2.jpg.webp"><img src="https://rdlp.jp/image/lp-archive/104167/200x400.jpg.webp"><img src="/image/lp-archive/104167/full_1.jpg.webp">';
  const imgs = parseArchiveFullImages(html, "https://rdlp.jp/archives/otherdesign/lp/229605");
  assert.deepEqual(imgs.map((i) => i.url), ["https://rdlp.jp/image/lp-archive/104201/full_1.jpg.webp", "https://rdlp.jp/image/lp-archive/104201/full_2.jpg.webp"]);
  assert.deepEqual(parseArchiveFullImages("<p>x</p>", "https://rdlp.jp/a/"), []);
  const mk = async (w, h) => sharp({ create: { width: w, height: h, channels: 3, background: "#c33" } }).png().toBuffer();
  const pc = await mk(1200, 4000), sp = await mk(750, 6000);
  const fetchImpl = async (u) => {
    if (u.endsWith("/229605")) return { ok: true, status: 200, text: async () => html };
    const b = u.includes("full_1") ? pc : sp;
    return { ok: true, status: 200, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) };
  };
  const out = await fs.mkdtemp(path.join(os.tmpdir(), "dis-arch-"));
  const files = await captureFromArchive("https://rdlp.jp/archives/otherdesign/lp/229605", out, { id: "DIS-LP-0001", fetchImpl });
  assert.ok(files.some((f) => f.rel === "01_Normal_Images/DIS-LP-0001_PC_full.png") && files.some((f) => f.rel === "01_Normal_Images/DIS-LP-0001_SP_full.png"));
  assert.ok(files.warnings.some((w) => /アーカイブ掲載の画像/.test(w)));
  const { checkAssetSet } = await import("./lib/asset-check.mjs");
  assert.equal((await checkAssetSet(out, { id: "DIS-LP-0001", media: "lp", archive: true })).ok, true);
  assert.equal((await checkAssetSet(out, { id: "DIS-LP-0001", media: "lp" })).ok, false); // SPが750pxのため、通常の基準では不足（アーカイブ時のみ警告扱い）
  const denied = async () => ({ ok: false, status: 403, text: async () => "" });
  await assert.rejects(captureFromArchive("https://rdlp.jp/a/", out, { id: "X", fetchImpl: denied }), /回避しない/);
});

test("url-capture.sh: 書込みを無効に固定し、媒体・URL・アーカイブ指定からコマンドを組み立てる。不正な入力は実行しない", async () => {
  const sh = path.join(here, "url-capture.sh");
  const base = { ...process.env, DIS_NOTIFY: "0", DIS_NO_GUI: "1", DIS_NO_OPEN: "1", DIS_ENABLE_WRITES: "true", DRY_RUN: "false" };
  const run = (env) => spawnSync("bash", [sh], { env: { ...base, ...env }, encoding: "utf8", input: "" });
  const ok = run({ DIS_PRINT_ONLY: "1", DIS_MEDIA: "lp", DIS_URL: " https://rdlp.jp/archives/otherdesign/lp/229605 ", DIS_FROM_ARCHIVE: "1" });
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  assert.match(ok.stdout, /--media lp --url "https:\/\/rdlp\.jp\/archives\/otherdesign\/lp\/229605" --from-archive --stage collect,select,capture,template --capture/);
  const guard = run({ DIS_MEDIA: "web", DIS_URL: "https://ex.test/", DIS_RUN_CMD: 'echo "W=${DIS_ENABLE_WRITES:-unset} D=$DRY_RUN"' });
  assert.match(guard.stdout, /W=unset D=true/);
  assert.notEqual(run({ DIS_MEDIA: "lp", DIS_URL: "javascript:alert(1)" }).status, 0);
  assert.notEqual(run({ DIS_MEDIA: "movie", DIS_URL: "https://ex.test/" }).status, 0);
  const fail = run({ DIS_MEDIA: "lp", DIS_URL: "https://ex.test/", DIS_RUN_CMD: "exit 7" });
  assert.equal(fail.status, 7);
  const src = await fs.readFile(sh, "utf8");
  assert.ok(!/\$[A-Za-z_]+[^\x00-\x7F]/.test(src.replace(/\$\{[^}]*\}/g, "")), "bash 3.2: $VAR の直後に日本語を置かない（${VAR}を使う）");
});

test("library: 媒体別フォルダ(LP/Banner/Web)に連番_日付_ブランドで並び、item.json・INDEX.mdで一覧できる。自動も手動も同じ連番", async () => {
  const { itemFolderName, safeBrand, itemRelDir, writeIndex, reservedFromLibrary } = await import("./lib/library.mjs");
  assert.equal(itemFolderName({ disId: "DIS-LP-0001", date: "2026-11-10", brand: "KAKEDASHIのLPデザイン" }), "0001_20261110_KAKEDASHIのLPデザイン");
  assert.equal(safeBrand('A/B: C*?"<>|  D'), "A_B_C_D");
  assert.equal(Array.from(safeBrand("あ".repeat(50))).length, 24);
  assert.equal(safeBrand("///"), "untitled");
  const cfg = await loadConfig();
  assert.deepEqual(["lp", "banner", "web"].map((m) => cfg.media[m].localFolder), ["LP", "Banner", "Web"]);
  assert.equal(itemRelDir(cfg, "banner", { disId: "DIS-BN-0002", date: "2026-11-10", brand: "X" }), path.join("Banner", "0002_20261110_X"));
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-lib-"));
  const mkItem = async (folder, name, item, extra = {}) => {
    const d = path.join(tmp, folder, name); await fs.mkdir(d, { recursive: true });
    await fs.writeFile(path.join(d, "item.json"), JSON.stringify(item));
    for (const [f, c] of Object.entries(extra)) { await fs.mkdir(path.dirname(path.join(d, f)), { recursive: true }); await fs.writeFile(path.join(d, f), c); }
  };
  await mkItem("LP", "0001_20261110_A", { disId: "DIS-LP-0001", media: "lp", date: "2026-11-10", mode: "手動", brand: "A", pageUrl: "https://a/" }, { "files/x": "1", "analysis.md": "m" });
  await mkItem("LP", "0002_20261110_B", { disId: "DIS-LP-0002", media: "lp", date: "2026-11-10", mode: "自動", brand: "B", pageUrl: "https://b/" });
  assert.deepEqual(await reservedFromLibrary(tmp, cfg, "lp"), ["DIS-LP-0001", "DIS-LP-0002"]);
  const rows = await writeIndex(tmp, cfg, { entries: [{ disId: "DIS-LP-0001" }] });
  assert.deepEqual(rows.map((r) => [r.disId, r.status, r.mode]), [["DIS-LP-0001", "登録済み", "手動"], ["DIS-LP-0002", "未撮影", "自動"]]);
  assert.match(await fs.readFile(path.join(tmp, "INDEX.md"), "utf8"), /DIS-LP-0002 \| 2026-11-10 \| lp \| 自動 \| B/);
});

test("archive: 選定済みの案件を後からアーカイブ画像モードに切り替えられる（rdlp由来のLP/Webのみ）", async () => {
  const { applyArchiveMode } = await import("./lib/manual.mjs");
  const sel = { sourceKey: "rdlp" };
  assert.equal(applyArchiveMode(sel, { fromArchive: false, media: "lp" }), false);
  assert.equal(applyArchiveMode(sel, { fromArchive: true, media: "lp" }), true);
  assert.equal(sel.captureMode, "archive");
  assert.equal(applyArchiveMode(sel, { fromArchive: true, media: "lp" }), false); // 切り替え済み
  assert.throws(() => applyArchiveMode({ sourceKey: "x" }, { fromArchive: true, media: "lp" }), /rdlp/);
  assert.throws(() => applyArchiveMode({ sourceKey: "rdlp" }, { fromArchive: true, media: "banner" }), /rdlp/);
});

test("archive: 番号なしの全体画像（full.jpg）1枚でも取り出せ、PCのみの一式を作る（SPなしは警告）", async () => {
  const { parseArchiveFullImages, captureFromArchive } = await import("./lib/capture.mjs");
  const sharp = (await import("sharp")).default;
  const html = '<img src="/image/lp-archive/17012/full.jpg.webp"><img src="https://rdlp.jp/image/lp-archive/17064/200x400.jpg.webp">';
  assert.deepEqual(parseArchiveFullImages(html, "https://rdlp.jp/archives/otherdesign/lp/16359").map((i) => i.url), ["https://rdlp.jp/image/lp-archive/17012/full.jpg.webp"]);
  const png = await sharp({ create: { width: 900, height: 3000, channels: 3, background: "#39c" } }).png().toBuffer();
  const fetchImpl = async (u) => u.includes("/lp/16359") ? { ok: true, status: 200, text: async () => html } : { ok: true, status: 200, arrayBuffer: async () => png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength) };
  const out = await fs.mkdtemp(path.join(os.tmpdir(), "dis-arch1-"));
  const files = await captureFromArchive("https://rdlp.jp/archives/otherdesign/lp/16359", out, { id: "DIS-LP-0001", fetchImpl });
  assert.ok(files.some((f) => f.rel.endsWith("DIS-LP-0001_PC_full.png")));
  assert.ok(!files.some((f) => f.rel.includes("_SP_")));
  assert.ok(files.warnings.some((w) => /1枚だけ/.test(w)));
  const { checkAssetSet } = await import("./lib/asset-check.mjs");
  const ac = await checkAssetSet(out, { id: "DIS-LP-0001", media: "lp", archive: true });
  assert.equal(ac.ok, true, ac.errors.join(";"));
  assert.equal((await checkAssetSet(out, { id: "DIS-LP-0001", media: "lp" })).ok, false); // 通常撮影ではSPが必須
});

test("import-analysis: 案件フォルダへ分析と注釈を取り込む。分析済みは上書きしない（--replaceのみ）", async () => {
  const { importAnalysis } = await import("./import-analysis.mjs");
  const root = path.resolve(here, "../..");
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-imp-"));
  const item = path.join(tmp, "out", "LP", "0001_20261110_X");
  await fs.mkdir(item, { recursive: true });
  await fs.writeFile(path.join(item, "item.json"), JSON.stringify({ disId: "DIS-LP-0001" }));
  await fs.writeFile(path.join(item, "analysis.json"), JSON.stringify({ status: "template" }));
  const opts = { disId: "DIS-LP-0001", outDir: path.join(tmp, "out"), srcDir: path.join(root, "candidates/dis") };
  const r = await importAnalysis(opts);
  assert.equal(r.dir, item);
  const a = JSON.parse(await fs.readFile(path.join(item, "analysis.json"), "utf8"));
  assert.equal(a.status, "complete"); assert.equal(a.disId, "DIS-LP-0001"); assert.equal(a.sectionCoverage.analyzedUnitCount, 6);
  await assert.rejects(importAnalysis(opts), /上書きしません/);
  assert.ok((await importAnalysis({ ...opts, replace: true })).dir);
  await assert.rejects(importAnalysis({ ...opts, disId: "DIS-LP-9999" }), /案件フォルダが見つかりません/);
});

test("選定理由: 手動は「ユーザーが選定」、自動は候補レビューの良い点＋6項目の点数が自動で入る。空のまま検証しても補われる", async () => {
  const { defaultSelectionReason } = await import("./lib/review.mjs");
  assert.equal(defaultSelectionReason({ manual: true }), "良い点: （分析時に記入）（ユーザーが選定）");
  assert.match(defaultSelectionReason({ manual: true, captureMode: "archive" }), /^良い点: （分析時に記入）（ユーザーが選定。実ページは取得できなかったため、LPアーカイブ掲載の画像のみを根拠とする）$/); // 良い点が先頭、注記は最後
  // 「良い点」が未記入のままでは、検証が通らない
  const base = completeAnalysis(); base.selectionReason = defaultSelectionReason({ manual: true });
  assert.ok(validateAnalysis(base).errors.some((e) => /良い点/.test(e)));
  base.selectionReason = "良い点: 見出しの型が統一され、再現しやすい。（ユーザーが選定）";
  assert.equal(validateAnalysis(base).ok, true);
  const auto = defaultSelectionReason({ reviewReason: "見出しの型が明快で、再現しやすい", reviewTotal: 15, reviewCriteria: { clarity: 3, uniqueness: 2, reproducibility: 3, practicality: 3, materials: 2, sourcing: 2 } });
  assert.match(auto, /見出しの型が明快で、再現しやすい（選定評価 15\/18: 構成の明快さ 3・独自性・再発見性 2・再現可能性 3/);
  assert.match(defaultSelectionReason({ score: 72 }), /機械的スコア 72\/100/);
  assert.equal(emptyAnalysis({ media: "lp", disId: "X", pageUrl: "u", brand: "b", selectionReason: "理由" }).selectionReason, "理由");
});

test("cbs-draft: DISの分析から、CBS用ナレッジの下書きと28章の下書きを作る（LP番号は対応表から、評価点は別に持ち、未同期）", async () => {
  const { buildKnowledgeDraft, buildLp28Seed } = await import("./cbs-draft.mjs");
  const a = completeAnalysis();
  const rel = { disId: "DIS-LP-0009", relation: "reserved_for_library", libraryId: "LP-0300", establishedAt: "2026-11-10", canonicalKey: "rdlp:1" };
  const sizes = { pc_full: { width: 1000, height: 5000 }, sp_full: { width: 400, height: 9000 } };
  const item = { disId: "DIS-LP-0009", sourceDetailUrl: "https://rdlp.jp/archives/otherdesign/lp/1", sourceName: "LPアーカイブ", date: "2026-11-10" };
  const d = buildKnowledgeDraft({ a, item, rel, sizes, dropboxFolder: "/x" });
  assert.equal(d.id, "LP-0300");
  assert.match(d.id, /^LP-\d{4}$/);
  assert.equal(d.cbs_sync.status, "draft_from_dis");
  assert.equal(d.cbs_sync.actual_cbs_import, "not_synced");
  assert.equal(d.funnel_structure.length, a.units.length);
  assert.equal(d.dis_evaluation.axes.length, a.axes.length); // DISの9軸は、別の欄に、方法つきで持つ
  assert.ok(d.dis_evaluation.note.includes("別の物差し"));
  const md = buildLp28Seed({ a, item, rel, sizes, files: ["files/x.png"], dropboxFolder: "/x" });
  assert.match(md, /^# LP-0300｜/);
  assert.match(md, /## 3\. Section位置索引/);
  assert.match(md, /## 8\. 全Section分析/);
  assert.match(md, /## 未作成の章/);
  assert.match(md, /ライブラリー未登録|なし（ライブラリー未登録/);
});

test("register-lp28: 28章のMarkdownを、Part1〜4に分け、表は表ブロック、画像は目印のブロックにする", async () => {
  const { mdToBlocks, splitParts } = await import("./register-lp28.mjs");
  const md = "# T\n\n![サムネ](images/a.jpg)\n\n| 項目 | 内容 |\n| --- | --- |\n| A | **B** |\n\n---\n\n## 8. 全Section分析\n\n### Section 01｜x\n\n1. 一\n2. 二\n\n### Section 04｜y\n\n- 点\n\n## 9. コピー\n\n> 注\n\n段落";
  const p = splitParts(md);
  assert.match(p.part1, /サムネ/); assert.match(p.part2, /Section 01/); assert.match(p.part3, /Section 04/); assert.match(p.part4, /^## 9\./);
  const b = mdToBlocks(p.part1);
  assert.equal(b[0].__image.rel, "images/a.jpg"); // 先頭のH1は省く
  const tb = b.find((x) => x.type === "table");
  assert.equal(tb.table.table_width, 2); assert.equal(tb.table.children.length, 2); // 区切り行は除く
  assert.equal(tb.table.children[1].table_row.cells[1][0].text.content, "B"); // 太字の印は外す
  assert.ok(b.some((x) => x.type === "divider"));
  assert.deepEqual(mdToBlocks(p.part2).map((x) => x.type), ["heading_2", "heading_3", "numbered_list_item", "numbered_list_item"]);
  assert.deepEqual(mdToBlocks(p.part4).map((x) => x.type), ["heading_2", "quote", "paragraph"]);
  const long = mdToBlocks("あ".repeat(4000))[0].paragraph.rich_text;
  assert.ok(long.length >= 3 && long.every((r) => r.text.content.length <= 1900)); // 2000文字の上限に収める（切り捨てない）
  assert.throws(() => splitParts("## 1. a"), /章8/);
});

test("外部同期: 登録の時点で、分析内の外部同期が「登録済み・保存済み」になる（CBSは対象外のまま）", async () => {
  const { withRegisteredSync, analysisToMarkdown } = await import("./lib/analysis-schema.mjs");
  const a = completeAnalysis();
  const b = withRegisteredSync(a, "2026-11-10");
  assert.match(b.externalSync.notion, /^登録処理済み（2026-11-10。同じ参考URLの既存ページがある場合は新規作成せず/);
  assert.equal(b.externalSync.dropbox, "保存済み（2026-11-10）");
  assert.equal(b.externalSync.cbs, a.externalSync.cbs);
  assert.match(analysisToMarkdown(b), /Notion=登録処理済み（2026-11-10。.*） ／ Dropbox=保存済み（2026-11-10）/);
  assert.notEqual(a.externalSync.notion, b.externalSync.notion); // 元は変更しない
});

test("crop: 意味ごと（Sectionの種類つきのファイル名）に切り出す。境界は余白に吸着し、機械的な分割（sections/）は残る", async () => {
  const { cropSections, snapBoundary, rowVariance, ROLE_TYPES, SECTION_DIR } = await import("./lib/crop.mjs");
  const sharp = (await import("sharp")).default;
  // 400x1000: 0-300 赤の模様, 300-320 白(余白), 320-700 青の模様, 700-720 白, 720-1000 緑の模様
  const W = 400, H = 1000;
  const raw = Buffer.alloc(W * H * 3, 255);
  const paint = (y0, y1, rgb) => { for (let y = y0; y < y1; y++) for (let x = 0; x < W; x++) { const stripe = (x + y) % 40 < 20; const i = (y * W + x) * 3; const c = stripe ? rgb : rgb.map((v) => v * 0.4); raw[i] = c[0]; raw[i + 1] = c[1]; raw[i + 2] = c[2]; } };
  paint(0, 300, [220, 40, 40]); paint(320, 700, [40, 40, 220]); paint(720, 1000, [40, 200, 40]);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-crop-"));
  const normal = path.join(tmp, "files", "01_Normal_Images");
  await fs.mkdir(path.join(normal, "sections"), { recursive: true });
  await sharp(raw, { raw: { width: W, height: H, channels: 3 } }).png().toFile(path.join(normal, "DIS-LP-0009_PC_full.png"));
  await fs.writeFile(path.join(normal, "sections", "pc_01.jpg"), "x"); // 既存の機械的な分割
  // 目測の境界は、実際の余白（300〜320, 700〜720）から少しずれている（0.31 / 0.69）
  const analysis = { units: [
    { id: "U1", roleType: "FV", regions: { pc: { y0: 0, y1: 0.31 } } },
    { id: "U2", roleType: "悩み提起", regions: { pc: { y0: 0.31, y1: 0.71 } } },
    { id: "U3", roleType: "CTA", regions: { pc: { y0: 0.71, y1: 1 } } },
    { id: "U4", roleType: "その他" }, // regions なし → 切り出さない
  ] };
  const { produced, warnings } = await cropSections(tmp, analysis, { id: "DIS-LP-0009" });
  assert.deepEqual(produced.map((p) => path.basename(p.local)), ["pc_01_FV.png", "pc_02_悩み提起.png", "pc_03_CTA.png"]);
  assert.deepEqual(warnings, []);
  const h = await Promise.all(produced.map(async (p) => (await sharp(p.local).metadata()).height));
  assert.equal(h.reduce((a, b) => a + b, 0), H); // 隙間も重なりもなく、全体を覆う
  assert.ok(produced[0].y1 >= 295 && produced[0].y1 <= 325, `境界が余白に吸着: ${produced[0].y1}`); // 300〜320の余白付近
  assert.ok(produced[1].y1 >= 695 && produced[1].y1 <= 725, `境界が余白に吸着: ${produced[1].y1}`);
  assert.equal(produced[0].y1, produced[1].y0); // 隣り合うSectionの境界は、1つだけ
  assert.equal(produced[0].rel, `01_Normal_Images/${SECTION_DIR}/pc_01_FV.png`);
  assert.equal(await fs.readFile(path.join(normal, "sections", "pc_01.jpg"), "utf8"), "x"); // 機械的な分割は、そのまま残る
  assert.ok(ROLE_TYPES.includes("FV") && ROLE_TYPES.includes("悩み提起") && ROLE_TYPES.includes("共感"));
  const st = await rowVariance(path.join(normal, "DIS-LP-0009_PC_full.png"));
  assert.equal(snapBoundary(0, st), 0); assert.equal(snapBoundary(1, st), H);
});

test("roleType・regions の検証: 旧形式（キーなし）は通り、キーがあるのに未選択・不正・範囲外はNG", async () => {
  const base = completeAnalysis();
  assert.equal(validateAnalysis(base).ok, true); // 旧形式（roleType なし）
  const a = JSON.parse(JSON.stringify(base));
  a.units[0].roleType = "";
  assert.ok(validateAnalysis(a).errors.some((e) => /roleType/.test(e)));
  a.units[0].roleType = "FV"; a.units[0].regions = { pc: { y0: 0, y1: 0.2 }, sp: { y0: 0, y1: 0 } };
  assert.equal(validateAnalysis(a).ok, true);
  a.units[0].regions = { pc: { y0: 0.5, y1: 0.2 } };
  assert.ok(validateAnalysis(a).errors.some((e) => /regions\.pc/.test(e)));
  const t = emptyAnalysis({ media: "lp", disId: "X", pageUrl: "u", brand: "b" });
  assert.ok(validateAnalysis(t, { requireComplete: false }).errors.some((e) => /roleType/.test(e))); // テンプレートは未選択のため、記入が必要
});

test("crop: 吸着は、近くに余白があるときだけ（上限px）。余白がなければ目測の位置のまま（縦に長いページ・写真と帯の境目でも飛ばない）", async () => {
  const { snapBoundary, rowVariance, cropSections, MAX_SNAP_PX } = await import("./lib/crop.mjs");
  const sharp = (await import("sharp")).default;
  // 幅300・高さ12000（縦に長いページ）。y=3000付近は、写真（模様）から紺の帯に変わる境目で、余白なし。余白の行は、y=3500〜3600にだけある（境界から500px離れている）
  const W = 300, H = 12000;
  const raw = Buffer.alloc(W * H * 3, 255);
  const paint = (y0, y1, f) => { for (let y = y0; y < y1; y++) for (let x = 0; x < W; x++) { const c = f(x, y); const i = (y * W + x) * 3; raw[i] = c[0]; raw[i + 1] = c[1]; raw[i + 2] = c[2]; } };
  paint(0, 3000, (x, y) => ((x * 7 + y * 3) % 50 < 25 ? [200, 120, 60] : [40, 90, 160])); // 写真（模様）
  paint(3000, 3500, () => [20, 30, 110]); // 紺の帯（均一・色が一定）
  paint(3600, H, (x, y) => ((x + y) % 40 < 20 ? [30, 160, 60] : [220, 220, 40]));
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-crop2-"));
  const normal = path.join(tmp, "files", "01_Normal_Images");
  await fs.mkdir(normal, { recursive: true });
  await sharp(raw, { raw: { width: W, height: H, channels: 3 } }).png().toFile(path.join(normal, "DIS-LP-0008_PC_full.png"));
  const st = await rowVariance(path.join(normal, "DIS-LP-0008_PC_full.png"));
  // 写真と帯の境目（y=3000）付近: 余白の行（均一な行）が、上限より遠く（帯の中は均一だが、境目より下側）にある
  const est = 2990 / H; // 目測は、境目の少し手前
  const snapped = snapBoundary(est, st);
  assert.ok(Math.abs(snapped - 2990) <= MAX_SNAP_PX + st.scale, `上限を超えて動いていない: ${snapped}`);
  // 余白が全くない場所（写真の中）では、目測のまま
  assert.equal(snapBoundary(1500 / H, st), 1500);
  // 実際のSection切り出しでも、各Sectionの高さは目測と大きくずれない
  const analysis = { units: [{ id: "U1", roleType: "FV", regions: { pc: { y0: 0, y1: 2990 / H } } }, { id: "U2", roleType: "CTA", regions: { pc: { y0: 2990 / H, y1: 3550 / H } } }, { id: "U3", roleType: "その他", regions: { pc: { y0: 3550 / H, y1: 1 } } }] };
  const { produced } = await cropSections(tmp, analysis, { id: "DIS-LP-0008" });
  const hs = produced.map((p) => p.y1 - p.y0);
  assert.ok(Math.abs(hs[0] - 2990) < 150, `FV: ${hs[0]}`);
  assert.ok(Math.abs(hs[1] - 560) < 200, `CTA: ${hs[1]}（31pxのような極端な縮みがない）`);
  assert.equal(hs.reduce((a, b) => a + b, 0), H);
});

test("supplement-crops: 登録済み案件の既存フォルダに、sections_by_unit/ を新規で追加する計画を作る（既存は触らない・画像がなければ止まる）", async () => {
  const { planCropUpload } = await import("./supplement-crops.mjs");
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-sc-"));
  const dir = path.join(tmp, "files", "01_Normal_Images", "sections_by_unit");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "pc_01_FV.png"), "x"); await fs.writeFile(path.join(dir, "sp_01_FV.png"), "x"); await fs.writeFile(path.join(dir, "index.json"), "[]"); await fs.writeFile(path.join(dir, "memo.txt"), "no");
  const entry = { disId: "DIS-LP-0002", dropbox: { folder: "/d/LP/99_Needs_Review/2026-11-10/dis-daily/DIS-LP-0002" } };
  const plan = await planCropUpload({ entry, itemDir: tmp });
  assert.equal(plan.remoteDir, "/d/LP/99_Needs_Review/2026-11-10/dis-daily/DIS-LP-0002/01_Normal_Images/sections_by_unit");
  assert.deepEqual(plan.files.map((f) => path.basename(f.remote)), ["index.json", "pc_01_FV.png", "sp_01_FV.png"]); // memo.txt は対象外
  assert.ok(plan.files.every((f) => f.remote.startsWith(plan.remoteDir + "/")));
  await assert.rejects(planCropUpload({ entry: {}, itemDir: tmp }), /Dropboxの保存先/);
  await assert.rejects(planCropUpload({ entry, itemDir: path.join(tmp, "none") }), /切り出し画像がありません/);
  const r = spawnSync(process.execPath, [path.join(here, "supplement-crops.mjs"), "--id", "DIS-LP-9999"], { env: { ...process.env, DRY_RUN: "true", DIS_ENABLE_WRITES: "" }, encoding: "utf8" });
  assert.notEqual(r.status, 0); assert.match(r.stderr, /台帳に DIS-LP-9999 がありません/);
});

test("dropbox-client: Dropbox-API-Arg は日本語のパスでもASCIIのみになり、元のJSONに戻る", async () => {
  const { dropboxApiArg } = await import("../lib/dropbox-client.mjs");
  const arg = { path: "/design/DIS-LP-0002/01_Normal_Images/sections_by_unit/pc_03_悩み提起.png", mode: "add", autorename: false, mute: true };
  const h = dropboxApiArg(arg);
  assert.ok(/^[\x20-\x7e]*$/.test(h), "ヘッダーにASCII以外が残っている");
  assert.deepEqual(JSON.parse(h), arg);
  assert.equal(dropboxApiArg({ path: "/a/b.png" }), JSON.stringify({ path: "/a/b.png" })); // ASCIIのみは、従来と同じ
});

test("overview: Sectionごとの切り出しを、ラベルつき1枚の全体図にまとめる（PC優先・なければSP・切り出しがなければ作らない）", async () => {
  const { buildUnitOverview, OVERVIEW_KEY } = await import("./lib/overview.mjs");
  const sharp = (await import("sharp")).default;
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-overview-"));
  const mk = async (name, w, h, rgb) => { const p = path.join(tmp, name); await sharp({ create: { width: w, height: h, channels: 3, background: rgb } }).png().toFile(p); return p; };
  const produced = [
    { unitId: "U1", device: "pc", local: await mk("pc_01.png", 1440, 900, "#cc3333") },
    { unitId: "U1", device: "sp", local: await mk("sp_01.png", 375, 800, "#33cc33") }, // PCがあるので、使わない
    { unitId: "U2", device: "sp", local: await mk("sp_02.png", 375, 1200, "#3333cc") }, // PCがない → SP
    { unitId: "U3", device: "pc", local: await mk("pc_03.png", 1440, 3000, "#cccc33") }, // 縦に長い
  ];
  const analysis = { disId: "DIS-LP-0009", brand: "テスト", units: [{ id: "U1", roleType: "FV" }, { id: "U2", roleType: "共感" }, { id: "U3", roleType: "ベネフィット" }, { id: "U4", roleType: "CTA" }] };
  const r = await buildUnitOverview(tmp, analysis, { id: "DIS-LP-0009", produced });
  assert.equal(r.tiles, 3); // U4 は切り出しなし → 載せない
  assert.equal(r.rel, `02_Notion_Images/DIS-LP-0009_${OVERVIEW_KEY}_notion.jpg`);
  assert.equal(r.local, path.join(tmp, "files", "02_Notion_Images", `DIS-LP-0009_${OVERVIEW_KEY}_notion.jpg`));
  const meta = await sharp(r.local).metadata();
  assert.equal(meta.format, "jpeg");
  assert.equal(meta.width, r.width);
  assert.ok(r.bytes < 5 * 1024 * 1024, "Notionの上限（5MB）未満");
  assert.ok(meta.height >= 340 * 3000 / 1440, "最も縦に長いSectionが、全体に入る");
  assert.equal(await buildUnitOverview(tmp, analysis, { id: "DIS-LP-0009", produced: [] }), null);
});

test("writeDropbox: 既存フォルダは中止／--resume のときだけ、すでにあるファイルをスキップして足りない分を追加（上書きしない）", async () => {
  const { writeDropbox } = await import("./lib/adapters.mjs");
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-resume-"));
  const f = async (n, t) => { const p = path.join(tmp, n); await fs.writeFile(p, t); return p; };
  const plan = [{ local: await f("a.txt", "a"), remote: "/d/DIS/a.txt" }, { local: await f("b.txt", "b"), remote: "/d/DIS/sub/b.txt" }, { local: await f("c.txt", "c"), remote: "/d/DIS/sub/c.txt" }];
  const mkDeps = (existing) => { const calls = { up: [], ens: [] }; return { calls, deps: { pathExists: async (p) => existing.has(p), ensureFolder: async (p) => { calls.ens.push(p); return true; }, uploadFileNoOverwrite: async (p) => { calls.up.push(p); return {}; } } }; };
  const opts = { apply: true };
  const env0 = { DIS_ENABLE_WRITES: process.env.DIS_ENABLE_WRITES, DRY_RUN: process.env.DRY_RUN };
  process.env.DIS_ENABLE_WRITES = "true"; process.env.DRY_RUN = "false";
  try {
    const existing = new Set(["/d/DIS", "/d/DIS/a.txt"]);
    // 既定: フォルダがあれば中止（何も書かない）
    let m = mkDeps(existing);
    assert.equal((await writeDropbox({ folder: "/d/DIS", plan, opts, deps: m.deps })).status, "aborted_folder_exists");
    assert.deepEqual(m.calls.up, []);
    // 再開: a.txt はスキップし、b・c だけ追加
    m = mkDeps(existing);
    const r = await writeDropbox({ folder: "/d/DIS", plan, opts, resume: true, deps: m.deps });
    assert.equal(r.status, "created"); assert.equal(r.resumed, true);
    assert.deepEqual(m.calls.up, ["/d/DIS/sub/b.txt", "/d/DIS/sub/c.txt"]);
    assert.deepEqual(r.skippedExisting, ["/d/DIS/a.txt"]);
    // 台帳で完了済みなら、何もしない
    m = mkDeps(existing);
    assert.equal((await writeDropbox({ folder: "/d/DIS", plan, opts, ledgerDone: true, resume: true, deps: m.deps })).status, "skipped_already_done");
    assert.deepEqual(m.calls.up, []);
  } finally {
    for (const [k, v] of Object.entries(env0)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test("supplement-overview: 登録済み案件に、全体図を新規追加する計画を作る（既存は触らない・全体図がなければ止まる）／Notionの挿入位置を見つける", async () => {
  const { planOverviewUpload, findInsertPoint } = await import("./supplement-overview.mjs");
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-supov-"));
  const dir = path.join(tmp, "files", "02_Notion_Images");
  await fs.mkdir(dir, { recursive: true });
  const entry = { disId: "DIS-LP-0002", dropbox: { folder: "/d/LP/99_Needs_Review/2026-11-10/dis-daily/DIS-LP-0002" }, notion: { pageId: "page-1" } };
  await assert.rejects(() => planOverviewUpload({ entry, itemDir: tmp }), /全体図がありません/);
  await fs.writeFile(path.join(dir, "DIS-LP-0002_PC_units_notion.jpg"), "x");
  const plan = await planOverviewUpload({ entry, itemDir: tmp });
  assert.equal(plan.remote, "/d/LP/99_Needs_Review/2026-11-10/dis-daily/DIS-LP-0002/02_Notion_Images/DIS-LP-0002_PC_units_notion.jpg");
  assert.equal(plan.pageId, "page-1");
  await assert.rejects(() => planOverviewUpload({ entry: { ...entry, dropbox: {} }, itemDir: tmp }), /Dropboxの保存先/);
  await assert.rejects(() => planOverviewUpload({ entry: { ...entry, notion: {} }, itemDir: tmp }), /Notionのページ/);
  const rt = (c) => ({ rich_text: [{ plain_text: c }] });
  const h = { id: "h1", type: "heading_2", heading_2: rt("画像（Notion用の軽量版。正本はDropbox）") };
  const img = (c) => ({ id: "i1", type: "image", image: { caption: [{ plain_text: c }] } });
  assert.deepEqual(findInsertPoint([h, img("PC ファーストビュー")]), { headingId: "h1", exists: false });
  assert.deepEqual(findInsertPoint([h, img("セクション全体図（番号…）"), img("PC ファーストビュー")]), { headingId: "h1", exists: true });
  assert.deepEqual(findInsertPoint([{ id: "p", type: "paragraph", paragraph: rt("x") }]), { headingId: null, exists: false });
  const r = spawnSync(process.execPath, [path.join(here, "supplement-overview.mjs"), "--id", "DIS-LP-9999"], { env: { ...process.env, DRY_RUN: "true", DIS_ENABLE_WRITES: "" }, encoding: "utf8" });
  assert.notEqual(r.status, 0); // 台帳にない案件は止まる
});

test("cbs:export: インデックスにDISの層（9軸・Sectionの種類・再利用原則）が入り、Sectionの型の索引ができる。旧形式のナレッジも壊れない", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-cbsx-"));
  const k = path.join(tmp, "knowledge");
  await fs.mkdir(path.join(k, "lp"), { recursive: true });
  const dis = { id: "LP-0245", mediaType: "LP", title: "DISのLP", primary_appeal: "訴求", industry_tags: ["飲料"], section_patterns: [
    { id: "C01", name: "ファーストビュー", role: "FV", reusable_structure: ["左テキスト＋右写真"], replace_required: ["写真"], rights_status: "reference_only" },
    { id: "C02", name: "悩み", role: "悩み提起", reusable_structure: ["悩みを3つ並べる"], replace_required: ["文言"], rights_status: "reference_only" }],
    reusable_principles: ["色面をずらす"], rights_excluded: ["ロゴ"], analysis_notes: { dis_analysis_ref: "DIS-LP-0001" },
    dis_evaluation: { method: "DIS 9軸", axes: [{ key: "purpose_fit", label: "目的適合", score: 4, confidence: "medium" }] }, cbs_sync: { status: "draft_from_dis" } };
  const legacy = { id: "LP-0215", mediaType: "LP", title: "旧", primary_appeal: "x", section_patterns: [{ id: "C01", name: "価格FV", role: "price_anxiety_reduction_hero", reusable_structure: ["a"], replace_required: ["b"] }] };
  await fs.writeFile(path.join(k, "lp", "LP-0245.json"), JSON.stringify(dis));
  await fs.writeFile(path.join(k, "lp", "LP-0215.json"), JSON.stringify(legacy));
  await fs.writeFile(path.join(k, "lp", "plain.json"), JSON.stringify({ id: "X-1", title: "最小" }));
  const out = path.join(tmp, "out");
  const r = spawnSync(process.execPath, [path.join(here, "../export-creative-brief-studio-ai.mjs"), "--knowledge", k, "--out", out], { cwd: tmp, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const index = JSON.parse(await fs.readFile(path.join(out, "index.json"), "utf8"));
  const d = index.items.find((i) => i.id === "LP-0245");
  assert.equal(d.disId, "DIS-LP-0001"); assert.deepEqual(d.sectionTypes, ["FV", "悩み提起"]);
  assert.equal(d.disEvaluation.axes[0].score, 4); assert.deepEqual(d.reusablePrinciples, ["色面をずらす"]); assert.equal(d.cbsSyncStatus, "draft_from_dis");
  const oldItem = index.items.find((i) => i.id === "LP-0215");
  assert.equal(oldItem.disId, null); assert.equal(oldItem.disEvaluation, null); assert.deepEqual(oldItem.sectionTypes, ["price_anxiety_reduction_hero"]);
  assert.equal(index.items.find((i) => i.id === "X-1").sectionTypes.length, 0);
  const sp = JSON.parse(await fs.readFile(path.join(out, "section-patterns.json"), "utf8"));
  assert.deepEqual(sp.types.filter((t) => t.controlled).map((t) => t.type).sort(), ["FV", "悩み提起"]);
  assert.equal(sp.types.find((t) => t.type === "FV").examples[0].id, "LP-0245");
  assert.equal(sp.types.find((t) => t.type === "price_anxiety_reduction_hero").controlled, false);
});

test("cbs-draft: Web・バナーにも対応し、knowledge/<媒体>/ に新規のみ配置できる（IDなし・未確定・既存あり・未同期以外は不可）", async () => {
  const { buildKnowledgeDraft, placeKnowledge, mediaOf, KNOWLEDGE_MEDIA } = await import("./cbs-draft.mjs");
  assert.deepEqual(["DIS-LP-0001", "DIS-BN-0002", "DIS-WB-0003", "X"].map((i) => mediaOf(i)?.dir ?? null), ["lp", "banner", "web", null]);
  const a = { brand: "サンプル", pageUrl: "https://ex.test/", summary: "要約。", units: [{ id: "U1", name: "FV", roleType: "FV", role: "つかみ", observation: "観察", reuseStructure: "左右2カラム", mustReplace: ["写真"], unknowns: [] }],
    axes: [{ key: "purpose_fit", label: "目的適合", score: 4, confidence: "medium" }], reuse: { reusableStructures: ["色面"] }, rights: { noReuse: ["ロゴ"] } };
  // 番号の対応（ライブラリー番号）がない Web は、DISの番号を代わりに使わず、配置もできない
  const wb0 = buildKnowledgeDraft({ a, item: { disId: "DIS-WB-0001", sourceDetailUrl: "https://ex.test/detail" }, rel: null, sizes: {}, tags: {}, dropboxFolder: null });
  assert.equal(wb0.id, undefined); assert.deepEqual(wb0.dis_ids, ["DIS-WB-0001"]);
  const wb = buildKnowledgeDraft({ a, item: { disId: "DIS-WB-0001", sourceDetailUrl: "https://ex.test/detail" }, rel: { libraryId: "WB-0069" }, sizes: {}, tags: {}, dropboxFolder: null });
  assert.equal(wb.id, "WB-0069"); assert.equal(wb.mediaType, "Web"); assert.equal(wb.cbs_sync.knowledge_path, "knowledge/web/WB-0069.json");
  assert.equal(wb.funnel_structure, undefined); assert.equal(wb.asset_status, undefined); // LP専用の項目は入れない
  assert.equal(wb.section_patterns[0].role, "FV"); assert.equal(wb.dis_evaluation.axes[0].score, 4); assert.equal(wb.primary_appeal, "要約。");
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "dis-place-repo-"));
  await assert.rejects(placeKnowledge({ draft: wb0, repo }), /ライブラリー番号がありません/);
  await assert.rejects(placeKnowledge({ draft: { ...wb, id: "DIS-WB-0001" }, repo }), /ライブラリー番号の形式ではありません/);
  const rel = await placeKnowledge({ draft: wb, repo });
  assert.equal(rel, path.join("knowledge", "web", "WB-0069.json"));
  assert.equal(JSON.parse(await fs.readFile(path.join(repo, rel), "utf8")).cbs_sync.actual_cbs_import, "not_synced");
  await assert.rejects(placeKnowledge({ draft: wb, repo }), /上書きしません/);
  await assert.rejects(placeKnowledge({ draft: { ...wb, id: "WB-0070", cbs_sync: { status: "synced", actual_cbs_import: "done" } }, repo }), /下書き・未同期ではありません/);
  const lp = buildKnowledgeDraft({ a, item: { disId: "DIS-LP-0001", sourceDetailUrl: "https://rdlp.jp/archives/otherdesign/lp/1" }, rel: { libraryId: "LP-0245" }, sizes: {}, tags: {}, dropboxFolder: null });
  assert.equal(lp.id, "LP-0245"); assert.equal(KNOWLEDGE_MEDIA.LP.dir, "lp");
  await assert.rejects(placeKnowledge({ draft: lp, repo }), /訴求・タグが未確定/); // LPは、28章で確定するまで配置しない
  const lpOk = buildKnowledgeDraft({ a, item: { disId: "DIS-LP-0001", sourceDetailUrl: "https://rdlp.jp/archives/otherdesign/lp/1" }, rel: { libraryId: "LP-0245" }, sizes: {}, tags: { primary_appeal: "確定した訴求", industry_tags: ["飲料・お酒"] }, dropboxFolder: null });
  assert.equal(await placeKnowledge({ draft: lpOk, repo }), path.join("knowledge", "lp", "LP-0245.json")); // 検証（LPナレッジ）を通って配置
  await assert.rejects(placeKnowledge({ draft: { ...lpOk, id: "DIS-LP-0001" }, repo }), /ライブラリー番号の形式ではありません/); // DISの番号は、主のIDにしない
});

test("reserve-library-id: ライブラリー番号の対応づけ（既存と同じ作品／次の番号を確保）。既定はドライラン。既存は変更せず追記のみ・重複や範囲外は拒否", async () => {
  const sh = path.join(here, "reserve-library-id.mjs");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dis-resv-"));
  const w = async (p, o) => { await fs.mkdir(path.dirname(path.join(root, p)), { recursive: true }); await fs.writeFile(path.join(root, p), JSON.stringify(o, null, 2)); };
  const r = async (p) => JSON.parse(await fs.readFile(path.join(root, p), "utf8"));
  await w("data/dis-ledger.json", { entries: [{ disId: "DIS-WB-20261107", media: "web", pageUrl: "https://www.baselinedesign.com/", brand: "Baseline Design", notion: { pageId: "p-1" } }, { disId: "DIS-BN-20261107", media: "banner", pageUrl: "https://ex.test/ban", brand: "バナーA", notion: { pageId: "p-2" } }, { disId: "DIS-LP-20261107", media: "lp", pageUrl: "https://ex.test/lp/", brand: "LP A", notion: { pageId: "p-3" } }] });
  await w("data/id-counters.json", { lp: { prefix: "LP", existingMax: 247, nextNumber: 248, digits: 4 }, banner: { prefix: "BN", existingMax: 48, nextNumber: 49, digits: 4 }, web: { prefix: "WB", existingMax: 68, nextNumber: 69, digits: 4 } });
  await w("data/dis-relations.json", { schemaVersion: "dis-relations-1.0", relations: [{ disId: "DIS-LP-0001", libraryId: "LP-0245", relation: "reserved_for_library" }] });
  await w("candidates/non-lp/intake-reservations.json", { updatedAt: "x", reserved: [{ id: "WB-0068" }] });
  await w("candidates/lp-archive/intake-reservations.json", { updatedAt: "x", reserved: [{ id: "LP-0247" }], nextLpId: "LP-0248" });
  const run = (...a) => spawnSync(process.execPath, [sh, "--root", root, ...a], { encoding: "utf8" });
  // ドライラン: 何も書かない
  const before = JSON.stringify([await r("data/id-counters.json"), await r("data/dis-relations.json")]);
  let o = run("--id", "DIS-WB-20261107", "--reserve");
  assert.equal(o.status, 0, o.stderr); assert.match(o.stdout, /ドライラン/); assert.match(o.stdout, /WB-0069/);
  assert.equal(JSON.stringify([await r("data/id-counters.json"), await r("data/dis-relations.json")]), before);
  // Web: 次の番号を確保
  o = run("--id", "DIS-WB-20261107", "--reserve", "--apply");
  assert.equal(o.status, 0, o.stderr);
  let c = await r("data/id-counters.json");
  assert.deepEqual([c.web.existingMax, c.web.nextNumber], [69, 70]); assert.equal(c.web.nextNumber, c.web.existingMax + 1);
  assert.deepEqual([c.lp.nextNumber, c.banner.nextNumber], [248, 49]); // 他の媒体は変えない
  let rel = await r("data/dis-relations.json");
  assert.equal(rel.relations.length, 2); assert.equal(rel.relations[0].libraryId, "LP-0245"); // 既存の対応は変えない
  const added = rel.relations[1];
  assert.deepEqual([added.disId, added.libraryId, added.relation, added.disNotionPageId], ["DIS-WB-20261107", "WB-0069", "reserved_for_library", "p-1"]);
  assert.equal((await r("candidates/non-lp/intake-reservations.json")).reserved.at(-1).id, "WB-0069");
  assert.notEqual(run("--id", "DIS-WB-20261107", "--reserve", "--apply").status, 0); // 二重の対応は拒否
  // バナー: 既存の番号と同じ作品
  o = run("--id", "DIS-BN-20261107", "--same-as", "BN-0012", "--apply");
  assert.equal(o.status, 0, o.stderr);
  rel = await r("data/dis-relations.json");
  assert.deepEqual([rel.relations[2].libraryId, rel.relations[2].relation], ["BN-0012", "same_work"]);
  c = await r("data/id-counters.json"); assert.equal(c.banner.nextNumber, 49); // 既存番号を使うので、カウンターは進めない
  // 範囲外・形式違いは拒否
  assert.match(run("--id", "DIS-LP-20261107", "--same-as", "LP-0999", "--apply").stderr, /存在する番号ではありません/);
  assert.match(run("--id", "DIS-LP-20261107", "--same-as", "WB-0001", "--apply").stderr, /LP-nnnn の形式/);
  assert.match(run("--id", "DIS-LP-9999", "--reserve").stderr, /台帳に/);
  assert.notEqual(run("--id", "DIS-LP-20261107").status, 0); // 方法の指定が必須
  // LP: 予約ファイルとnextLpIdも更新
  o = run("--id", "DIS-LP-20261107", "--reserve", "--source-url", "https://rdlp.jp/archives/otherdesign/lp/229000", "--apply");
  assert.equal(o.status, 0, o.stderr);
  const lpr = await r("candidates/lp-archive/intake-reservations.json");
  assert.equal(lpr.reserved.at(-1).id, "LP-0248"); assert.equal(lpr.nextLpId, "LP-0249");
  assert.equal((await r("data/dis-relations.json")).relations.at(-1).canonicalKey, "rdlp:229000");
});

test("draft-legacy-knowledge: 旧形式の登録済み4件（Web・バナー）から、ライブラリー番号のIDで下書きを作り、knowledge/へ新規配置できる", async () => {
  const { draftLegacy, tagsFromNotionProps } = await import("./draft-legacy-knowledge.mjs");
  const { placeKnowledge } = await import("./cbs-draft.mjs");
  const { roleTypesFor } = await import("./lib/crop.mjs");
  const expected = { "DIS-BN-20261107": ["BN-0049", "Banner", "banner"], "DIS-BN-20261108": ["BN-0050", "Banner", "banner"], "DIS-WB-20261107": ["WB-0069", "Web", "web"], "DIS-WB-20261108": ["WB-0070", "Web", "web"] };
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "dis-legacy-"));
  for (const [disId, [id, mediaType, dir]] of Object.entries(expected)) {
    const { draft } = await draftLegacy({ disId });
    assert.equal(draft.id, id); assert.equal(draft.mediaType, mediaType); assert.deepEqual(draft.dis_ids, [disId]);
    assert.ok(draft.section_patterns.length >= 4 && draft.section_patterns.every((p) => roleTypesFor(dir === "banner" ? "banner" : "web").includes(p.role))); // 媒体ごとの種類の一覧に収まる
    assert.equal(draft.dis_evaluation.axes.length, 9); assert.equal(draft.cbs_sync.actual_cbs_import, "not_synced");
    assert.ok(draft.source.dis_dropbox_path && draft.source.dis_notion_url); // 台帳と対応表から、Dropbox・Notionの場所が入る
    assert.equal(draft.captureUrl.startsWith("http"), true);
    assert.equal(await placeKnowledge({ draft, repo }), path.join("knowledge", dir, `${id}.json`));
  }
  assert.deepEqual(tagsFromNotionProps({ "サイト種別": "EC", "配色タグ": ["ホワイト"], "構成タイプ": ["利用シーン型"] }).layout_tags, ["利用シーン型"]);
  await assert.rejects(draftLegacy({ disId: "DIS-LP-0001" }), /v2分析が見つかりません/); // v2分析のない案件は対象外
  await assert.rejects(draftLegacy({ disId: "DIS-WB-99999999" }), /台帳に/);
});

test("バナー要素の種類: バナーは要素の一覧、LP・Webは Section の一覧で検証される。同じDISの未同期の下書きだけ置き換えられる", async () => {
  const { roleTypesFor, BANNER_ELEMENT_TYPES, SECTION_TYPES, ROLE_TYPES } = await import("./lib/crop.mjs");
  const { placeKnowledge, buildKnowledgeDraft } = await import("./cbs-draft.mjs");
  assert.ok(BANNER_ELEMENT_TYPES.includes("キービジュアル") && BANNER_ELEMENT_TYPES.includes("ロゴ") && BANNER_ELEMENT_TYPES.includes("CTA"));
  assert.ok(!SECTION_TYPES.includes("キービジュアル") && !BANNER_ELEMENT_TYPES.includes("FV"));
  assert.ok(ROLE_TYPES.includes("FV") && ROLE_TYPES.includes("ロゴ")); // 索引では、両方を「決まった種類」として扱う
  assert.equal(roleTypesFor("banner"), BANNER_ELEMENT_TYPES);
  const ba = completeAnalysis(); ba.media = "banner"; ba.units[0].roleType = "キービジュアル"; delete ba.units[0].lpSectionType; // バナーは要素単位のため型を付けない
  assert.equal(validateAnalysis(ba).ok, true);
  ba.units[0].roleType = "FV"; // バナーに、セクションの種類は使えない
  assert.ok(validateAnalysis(ba).errors.some((e) => /roleType/.test(e)));
  const la = completeAnalysis(); la.media = "lp"; la.units[0].roleType = "ロゴ";
  assert.ok(validateAnalysis(la).errors.some((e) => /roleType/.test(e)));
  // 置き換え: 同じDISの未同期の下書きのみ
  const a = { brand: "B", pageUrl: "https://ex.test/", summary: "要約", units: [{ id: "U1", name: "KV", roleType: "その他", role: "r", observation: "o", reuseStructure: "x", mustReplace: [], unknowns: [] }], axes: [], reuse: {}, rights: {} };
  const mk = (rt, dis = "DIS-BN-1") => buildKnowledgeDraft({ a: { ...a, units: [{ ...a.units[0], roleType: rt }] }, item: { disId: dis, sourceDetailUrl: "https://ex.test/d" }, rel: { libraryId: "BN-0077" }, sizes: {}, tags: {}, dropboxFolder: null });
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "dis-repl-"));
  await placeKnowledge({ draft: mk("その他"), repo });
  await assert.rejects(placeKnowledge({ draft: mk("キービジュアル"), repo }), /上書きしません/); // 既定は上書きしない
  assert.equal(await placeKnowledge({ draft: mk("キービジュアル"), repo, replaceDraft: true }), path.join("knowledge", "banner", "BN-0077.json"));
  assert.equal(JSON.parse(await fs.readFile(path.join(repo, "knowledge/banner/BN-0077.json"), "utf8")).section_patterns[0].role, "キービジュアル");
  await assert.rejects(placeKnowledge({ draft: mk("ロゴ", "DIS-BN-2"), repo, replaceDraft: true }), /上書きしません/); // 別のDISは不可
  const f = path.join(repo, "knowledge/banner/BN-0077.json"); const cur = JSON.parse(await fs.readFile(f, "utf8")); cur.cbs_sync = { status: "synced", actual_cbs_import: "done" }; await fs.writeFile(f, JSON.stringify(cur));
  await assert.rejects(placeKnowledge({ draft: mk("ロゴ"), repo, replaceDraft: true }), /上書きしません/); // 同期済みは決して上書きしない
});

test("draft-legacy-knowledge: 旧形式のLP2件（LP-0248・LP-0249）は、確定した訴求・オファー・タグで下書きになり、検証を通って配置できる", async () => {
  const { draftLegacy } = await import("./draft-legacy-knowledge.mjs");
  const { placeKnowledge } = await import("./cbs-draft.mjs");
  const { roleTypesFor } = await import("./lib/crop.mjs");
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "dis-legacy-lp-"));
  for (const [disId, id, units] of [["DIS-LP-20261107", "LP-0248", 26], ["DIS-LP-20261108", "LP-0249", 9]]) {
    const { draft } = await draftLegacy({ disId });
    assert.equal(draft.id, id); assert.deepEqual(draft.dis_ids, [disId]); assert.equal(draft.mediaType, "LP");
    assert.equal(draft.section_patterns.length, units);
    assert.ok(draft.section_patterns.every((p) => roleTypesFor("lp").includes(p.role)));
    assert.ok(!draft.primary_appeal.startsWith("（28章") && !String(draft.offer).startsWith("（28章")); // 確定した訴求・オファー
    assert.ok(draft.industry_tags.length > 0 && draft.layout_tags.length > 0 && draft.copy_types.length > 0);
    assert.match(draft.sourceDetailUrl, /^https:\/\/rdlp\.jp\/archives\/otherdesign\/lp\/\d+$/);
    assert.equal(draft.captureUrl.startsWith("http"), true); assert.notEqual(draft.captureUrl, "AUTO"); // 実ページのURLは、台帳から
    assert.equal(await placeKnowledge({ draft, repo }), path.join("knowledge", "lp", `${id}.json`)); // LPナレッジの検証を通る
  }
});

test("cbs-draft(CLI): notionPropsからタグを作り、--appeal-from-summary・--offerで訴求・オファーを入れて配置できる。指定がないLPは配置できない", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-cli-"));
  const dir = path.join(tmp, "item"); await fs.mkdir(dir, { recursive: true });
  const a = { brand: "テストLPのLPデザイン", pageUrl: "https://ex.test/lp/", summary: "テストの要約。二文目。", notionProps: { "業種タグ": ["飲料・お酒"], "商材": ["物販"], "配色タグ": ["ブルー"], "レイアウトタグ": ["長尺LP"], "コピータイプ": ["数字訴求"] },
    units: [{ id: "U1", name: "FV", roleType: "FV", role: "つかみ", observation: "観察", reuseStructure: "x", mustReplace: ["写真"], unknowns: [] }], axes: [{ key: "purpose_fit", label: "目的適合", score: 4, confidence: "medium" }], reuse: { reusableStructures: ["a"] }, rights: { noReuse: ["ロゴ"] } };
  await fs.writeFile(path.join(dir, "analysis.json"), JSON.stringify(a));
  await fs.writeFile(path.join(dir, "item.json"), JSON.stringify({ sourceDetailUrl: "https://rdlp.jp/archives/otherdesign/lp/1", sourceName: "LPアーカイブ" }));
  const kr = path.join(tmp, "k");
  const run = (...x) => spawnSync(process.execPath, [path.join(here, "cbs-draft.mjs"), "--id", "DIS-LP-0003", "--dir", dir, "--knowledge-root", kr, ...x], { encoding: "utf8" });
  let r = run("--place");
  assert.notEqual(r.status, 0); assert.match(r.stderr, /訴求・タグが未確定/); // 訴求の指定がないLPは、配置できない
  r = run("--appeal-from-summary", "--offer", "テストの特典");
  assert.equal(r.status, 0, r.stderr);
  const draft = JSON.parse(await fs.readFile(path.join(dir, "cbs-knowledge-draft.json"), "utf8"));
  assert.deepEqual([draft.industry_tags, draft.product_tags, draft.color_tags, draft.layout_tags, draft.copy_types], [["飲料・お酒"], ["LP/物販"], ["ブルー"], ["長尺LP"], ["数字訴求"]]);
  assert.equal(draft.primary_appeal, "テストの要約。二文目。"); assert.equal(draft.offer, "テストの特典");
});

test("ingest-library: 旧ライブラリーのLPを、DISの案件フォルダ（画像一式・テンプレート・対応表）に取り込む。Dropboxは読み取りのみ。重複は拒否", async () => {
  const { ingestLibraryLp, parseSourceRecord, findLibraryFolder } = await import("./ingest-library.mjs");
  const { validateItem } = await import("./validate-item.mjs");
  const sharp = (await import("sharp")).default;
  const mk = async (w, h) => sharp({ create: { width: w, height: h, channels: 3, background: "#39c" } }).jpeg().toBuffer();
  const base = "/Research_Library/Design/LP_Research_Library/01_By_Date/2026-08-23/LP/All_LP_001-180/LP-0060_オンライン診療";
  const pcJ = await mk(952, 3200), spJ = await mk(640, 4800);
  const rec = { url: "https://rdlp.jp/archives/otherdesign/lp/227613", canonical_url: "https://rdlp.jp/archives/otherdesign/lp/227613", rdlp_id: "227613", heading: "オンライン診療のLPデザイン", title: "オンライン診療のLPデザイン｜…｜LPアーカイブ", info: { "登録日 2026-04-07": "https://gmo-healthtech.com/healthtechone/lp/telemedicine", "企業名": "GMOヘルステック株式会社", "カテゴリー": "デザイン・アプリ・システム" } };
  const calls = [];
  const dbx = {
    searchNames: async (q) => { calls.push(["search", q]); return [{ tag: "folder", name: "LP-0060_オンライン診療", path: base }, { tag: "file", name: "LP-0060_x.md", path: base + "/x.md" }]; },
    listFolder: async (p) => { calls.push(["list", p]); if (p.endsWith("03_Analysis")) return [{ tag: "file", name: "LP-0060_full_analysis_v6_20260920.md", path: `${p}/v6.md` }, { tag: "file", name: "LP-0060_full_analysis_v22_20260922.md", path: `${p}/v22.md` }, { tag: "file", name: "01_overview.md", path: `${p}/o.md` }]; return p.endsWith("01_PC/01_Full_Page") ? [{ tag: "file", name: "pc_00_full-page_rdlp-227613.jpg", path: `${p}/pc.jpg`, size: pcJ.length }] : p.endsWith("02_SP/01_Full_Page") ? [{ tag: "file", name: "sp_00_full-page.jpg", path: `${p}/sp.jpg`, size: spJ.length }] : []; },
    downloadFile: async (p) => { calls.push(["download", p]); return p.endsWith("source-record.json") ? Buffer.from(JSON.stringify(rec)) : p.endsWith("v22.md") ? Buffer.from("旧分析v22") : p.endsWith("pc.jpg") ? pcJ : spJ; },
  };
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dis-ing-"));
  const w = async (p, o) => { await fs.mkdir(path.dirname(path.join(root, p)), { recursive: true }); await fs.writeFile(path.join(root, p), JSON.stringify(o)); };
  await w("data/dis-ledger.json", { entries: [] });
  await w("data/id-counters.json", { lp: { prefix: "LP", existingMax: 249, nextNumber: 250, digits: 4 } });
  await w("data/dis-relations.json", { schemaVersion: "dis-relations-1.0", relations: [] });
  const r = await ingestLibraryLp({ lp: "LP-0060", dbx, root, date: "2026-11-11" });
  assert.equal(r.disId, "DIS-LP-0001"); assert.equal(r.pageUrl, "https://gmo-healthtech.com/healthtechone/lp/telemedicine"); assert.deepEqual(r.devices, ["pc", "sp"]);
  assert.ok(r.itemDir.endsWith(path.join("LP", "0001_20261111_オンライン診療のLPデザイン")));
  assert.ok(calls.every(([k]) => ["search", "list", "download"].includes(k))); // 読み取りのみ
  for (const f of ["DIS-LP-0001_PC_full.png", "DIS-LP-0001_SP_full.png", "DIS-LP-0001_PC_first_view.png", "DIS-LP-0001_SP_sections.png"]) await fs.access(path.join(r.itemDir, "files/01_Normal_Images", f));
  await fs.access(path.join(r.itemDir, "files/02_Notion_Images/DIS-LP-0001_PC_first_view_notion.jpg"));
  const item = JSON.parse(await fs.readFile(path.join(r.itemDir, "item.json"), "utf8"));
  assert.deepEqual([item.libraryId, item.mode, item.captureMode, item.sourceDetailUrl], ["LP-0060", "ライブラリー（旧）", "archive", "https://rdlp.jp/archives/otherdesign/lp/227613"]);
  const rel = JSON.parse(await fs.readFile(path.join(root, "data/dis-relations.json"), "utf8")).relations;
  assert.deepEqual([rel[0].disId, rel[0].libraryId, rel[0].relation, rel[0].canonicalKey], ["DIS-LP-0001", "LP-0060", "same_lp", "rdlp:227613"]);
  const ana = JSON.parse(await fs.readFile(path.join(r.itemDir, "analysis.json"), "utf8"));
  assert.equal(await fs.readFile(path.join(r.itemDir, "legacy-analysis.md"), "utf8"), "旧分析v22"); assert.ok(r.legacyAnalysis.endsWith("v22.md")); // 最新版（v22）の旧分析を複製
  assert.equal(ana.status, "template"); assert.match(ana.selectionReason, /良い点: （分析時に記入）/); assert.match(ana.captureSource, /LP-0060/);
  // 同じLPは、重複して取り込まない
  await assert.rejects(ingestLibraryLp({ lp: "LP-0060", dbx, root, date: "2026-11-11" }), /すでに DIS-LP-0001 と対応づけられています/);
  // 画像がなければ止まる
  await assert.rejects(ingestLibraryLp({ lp: "LP-0060", dbx: { ...dbx, listFolder: async () => [] }, root: await (async () => { const r2 = await fs.mkdtemp(path.join(os.tmpdir(), "dis-ing2-")); for (const p of ["data/dis-ledger.json", "data/id-counters.json", "data/dis-relations.json"]) { await fs.mkdir(path.join(r2, "data"), { recursive: true }); await fs.copyFile(path.join(root, p), path.join(r2, p)); } await fs.writeFile(path.join(r2, "data/dis-relations.json"), JSON.stringify({ relations: [] })); return r2; })() }), /全体画像が見つかりません/);
  assert.equal(parseSourceRecord(rec).brand, "オンライン診療のLPデザイン");
  await assert.rejects(findLibraryFolder({ searchNames: async () => [] }, "LP-0999"), /見つかりません/);
  // 検証: テンプレートのままではNG、完成した分析ならOK（analysis.md・text-index.json を作る。登録はしない）
  const bad = await validateItem({ disId: "DIS-LP-0001", outDir: path.join(root, "outputs/dis") });
  assert.equal(bad.ok, false);
  const done = completeAnalysis(); done.media = "lp"; done.disId = "DIS-LP-0001"; done.units = done.units.map((u) => ({ ...u, roleType: "FV" })); done.selectionReason = "良い点: 構成が明快。（ユーザーが選定。ライブラリー LP-0060 を再分析）";
  await fs.writeFile(path.join(r.itemDir, "analysis.json"), JSON.stringify(done));
  await fs.writeFile(path.join(r.itemDir, "annotations.json"), JSON.stringify(completeAnnotations(done)));
  const ok = await validateItem({ disId: "DIS-LP-0001", outDir: path.join(root, "outputs/dis") });
  assert.equal(ok.ok, true, (ok.errors || []).join(";"));
  await fs.access(path.join(r.itemDir, "analysis.md")); await fs.access(path.join(r.itemDir, "text-index.json"));
  assert.equal(JSON.parse(await fs.readFile(path.join(r.itemDir, "analysis.json"), "utf8")).pageUrl, "https://gmo-healthtech.com/healthtechone/lp/telemedicine"); // 実LPのURLは、案件の情報から
});

{
  const { isExcluded } = await import("./lib/cbs-exclusions.mjs");
  const ex = { ids: new Set(["DIS-LP-20261107"]), media: new Set(["banner", "web"]) };
  test("cbs-exclusions: 旧形式の指定IDとバナー／WebのDIS由来は除外され、連番のLPとDISのIDがない既存ナレッジは影響を受けない", () => {
    assert.equal(isExcluded(["DIS-LP-20261107"], "LP", ex), true);
    assert.equal(isExcluded(["DIS-BN-0001"], "Banner", ex), true);
    assert.equal(isExcluded(["DIS-WB-0001"], "Web", ex), true);
    assert.equal(isExcluded(["DIS-LP-0001"], "LP", ex), false);
    assert.equal(isExcluded([], "Banner", ex), false);
  });
}

test("媒体フォルダ名: Web に切り替えても、以前の「ウェブ」フォルダの案件は、番号の予約・探索で認識される（新規は Web に作る）", async () => {
  const { reservedFromLibrary, mediaFolders } = await import("./lib/library.mjs");
  const { loadConfig } = await import("./lib/config.mjs");
  const cfg = await loadConfig();
  assert.deepEqual(mediaFolders(cfg, "web"), ["Web", "ウェブ"]);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-alias-"));
  await fs.mkdir(path.join(tmp, "ウェブ", "0007_20261101_OLD"), { recursive: true });
  await fs.mkdir(path.join(tmp, "Web", "0008_20261111_NEW"), { recursive: true });
  const ids = await reservedFromLibrary(tmp, cfg, "web");
  assert.deepEqual(ids.sort(), [`${cfg.idPrefix}-${cfg.media.web.idCode}-0007`, `${cfg.idPrefix}-${cfg.media.web.idCode}-0008`].sort());
});

test("媒体フォルダ名: Banner に切り替えても、以前の「バナー」フォルダの案件は、番号の予約で認識される", async () => {
  const { reservedFromLibrary, mediaFolders } = await import("./lib/library.mjs");
  const { loadConfig } = await import("./lib/config.mjs");
  const cfg = await loadConfig();
  assert.deepEqual(mediaFolders(cfg, "banner"), ["Banner", "バナー"]);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "dis-alias-bn-"));
  await fs.mkdir(path.join(tmp, "バナー", "0003_20261101_OLD"), { recursive: true });
  await fs.mkdir(path.join(tmp, "Banner", "0004_20261111_NEW"), { recursive: true });
  const ids = await reservedFromLibrary(tmp, cfg, "banner");
  assert.equal(ids.length, 2);
});

// ---- 28章の第8章の検証・DISページの新しい形 ----
const sec = (n, o = {}) => [`### Section ${String(n).padStart(2, "0")}｜テスト`, "", ...["Section番号・位置", "役割", "見出し・主要コピー", "価格・オファー", "CTA", "バッジ・ラベル", "アイコン", "カード・表・FAQ", "装飾", "画像・人物・商品配置", "訴求意図・購入心理への作用", "PC/SP差", "証拠ソース", "確信度", "未確認事項・failure_reason"].map((l, i) => `${i + 1}. ${l}: ${o[i + 1] ?? "内容" + i}`), ""].join("\n");
const ch8 = (...secs) => ["## 7. x", "", "## 8. 全Section分析（固定15項目）", "", ...secs, "## 9. y", ""].join("\n");

test("lp28-check: 第8章の項目1〜15が別の行で、項目15に繰り返しが無ければ通る", async () => {
  const { checkLp28Chapter8 } = await import("./lib/lp28-check.mjs");
  const r = checkLp28Chapter8(ch8(sec(1), sec(2)));
  assert.equal(r.ok, true); assert.equal(r.sections, 2);
});

test("lp28-check: 項目が1行につながっていると、NGにする", async () => {
  const { checkLp28Chapter8 } = await import("./lib/lp28-check.mjs");
  const bad = sec(1).replace("\n2. 役割:", " 2. 役割:");
  const r = checkLp28Chapter8(ch8(bad));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /別々の行/.test(e)) && r.errors.some((e) => /つながっています/.test(e)));
});

test("lp28-check: 項目15に、20字以上の同じ並びが2回あるとNG（短い重複・別の文はOK）", async () => {
  const { checkLp28Chapter8, findRepeat } = await import("./lib/lp28-check.mjs");
  const dup = "FVの見出しに主ボタンが無い意図（アニメーションの有無）";
  assert.equal(checkLp28Chapter8(ch8(sec(1, { 15: `${dup}／リンク先／${dup}` }))).ok, false);
  assert.equal(checkLp28Chapter8(ch8(sec(1, { 15: "リンク先／リンク先／フォント／色" }))).ok, true);
  assert.equal(findRepeat("あいうえお".repeat(2)), null); // 10字×2は、20字未満
  assert.equal(findRepeat("ABCDEFGHIJKLMNOPQRST-x-ABCDEFGHIJKLMNOPQRST"), "ABCDEFGHIJKLMNOPQRST"); // ちょうど20字の繰り返し
  assert.equal(findRepeat("ABCDEFGHIJKLMNOPQRS-x-ABCDEFGHIJKLMNOPQRS"), null); // 19字は、対象外
});

test("lp28-check: 章8・章9が無いと、NG", async () => {
  const { checkLp28Chapter8 } = await import("./lib/lp28-check.mjs");
  assert.equal(checkLp28Chapter8("## 1. a").ok, false);
});

test("dis-page: Unit画像は、各Unitの分析のすぐ下に、PC→SPの順で置く（末尾にまとめない）", async () => {
  const { buildAnalysisBlocks, groupUnitImages, splitUnits } = await import("./lib/dis-page.mjs");
  const md = ["# t", "", "## 概要", "", "- a", "", "## Section / Unit（2/2）", "", "### U1 FV", "", "- 位置: x", "", "### U2 CTA", "", "- 位置: y", "", "## 9軸評価", "", "- z"].join("\n");
  const g = groupUnitImages(["sp_01_FV.png", "pc_02_CTA.png", "pc_01_FV.png", "sp_02_CTA.png", "index.json"]);
  assert.deepEqual(g.U1, ["pc_01_FV.png", "sp_01_FV.png"]);
  const { blocks, orphans, placed } = buildAnalysisBlocks(md, g, (n) => ({ type: "image", cap: n }));
  assert.equal(placed, 4); assert.deepEqual(orphans, []);
  const seq = blocks.map((b) => (b.type === "image" ? `IMG:${b.cap}` : (b[b.type]?.rich_text?.[0]?.text?.content || "").slice(0, 8)));
  const iU1 = seq.findIndex((x) => x.startsWith("U1 FV")), iPc1 = seq.indexOf("IMG:pc_01_FV"), iSp1 = seq.indexOf("IMG:sp_01_FV"), iU2 = seq.findIndex((x) => x.startsWith("U2 CTA"));
  assert.ok(iU1 < iPc1 && iPc1 < iSp1 && iSp1 < iU2, seq.join(" | "));
  assert.ok(seq.indexOf("IMG:sp_02_CTA") < seq.findIndex((x) => x.startsWith("9軸評価")));
  assert.equal(splitUnits(md).units.length, 2);
  const o = buildAnalysisBlocks(md, groupUnitImages(["pc_07_X.png"]), (n) => n); // 対応するUnitが無い画像は、捨てずに報告する
  assert.deepEqual(o.orphans, ["pc_07_X.png"]);
});

test("dis-page: コールアウトに旧ページ・Dropboxのリンク、Dropbox正本パスはリンク、外部同期の古い表示を直す", async () => {
  const { disCallout, dropboxPathProp, dropboxLink, fixExternalSyncLine, notionPageUrl } = await import("./lib/dis-page.mjs");
  const c = disCallout({ disId: "DIS-LP-0183", lp: "LP-0180", oldPageId: "3c724d4f-a671-81b3-9ff2-f43b49598fa9", dropboxFolderPath: "/design/A B/DIS-LP-0183" });
  const links = c.callout.rich_text.filter((t) => t.text.link).map((t) => t.text.link.url);
  assert.deepEqual(links, ["https://app.notion.com/p/3c724d4fa67181b39ff2f43b49598fa9", "https://www.dropbox.com/home/design/A%20B/DIS-LP-0183"]);
  assert.equal(notionPageUrl("a-b"), "https://app.notion.com/p/ab");
  assert.equal(dropboxPathProp("/d/x").rich_text[0].text.link.url, dropboxLink("/d/x"));
  const md = "- 外部同期: CBS=未同期（DISはCBSへ同期しない） ／ Notion=未登録（ローカルのみ。既存…） ／ Dropbox=未保存（読み取りのみ）\n- 次";
  const f = fixExternalSyncLine(md, { dropboxFolderPath: "/d/x", lp: "LP-0180" });
  assert.match(f, /CBS=未同期（DISはCBSへ同期しない） ／ Notion=登録済み（このページ/);
  assert.doesNotMatch(f, /未登録|ローカルのみ|未保存/);
  assert.match(f, /\n- 次$/);
});

test("dis-page: 既存ページの組み替え計画（Unitごとの移動先・移す画像・末尾の古い画像）", async () => {
  const { planRestructure, groupUnitImages } = await import("./lib/dis-page.mjs");
  const h = (id, t, lv = 3) => ({ id, type: `heading_${lv}`, [`heading_${lv}`]: { rich_text: [{ plain_text: t }] } });
  const p = (id) => ({ id, type: "bulleted_list_item", bulleted_list_item: { rich_text: [{ plain_text: "x" }] } });
  const im = (id) => ({ id, type: "image", image: {} });
  const blocks = [h("h-u1", "U1 FV"), p("p1"), h("h-u2", "U2 CTA"), p("p2"), h("h-a", "9軸評価", 2), p("p3"), h("h-pc", "PC Unit画像（pc_NN_種類）"), im("i1"), im("i2"), h("h-sp", "SP Unit画像（sp_NN_種類）"), im("i3"), im("i4"), h("h-28", "28章分析", 1), p("p4")];
  const r = planRestructure(blocks, groupUnitImages(["pc_01_FV.png", "sp_01_FV.png", "pc_02_CTA.png", "sp_02_CTA.png"]));
  assert.deepEqual(r.moves.map((m) => [m.unit, m.insertAfterBlockId, m.images.length]), [["U1", "p1", 2], ["U2", "p2", 2]]);
  assert.deepEqual(r.oldImageBlockIds, ["i1", "i2", "i3", "i4"]);
  assert.deepEqual(r.oldImageHeadingIds, ["h-pc", "h-sp"]);
});

// ---- --restructure の本番処理（Notionは差し替え） ----
async function restructureFixture(over = {}) {
  const h = (id, t, lv = 3) => ({ id, type: `heading_${lv}`, [`heading_${lv}`]: { rich_text: [{ plain_text: t }] } });
  const p = (id, t = "x") => ({ id, type: "bulleted_list_item", bulleted_list_item: { rich_text: [{ plain_text: t }] } });
  const im = (id) => ({ id, type: "image", image: {} });
  const callout = { id: "co", type: "callout", callout: { rich_text: [{ plain_text: "番号: DIS-LP-0183（DIS）＝ LP-0180" }] } };
  let blocks = [callout, h("rt", "撮り直し画像", 2), im("r1"), h("h-u1", "U1 FV"), p("p1"), p("sync", "外部同期: CBS=未同期（x） ／ Notion=未登録（ローカルのみ） ／ Dropbox=未保存"), h("h-u2", "U2 CTA"), p("p2"), h("h-a", "9軸評価", 2), p("p3"), h("h-pc", "PC Unit画像（pc_NN_種類）"), im("i1"), im("i2"), h("h-sp", "SP Unit画像（sp_NN_種類）"), im("i3"), im("i4"), h("h-28", "28章分析", 1), p("p4")];
  blocks = blocks.filter((b) => !(over.dropOld || []).includes(b.id));
  const log = [];
  let n = 0;
  const deps = {
    listBlocks: async () => blocks.map((b) => ({ ...b })),
    uploadImage: async (f, name) => { log.push(`upload:${name}`); return `up-${name}`; },
    imageBlock: (id, cap) => ({ type: "image", image: { id, cap } }),
    insertAfter: async (_page, children, after) => {
      if (over.failInsertAt === log.filter((x) => x.startsWith("insert")).length) throw new Error("API失敗");
      const i = blocks.findIndex((b) => b.id === after);
      const made = children.map((c) => ({ id: `new${n++}`, type: "image", image: c.image }));
      blocks.splice(i + 1, 0, ...made); log.push(`insert:${after}`); return { results: made };
    },
    insertAtStart: async (_p, children) => { const made = children.map((c, k) => ({ id: `top${k}`, type: c.type, [c.type]: { rich_text: (c[c.type].rich_text || []).map((t) => ({ plain_text: t.text.content, ...t })) } })); blocks.splice(0, 0, ...made); log.push("insertAtStart"); return { results: made }; },
    deleteBlock: async (id) => { if (over.failDelete) throw new Error("削除失敗"); blocks = blocks.filter((b) => b.id !== id); log.push(`delete:${id}`); },
    updateBlock: async (id, body) => { log.push(`update:${id}`); const b = blocks.find((x) => x.id === id); b[b.type] = { rich_text: body[b.type].rich_text.map((t) => ({ plain_text: t.plain_text ?? t.text.content, ...t })) }; },
    updatePageProps: async (id, props) => { log.push(`props:${Object.keys(props).join("+")}`); },
  };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dis-restr-"));
  const files = ["pc_01_FV.png", "sp_01_FV.png", "pc_02_CTA.png", "sp_02_CTA.png"].map((name) => ({ name, path: `/x/${name}` }));
  const { applyRestructure, applyAddUnitImages } = await import("./lib/restructure.mjs");
  let k = 0;
  const add = (o = {}) => applyAddUnitImages({ now: new Date(Date.now() + (k++) * 2000), disId: "DIS-LP-0183", lp: "LP-0180", pageId: "41624d4f-a671-812f-8b91-f149ec931eb2", pageArg: "41624d4fa671812f8b91f149ec931eb2", oldPageId: "3c724d4f-a671-81b3-9ff2-f43b49598fa9", folderPath: "/d/x", unitImageFiles: files, backupDir: dir, deps, ...o });
  const run = (o = {}) => applyRestructure({ now: new Date(Date.now() + (k++) * 2000), disId: "DIS-LP-0183", lp: "LP-0180", pageId: "41624d4f-a671-812f-8b91-f149ec931eb2", pageArg: "41624d4fa671812f8b91f149ec931eb2", oldPageId: "3c724d4f-a671-81b3-9ff2-f43b49598fa9", folderPath: "/d/x", unitImageFiles: files, backupDir: dir, deps, ...o });
  return { run, add, log, dir, get blocks() { return blocks; } };
}

test("restructure: 先にバックアップ→全アップロード→全Unitへ挿入→そのあとで元の画像・見出しを消す（順番を逆にしない）", async () => {
  const fx = await restructureFixture();
  const r = await fx.run();
  const L = fx.log;
  assert.ok((await fs.readdir(fx.dir)).some((f) => /_blocks-before\.json$/.test(f)) && (await fs.readdir(fx.dir)).some((f) => /_blocks-after\.json$/.test(f)));
  const lastInsert = L.map((x, i) => (x.startsWith("insert") ? i : -1)).filter((i) => i >= 0).pop();
  const firstDelete = L.findIndex((x) => x.startsWith("delete"));
  const lastUpload = L.map((x, i) => (x.startsWith("upload") ? i : -1)).filter((i) => i >= 0).pop();
  assert.ok(lastUpload < L.findIndex((x) => x.startsWith("insert")) && lastInsert < firstDelete);
  assert.deepEqual(L.filter((x) => x.startsWith("delete")), ["delete:i1", "delete:i2", "delete:i3", "delete:i4", "delete:h-pc", "delete:h-sp"]);
  const seq = fx.blocks.map((b) => b.id);
  assert.ok(seq.indexOf("p1") < seq.indexOf("new0") && seq.indexOf("new1") < seq.indexOf("h-u2")); // U1の下に、PC→SP
  assert.ok(seq.indexOf("p2") < seq.indexOf("new2") && seq.indexOf("new3") < seq.indexOf("h-a"));
  assert.deepEqual(seq.filter((id) => /^(r1|h-28|p3|p4|rt)$/.test(id)).sort(), ["h-28", "p3", "p4", "r1", "rt"]); // 触らない部分は残る
  assert.equal(r.before.total, 18); assert.equal(r.after.total, 18 - 6 + 4);
  assert.ok(L.includes("update:co") && L.includes("update:sync") && L.includes("props:Dropbox正本パス+Notion同期"));
  const sync = fx.blocks.find((b) => b.id === "sync").bulleted_list_item.rich_text[0].plain_text;
  assert.match(sync, /Notion=登録済み/); assert.doesNotMatch(sync, /未登録|ローカルのみ/);
});

test("restructure: 途中で挿入に失敗したら、元の画像は消さずに止まり、状況を報告する", async () => {
  const fx = await restructureFixture({ failInsertAt: 1 });
  await assert.rejects(fx.run(), (e) => /U2 の画像の挿入に失敗/.test(e.message) && /元の画像は消さず/.test(e.message) && e.result.inserted.length === 1);
  assert.equal(fx.log.filter((x) => x.startsWith("delete")).length, 0);
  assert.ok(fx.blocks.some((b) => b.id === "i1") && fx.blocks.some((b) => b.id === "h-pc"));
});

test("restructure: --page が違う・無いときは、何も書かない", async () => {
  const fx = await restructureFixture();
  await assert.rejects(fx.run({ pageArg: "00000000-0000-0000-0000-000000000000" }), /一致しません/);
  await assert.rejects(fx.run({ pageArg: "" }), /--page/);
  assert.equal(fx.log.length, 0);
  assert.deepEqual(await fs.readdir(fx.dir), []);
});

test("restructure: 置く画像と元の画像の枚数が合わない・すでに組み替え済みなら、何も書かずに止める", async () => {
  const fx = await restructureFixture();
  await assert.rejects(fx.run({ unitImageFiles: [{ name: "pc_01_FV.png", path: "/x" }, { name: "sp_01_FV.png", path: "/x" }] }), /一致しません|置けるのは|PCかSPの画像が無い/);
  assert.equal(fx.log.length, 0);
  await fx.run(); // 1回目は成功
  await assert.rejects(fx.run(), /すでに組み替え済み/); // 2回目は、見出しが無いので止まる
});

test("restructure: 元の画像の削除に失敗したら、そこで止めて報告する（挿入は済んでいる）", async () => {
  const fx = await restructureFixture({ failDelete: true });
  await assert.rejects(fx.run(), (e) => /削除に失敗/.test(e.message) && e.result.inserted.length === 2);
});

test("restructure: PCかSPの片方しか無いUnitは、あるほうだけを置き、元の画像と見出しを消す", async () => {
  const fx = await restructureFixture({ dropOld: ["i4"] });
  const r = await fx.run({ unitImageFiles: [{ name: "pc_01_FV.png", path: "/x" }, { name: "sp_01_FV.png", path: "/x" }, { name: "pc_02_CTA.png", path: "/x" }] });
  assert.deepEqual(r.inserted.map((x) => x.images), [["pc_01_FV.png", "sp_01_FV.png"], ["pc_02_CTA.png"]]);
  assert.ok(!fx.blocks.some((b) => b.id === "h-pc" || b.id === "h-sp" || b.id === "i1"));
});

test("restructure: 画像が1枚も無いUnitには何も置かない（挿入しない）", async () => {
  const fx = await restructureFixture({ dropOld: ["i3", "i4"] });
  const r = await fx.run({ unitImageFiles: [{ name: "pc_01_FV.png", path: "/x" }, { name: "sp_01_FV.png", path: "/x" }] });
  assert.equal(r.inserted.length, 1);
  assert.deepEqual(r.plan.unitsWithoutImages, ["U2"]);
  assert.equal(fx.log.filter((x) => x.startsWith("insert")).length, 1);
});

test("restructure: どのUnitにも対応しない画像が1枚でもあれば、何も書かずに止める", async () => {
  const fx = await restructureFixture();
  const files = [...["pc_01_FV.png", "sp_01_FV.png", "pc_02_CTA.png", "sp_02_CTA.png", "pc_03_X.png"]].map((name) => ({ name, path: "/x" }));
  await assert.rejects(fx.run({ unitImageFiles: files }), /置けるのは4枚|何も書いていません/);
  assert.equal(fx.log.length, 0);
});

test("dis-page: 旧ライブラリーの番号が無い（予約番号）ときは、コールアウトと外部同期の行に旧LPの記述を入れない", async () => {
  const { disCallout, fixExternalSyncLine } = await import("./lib/dis-page.mjs");
  const t = disCallout({ disId: "DIS-LP-0002", lp: null, oldPageId: null, dropboxFolderPath: "/d/x" }).callout.rich_text.map((x) => x.text.content).join("");
  assert.ok(t.startsWith("番号: DIS-LP-0002（DIS）。このページが正。") && !t.includes("旧ページ") && !t.includes("＝ "));
  const l = fixExternalSyncLine("- 外部同期: CBS=未同期 ／ Notion=未登録 ／ Dropbox=未保存", { dropboxFolderPath: "/d/x", lp: null });
  assert.ok(!l.includes("旧ライブラリー") && l.includes("Notion=登録済み（このページ）"));
});

test("restructure-batch: 何も書いていない停止は「飛ばした」、書込みのエラーは「失敗」に分ける", async () => {
  const { classify, MAX_CONSECUTIVE_FAILURES } = await import("./restructure-batch.mjs");
  assert.equal(classify(0, "{}"), "success");
  assert.equal(classify(1, "Error: DIS-LP-0157: PCかSPの画像が無いUnit: U1。何も書いていません"), "skipped");
  assert.equal(classify(1, "DIS-LP-0001 に対応するLP番号がありません"), "skipped");
  assert.equal(classify(1, "Error: DIS-LP-0009: U3 の画像の挿入に失敗したため、元の画像は消さずに止めました"), "failed");
  assert.equal(classify(1, "Error: 元のブロックの削除に失敗して止めました"), "failed");
  assert.equal(MAX_CONSECUTIVE_FAILURES, 3);
});

// ---- 28章の登録の値は、各LPの内容から作る（固定の文を持たない） ----
test("lp28-props: メイン訴求・取得日・タグは、そのLPのanalysis・itemから作り、別のLPの文を入れない", async () => {
  const { lp28Values, stampMarkdown } = await import("./lib/lp28-props.mjs");
  const md = "# LP-0999｜テストブランド｜LP分析（統一28章 v4.0）\n\n| ヘッダーメタ | 内容 |\n| --- | --- |\n| ステータス | 完成（v1.0）。PCのみ |\n\n---\n\n### Section 01\n### Section 02\n";
  const v = lp28Values({ md, item: { date: "2026-12-01", sourceDetailUrl: "https://example.com/a" }, analysis: { summary: "ヨガ教室の体験申込LP。続きの文。", notionProps: { "カテゴリ": "その他", "配色タグ": ["グリーン"] } }, lpId: "LP-0999", disId: "DIS-LP-0999" });
  assert.equal(v.props["メイン訴求"], "ヨガ教室の体験申込LP。");
  assert.equal(v.props["取得日"], "2026-12-01");
  assert.deepEqual(v.props["配色タグ"], ["グリーン"]);
  assert.equal(v.sections, 2);
  const all = JSON.stringify(v) + stampMarkdown({ lpId: "LP-0999", disId: "DIS-LP-0999", date: v.date, sections: v.sections, status: v.status, dropboxBase: "/d" });
  assert.ok(!/炭酸|フランス|オランジーナ|2026-11-10|PC画像の全6Section/.test(all));
  // analysisが無ければ、メイン訴求やタグは入れない（推測しない）
  const w = lp28Values({ md, item: { date: "2026-12-01" }, analysis: {}, lpId: "LP-0999", disId: "DIS-LP-0999" });
  assert.ok(!("メイン訴求" in w.props) && !("配色タグ" in w.props));
});

test("add-unit-images: 末尾の見出しが無いページに、各Unitの下へPC→SPの画像を足す。消すものは無く、コールアウトが無ければ冒頭に足す", async () => {
  const fx = await restructureFixture({ dropOld: ["co", "h-pc", "i1", "i2", "h-sp", "i3", "i4"] });
  const n0 = fx.blocks.length;
  const r = await fx.add();
  assert.deepEqual(r.inserted.map((x) => x.images), [["pc_01_FV.png", "sp_01_FV.png"], ["pc_02_CTA.png", "sp_02_CTA.png"]]);
  assert.equal(fx.blocks.length, n0 + 4 + 1); // 画像4枚＋コールアウト1つ
  assert.equal(fx.blocks[0].type, "callout");
  assert.ok(fx.log.includes("insertAtStart") && !fx.log.some((x) => x.startsWith("delete")));
  assert.deepEqual(r.steps.filter((x) => /コールアウト/.test(x)), ["コールアウトを冒頭に新しく追加"]);
  assert.ok(fx.log.some((x) => x.startsWith("props:")));
});

test("add-unit-images: Unitの下にすでに画像がある・末尾の見出しがある・置けない画像があるときは、何も書かずに止める", async () => {
  const a = await restructureFixture(); // 末尾の見出しがある
  await assert.rejects(a.add(), /末尾の「Unit画像」の見出しがあります/);
  assert.equal(a.log.length, 0);
  const b = await restructureFixture({ dropOld: ["h-pc", "i1", "i2", "h-sp", "i3", "i4"] });
  await b.add(); // 1回目は成功
  await assert.rejects(b.add(), /すでに画像があります/); // 2回目は、二重に置かない
  const c = await restructureFixture({ dropOld: ["h-pc", "i1", "i2", "h-sp", "i3", "i4"] });
  await assert.rejects(c.add({ unitImageFiles: [{ name: "pc_09_X.png", path: "/x" }] }), /置けるのは0枚/);
});

test("dis-page: 28章が入っていないページのコールアウトは、28章を含むと書かない", async () => {
  const { disCallout } = await import("./lib/dis-page.mjs");
  const t = disCallout({ disId: "DIS-LP-0002", lp: null, oldPageId: null, dropboxFolderPath: "/d/x", has28: false }).callout.rich_text.map((x) => x.text.content).join("");
  assert.ok(!t.includes("28章分析（章1〜29）") && t.includes("28章分析は、このページには入っていない"));
});

test("register-new-dis: ローカルの同期フォルダへ上書きせずにコピーし、Dropbox側で全ファイルが見えるまで待つ", async () => {
  const { copyToLocalDropbox, waitForSync } = await import("./register-new-dis.mjs");
  const src = await fs.mkdtemp(path.join(os.tmpdir(), "dis-src-")), root = await fs.mkdtemp(path.join(os.tmpdir(), "dis-dbx-"));
  await fs.writeFile(path.join(src, "a.txt"), "hello"); await fs.writeFile(path.join(src, "b.txt"), "world!");
  const plan = [{ local: path.join(src, "a.txt"), remote: "/x/F/a.txt" }, { local: path.join(src, "b.txt"), remote: "/x/F/sub/b.txt" }];
  const { copied } = await copyToLocalDropbox({ plan, folder: "/x/F", root });
  assert.equal(await fs.readFile(path.join(root, "x/F/sub/b.txt"), "utf8"), "world!");
  await assert.rejects(copyToLocalDropbox({ plan, folder: "/x/F", root }), /すでに/); // 2回目は、何もコピーしない
  let n = 0;
  const listFolder = async (d) => { n++; const all = { "/x/F": [{ tag: "folder", path: "/x/F/sub" }, { tag: "file", path: "/x/F/a.txt", size: n > 2 ? 5 : 0 }], "/x/F/sub": [{ tag: "file", path: "/x/F/sub/b.txt", size: 6 }] }; return all[d] || []; };
  const r = await waitForSync({ copied, folder: "/x/F", listFolder, intervalSec: 0 });
  assert.ok(r.ok && n > 2); // 最初は大きさが合わず、同期が進んでから完了になる
  const bad = await waitForSync({ copied, folder: "/x/F", listFolder: async () => [], timeoutSec: 0, intervalSec: 0 });
  assert.equal(bad.ok, false);
});

test("register-new-dis: sections_by_unit/index.json は、あればDropboxに置く計画に入り、すでに計画にあれば重ねない", async () => {
  const { sectionsIndexFile } = await import("./register-new-dis.mjs");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dis-idx-"));
  assert.deepEqual(await sectionsIndexFile(dir, []), []); // ファイルが無ければ、何も足さない
  await fs.mkdir(path.join(dir, "files/01_Normal_Images/sections_by_unit"), { recursive: true });
  await fs.writeFile(path.join(dir, "files/01_Normal_Images/sections_by_unit/index.json"), "{}");
  const r = await sectionsIndexFile(dir, []);
  assert.equal(r.length, 1);
  assert.equal(r[0].rel, "01_Normal_Images/sections_by_unit/index.json");
  assert.equal(r[0].local, path.join(dir, "files/01_Normal_Images/sections_by_unit/index.json"));
  assert.deepEqual(await sectionsIndexFile(dir, [{ rel: "01_Normal_Images/sections_by_unit/index.json", local: "x" }]), []); // 二重にしない
});

test("lp28-align: 旧28章を v4.0 の形にそろえる（章名・ヘッダーメタ・章29の移動。中身は変えない）", async () => {
  const { refTitles, parseChapters, alignToV40 } = await import("./lib/lp28-align.mjs");
  const ref = refTitles("## 1. 基本情報\n\n## 8. 全Section分析（固定15項目）\n\n## 24. 更新・検証記録\n\n## 28. 実行・重複防止記録\n");
  assert.equal(ref[8], "全Section分析（固定15項目）");
  const md = ["# LP-0009｜X｜LP分析", "", "## 1. 基本情報", "", "| 項目 | 内容 | 根拠 |", "|---|---|---|", "| 商材 | 物販 | a |", "", "## 8. 全Section分析", "", "本文8", "", "## 24. 更新・検証記録", "", "本文24", "", "## 28. 実行・重複防止記録", "", "本文28", "", "## 29. 更新履歴", "", "- 履歴"].join("\n");
  const r = alignToV40({ md, ref, lp: "LP-0009", brand: "X", disId: "DIS-LP-0099", props: {}, thumbnailRef: null });
  const ch = parseChapters(r.md).chapters;
  assert.ok(!ch.some((c) => c.n === 29)); // 章29は、章24の末尾へ移す
  assert.ok(ch.find((c) => c.n === 24).body.includes("本文24") && ch.find((c) => c.n === 24).body.includes("- 履歴"));
  assert.equal(ch.find((c) => c.n === 8).title, "全Section分析（固定15項目）");
  assert.ok(ch.find((c) => c.n === 8).body.includes("本文8")); // 中身は変えない
  assert.ok(r.md.startsWith("# LP-0009｜X｜LP分析（統一28章 v4.0）") && r.md.includes("| ヘッダーメタ | 内容 |"));
  assert.ok(r.mapping.some((m) => m.n === 29 && m.kind.includes("章24")));
  assert.ok(r.mapping.filter((m) => m.kind.startsWith("足す")).length >= 1); // 旧28章に無い章は、足して「未確認」と書く
});

test("capture-queue: 撮影の待ち行列。rdlp は --from-archive を付け、DRY_RUN のローカル撮影だけを呼ぶ", async () => {
  const { buildArgs } = await import("./capture-queue.mjs");
  const q = JSON.parse(await fs.readFile("data/dis-capture-queue.json", "utf8"));
  assert.equal(q.media, "lp");
  assert.ok(q.items.length > 0);
  assert.equal(new Set(q.items.map((i) => i.url)).size, q.items.length); // 重複なし
  const rd = buildArgs({ url: "https://rdlp.jp/archives/otherdesign/lp/1", fromArchive: true }, "2026-11-20");
  assert.ok(rd.includes("--from-archive") && rd.includes("--capture"));
  const real = buildArgs({ url: "https://example.com/", fromArchive: false }, "2026-11-20");
  assert.ok(!real.includes("--from-archive") && !real.includes("--apply"));
});

test("find-rdlp: 実ページURLと一致する紹介ページだけを採用し、403では止まる（回避しない）", async () => {
  const { findRdlpFor, keywordsFor, normalizeUrl } = await import("./find-rdlp.mjs");
  assert.equal(normalizeUrl("https://www.Example.com/a/b/?x=1#h"), "example.com/a/b");
  assert.deepEqual(keywordsFor("https://www.ministop.co.jp/syohin/sweets/softcream/gohoubisoft-montblanc/").slice(0, 1), ["ministop"]);
  const card = (id) => `<div class="lp-card lp-show-wrap"><div class="lp-card-img"><a href="/archives/otherdesign/lp/${id}"><img alt="t${id}"></a></div><div class="lp-card-label">t${id}</div><input name="post_id" value="${id}"></div>`;
  const detail = (real) => `<html><a class="url_check" href="${real}"><img src="/x.jpg"></a></html>`;
  const pages = {
    "https://rdlp.jp/archives/otherdesign/lp/1": detail("https://www.ministop.co.jp/other/"),
    "https://rdlp.jp/archives/otherdesign/lp/2": detail("https://www.ministop.co.jp/syohin/sweets/softcream/gohoubisoft-montblanc"),
  };
  const getter = { robots: async () => true, get: async (u) => (u.includes("/lp-archive/search") ? { ok: true, status: 200, text: card(1) + card(2) } : { ok: true, status: 200, text: pages[u] || "" }) };
  const noSleep = () => Promise.resolve();
  const r = await findRdlpFor("https://www.ministop.co.jp/syohin/sweets/softcream/gohoubisoft-montblanc/", { getter, sleep: noSleep });
  assert.equal(r.status, "found");
  assert.equal(r.rdlpUrl, "https://rdlp.jp/archives/otherdesign/lp/2");
  const none = await findRdlpFor("https://www.ministop.co.jp/zzz/", { getter, sleep: noSleep });
  assert.equal(none.status, "notfound");
  const blocked = await findRdlpFor("https://www.ministop.co.jp/zzz/", { getter: { robots: async () => true, get: async () => ({ ok: false, status: 403, text: "" }) }, sleep: noSleep });
  assert.equal(blocked.status, "blocked");
});

test("capture-queue: アーカイブ揃え直しの一覧（libraryId・rdlpUrl）を、撮影の形にそろえ、rdlpUrlがないものは対象にしない", async () => {
  const { normalizeQueue, buildArgs } = await import("./capture-queue.mjs");
  const q = JSON.parse(await fs.readFile("data/dis-archive-align-queue.json", "utf8"));
  const n = normalizeQueue(q);
  assert.ok(n.items.length > 0 && n.items.length === q.items.filter((i) => i.rdlpUrl).length);
  assert.ok(n.items.every((i) => i.fromArchive && /^https:\/\/rdlp\.jp\/archives\/otherdesign\/lp\/\d+$/.test(i.url)));
  assert.ok(buildArgs(n.items[0], "2026-11-20").includes("--from-archive"));
  assert.equal(new Set(q.items.map((i) => i.libraryId)).size, q.items.length);
});

test("archive-shots: 新しいLP番号（LP-0250〜）で、アーカイブ画像を案件別フォルダに保存する。PCとSPが同じ画像ならSPは保存せず、既存のフォルダは上書きしない", async () => {
  const { default: sharp } = await import("sharp");
  const { shootOne, nextLpNumber, safeTitle, samePixels } = await import("./archive-shots.mjs");
  const mk = (w, h, c) => sharp({ create: { width: w, height: h, channels: 3, background: c } }).png().toBuffer();
  const pc = await mk(952, 3000, "#336699"), sp = await mk(750, 4000, "#cc6633");
  const pages = { "https://rdlp.jp/archives/otherdesign/lp/777": `<img alt="PC版" src="/image/rdlp/777/full.jpg"><img alt="スマホ版" src="/image/rdlp/777/full_1.jpg">`, "https://rdlp.jp/archives/otherdesign/lp/778": `<img alt="PC版" src="/image/rdlp/778/full.jpg"><img alt="スマホ版" src="/image/rdlp/778/full_1.jpg">` };
  const imgs = { "https://rdlp.jp/image/rdlp/777/full.jpg": pc, "https://rdlp.jp/image/rdlp/777/full_1.jpg": sp, "https://rdlp.jp/image/rdlp/778/full.jpg": pc, "https://rdlp.jp/image/rdlp/778/full_1.jpg": pc };
  const fetchImpl = async (u) => (pages[u] ? { ok: true, status: 200, text: async () => pages[u] } : imgs[u] ? { ok: true, status: 200, arrayBuffer: async () => imgs[u].buffer.slice(imgs[u].byteOffset, imgs[u].byteOffset + imgs[u].length) } : { ok: false, status: 404 });
  const dest = await fs.mkdtemp(path.join(os.tmpdir(), "shots-dest-"));
  const dry = await shootOne({ rdlpUrl: "https://rdlp.jp/archives/otherdesign/lp/777", libraryId: "LP-0250", title: "テスト/名前", destRoot: dest, apply: false, fetchImpl });
  assert.deepEqual(dry.devices, ["pc", "sp"]);
  assert.deepEqual((await fs.readdir(dest)), []); // ドライランは、何も書かない
  const r = await shootOne({ rdlpUrl: "https://rdlp.jp/archives/otherdesign/lp/777", libraryId: "LP-0250", title: "テスト/名前", destRoot: dest, apply: true, fetchImpl });
  assert.deepEqual((await fs.readdir(r.folder)).sort(), ["LP-0250_テスト_名前_PC_FV.png", "LP-0250_テスト_名前_PC_全体.png", "LP-0250_テスト_名前_SP_FV.png", "LP-0250_テスト_名前_SP_全体.png"]);
  await assert.rejects(() => shootOne({ rdlpUrl: "https://rdlp.jp/archives/otherdesign/lp/777", libraryId: "LP-0250", title: "テスト/名前", destRoot: dest, apply: true, fetchImpl }), /上書きしません/);
  const same = await shootOne({ rdlpUrl: "https://rdlp.jp/archives/otherdesign/lp/778", libraryId: "LP-0251", title: "同じ画像", destRoot: dest, apply: true, fetchImpl });
  assert.deepEqual(same.devices, ["pc"]);
  assert.ok(same.notes[0].includes("SPは保存しない"));
  assert.equal(await samePixels(pc, sp), false);
  assert.equal(safeTitle("a/b:c"), "a_b_c");
  assert.equal(nextLpNumber({ lp: { existingMax: 249, nextNumber: 250 } }, { items: [] }, { reserved: [] }), 250);
  assert.throws(() => nextLpNumber({ lp: { existingMax: 249, nextNumber: 252 } }, { items: [] }, { reserved: [] }), /連続していません/);
});

test("renumber-copy: 名前の中のLP-nnnnを新番号に置き換え、重複のLPは除外し、元は変更せず、既存は上書きしない", async () => {
  const { buildLookup, renameRel, planCopy, applyCopy } = await import("./renumber-copy.mjs");
  const lookup = buildLookup({ items: [{ oldLp: "LP-0014", newId: "DIS-LP-0014", status: "adopted", oldDisIds: ["DIS-LP-0200"] }, { oldLp: "LP-0136", newId: "DIS-LP-0135", status: "adopted" }, { oldLp: "LP-0135", newId: null, status: "excluded_duplicate", oldDisIds: ["DIS-LP-0138"] }] }, { relations: [{ disId: "DIS-LP-0316", libraryId: "LP-0136" }] });
  assert.equal(renameRel("02_セクション別/01_FV/PC/LP-0136_x_PC_01_FV.png", lookup).newRel, "02_セクション別/01_FV/PC/DIS-LP-0135_x_PC_01_FV.png");
  assert.equal(renameRel("01_案件別/DIS-LP-0200_x/DIS-LP-0200_x_PC.png", lookup).newRel, "01_案件別/DIS-LP-0014_x/DIS-LP-0014_x_PC.png"); // 旧DISの連番は、LP番号を引いて、新番号にする
  assert.equal(renameRel("a/DIS-LP-0316_y.png", lookup).newRel, "a/DIS-LP-0135_y.png"); // 手元の関連付けからも引く
  assert.equal(renameRel("a/DIS-LP-0138_z.png", lookup).excluded, true); // 重複のLPの旧DIS番号
  assert.deepEqual(renameRel("a/DIS-LP-0999_z.png", lookup).unmapped, ["DIS-LP-0999"]);
  assert.equal(renameRel("01_案件別/LP-0135_x/a.png", lookup).excluded, true);
  assert.deepEqual(renameRel("01_案件別/LP-9999_x/a.png", lookup).unmapped, ["LP-9999"]);
  const src = await fs.mkdtemp(path.join(os.tmpdir(), "rn-src-")), dest = await fs.mkdtemp(path.join(os.tmpdir(), "rn-dst-"));
  const w = async (rel, t) => { await fs.mkdir(path.dirname(path.join(src, rel)), { recursive: true }); await fs.writeFile(path.join(src, rel), t); };
  await w("01_案件別/LP-0014_チョコ/LP-0014_チョコ_PC_全体.png", "aaa");
  await w("02_セクション別/01_FV/PC/LP-0014_チョコ_PC_01_FV.png", "bb");
  await w("02_セクション別/01_FV/PC/LP-0135_重複_PC_01_FV.png", "cc");
  const plan = await planCopy(src, ["01_案件別", "02_セクション別"], lookup);
  assert.equal(plan.copies.length, 2); assert.equal(plan.excluded.length, 1); assert.equal(plan.unmapped.length, 0);
  await w("01_案件別/DIS-LP-0999_未対応/x.png", "zz");
  const strict = await planCopy(src, ["01_案件別"], lookup);
  assert.equal(strict.unmapped.length, 1);
  const lenient = await planCopy(src, ["01_案件別"], lookup, { skipUnmapped: true });
  assert.equal(lenient.unmapped.length, 0); assert.equal(lenient.skipped.length, 1);
  const r = await applyCopy(src, dest, plan);
  assert.equal(r.done, 2);
  assert.ok(await fs.access(path.join(dest, "01_案件別/DIS-LP-0014_チョコ/DIS-LP-0014_チョコ_PC_全体.png")).then(() => true, () => false));
  assert.ok(await fs.access(path.join(src, "01_案件別/LP-0014_チョコ/LP-0014_チョコ_PC_全体.png")).then(() => true, () => false)); // 元は残る
  const again = await applyCopy(src, dest, plan);
  assert.equal(again.skipped, 2); // 再実行は、同じ容量ならスキップ
  await fs.writeFile(path.join(dest, "01_案件別/DIS-LP-0014_チョコ/DIS-LP-0014_チョコ_PC_全体.png"), "different");
  await assert.rejects(() => applyCopy(src, dest, plan), /上書きしません/);
});

test("move-archive-out: 01_案件別のDIS-LP-0316〜0328だけを外へ移し、LP-nnnnは動かさず、既存は上書きしない", async () => {
  const { isTarget, planMoves, applyMoves } = await import("./move-archive-out.mjs");
  assert.equal(isTarget("DIS-LP-0316_x"), true);
  assert.equal(isTarget("DIS-LP-0328"), true);
  assert.equal(isTarget("DIS-LP-0315_x"), false);
  assert.equal(isTarget("DIS-LP-0329_x"), false);
  assert.equal(isTarget("LP-0320_x"), false);
  const src = await fs.mkdtemp(path.join(os.tmpdir(), "mv-src-"));
  const w = async (rel, t) => { await fs.mkdir(path.dirname(path.join(src, rel)), { recursive: true }); await fs.writeFile(path.join(src, rel), t); };
  await w("01_案件別/DIS-LP-0316_a/a.png", "1");
  await w("01_案件別/LP-0014_b/b.png", "2");
  await w("01_案件別/DIS-LP-0200_c/c.png", "3");
  await w("02_セクション別/01_FV/PC/DIS-LP-0316_a_PC_01_FV.png", "4");
  const p1 = await planMoves(src, "96_参考_アーカイブ版");
  assert.equal(p1.moves.length, 1);
  const p2 = await planMoves(src, "96_参考_アーカイブ版", { withSections: true });
  assert.equal(p2.moves.length, 2);
  const r = await applyMoves(p2);
  assert.equal(r.done, 2);
  const has = (rel) => fs.access(path.join(src, rel)).then(() => true, () => false);
  assert.ok(await has("96_参考_アーカイブ版/01_案件別/DIS-LP-0316_a/a.png"));
  assert.ok(await has("96_参考_アーカイブ版/02_セクション別/01_FV/PC/DIS-LP-0316_a_PC_01_FV.png"));
  assert.ok(!(await has("01_案件別/DIS-LP-0316_a")));
  assert.ok(await has("01_案件別/LP-0014_b/b.png"));
  assert.ok(await has("01_案件別/DIS-LP-0200_c/c.png"));
  await w("01_案件別/DIS-LP-0316_a/a.png", "again");
  const p3 = await planMoves(src, "96_参考_アーカイブ版");
  assert.equal(p3.conflicts.length, 1);
  await assert.rejects(() => applyMoves(p3), /上書きしません/);
});

test("section-audit: セクション画像の取得状況を、全体画像・PC/SP・種類数から区分する", async () => {
  const { scan, classify } = await import("./section-audit.mjs");
  const src = await fs.mkdtemp(path.join(os.tmpdir(), "sa-"));
  const w = async (rel) => { await fs.mkdir(path.dirname(path.join(src, rel)), { recursive: true }); await fs.writeFile(path.join(src, rel), "x"); };
  await w("01_案件別/LP-0001_a/LP-0001_a_PC_全体.png");
  await w("01_案件別/LP-0002_b/LP-0002_b_PC_全体.png");
  await w("01_案件別/LP-0003_c/readme.txt");
  await w("01_案件別/LP-0004_d/LP-0004_d_PC_全体.png");
  await w("02_セクション別/01_FV/PC/LP-0002_b_PC_01_FV.png");
  await w("02_セクション別/01_FV/PC/LP-0004_d_PC_01_FV.png");
  await w("02_セクション別/01_FV/SP/LP-0004_d_SP_01_FV.png");
  await w("02_セクション別/02_悩み提起/PC/LP-0004_d_PC_02_悩み提起.png");
  await w("02_セクション別/02_悩み提起/SP/LP-0004_d_SP_02_悩み提起.png");
  const { by, kinds } = await scan(src);
  assert.deepEqual(kinds, ["01_FV", "02_悩み提起"]);
  assert.equal(classify(by.get("LP-0001")), "セクション未取得（全体画像あり）");
  assert.equal(classify(by.get("LP-0002")), "SPなし");
  assert.equal(classify(by.get("LP-0003")), "全体画像なし");
  assert.equal(classify(by.get("LP-0004")), "取得済み");
  assert.equal(classify(by.get("LP-0099")), "全体画像なし");
});

test("section-review-prep: 全体画像の区切りと、切り出し一覧の配置を計算する（実画像でシートが作れる）", async () => {
  const { sliceRanges, gridPositions, kindCode, collect } = await import("./section-review-prep.mjs");
  assert.deepEqual(sliceRanges(3200, 1500), [[0, 1500], [1500, 1500], [3000, 200]]);
  assert.deepEqual(sliceRanges(1000, 1500), [[0, 1000]]);
  const g = gridPositions(6, 5, 100, 200, 10);
  assert.deepEqual(g[0], { left: 10, top: 10 });
  assert.deepEqual(g[5], { left: 10, top: 220 });
  assert.equal(kindCode("06_ベネフィット"), "K06");
  const { default: sharp } = await import("sharp");
  const src = await fs.mkdtemp(path.join(os.tmpdir(), "srp-"));
  const mk = async (rel, w, h) => { await fs.mkdir(path.dirname(path.join(src, rel)), { recursive: true }); await sharp({ create: { width: w, height: h, channels: 3, background: "#88c" } }).png().toFile(path.join(src, rel)); };
  await mk("01_案件別/LP-0001_a/LP-0001_a_PC_全体.png", 400, 4000);
  await mk("02_セクション別/01_FV/PC/LP-0001_a_PC_01_FV.png", 400, 600);
  await mk("02_セクション別/06_ベネフィット/PC/LP-0001_a_PC_06_ベネフィット.png", 400, 700);
  const c = await collect(src, "LP-0001");
  assert.ok(c.full.PC); assert.equal(c.full.SP, null);
  assert.equal(c.sections.PC.length, 2); assert.equal(c.sections.SP.length, 0);
});

test("section-review-summary: 判定を集計し、要修正と不足の一覧を作る", async () => {
  const { summarize } = await import("./section-review-summary.mjs");
  const s = summarize([
    { lp: "LP-0001", devices: { PC: { sections: [{ file: "a", assignedKind: "01_FV", verdict: "ok" }, { file: "b", assignedKind: "06_ベネフィット", verdict: "wrong_kind", correctKind: "02_悩み提起", note: "n" }], missing: [{ kind: "10_FAQ", evidence: "e" }] } } },
    { lp: "LP-0002", devices: { PC: { sections: [{ file: "c", assignedKind: "01_FV", verdict: "ok" }], missing: [] }, SP: { sections: [{ file: "d", assignedKind: "09_CTA", verdict: "mixed" }] } } },
  ]);
  assert.equal(s.reviewed, 2);
  assert.equal(s.verdicts.ok, 2); assert.equal(s.verdicts.wrong_kind, 1); assert.equal(s.verdicts.mixed, 1);
  assert.equal(s.fixes.length, 2); assert.equal(s.missing.length, 1);
  assert.deepEqual(s.problemLps, ["LP-0001", "LP-0002"]);
});

test("section-rename-plan: DIS-LP-…のファイル名を分解し、対応表・関係表・タイトルでLP番号を推定する", async () => {
  const { parseDisName, resolveLp, norm } = await import("./section-rename-plan.mjs");
  const p = parseDisName("DIS-LP-0317_チョコボール_PC_01_FV.png");
  assert.deepEqual([p.dis, p.name, p.dev, p.seq, p.kindName], ["DIS-LP-0317", "チョコボール", "PC", "01", "FV"]);
  assert.equal(parseDisName("LP-0001_a_PC_01_FV.png"), null);
  const map = { items: [{ oldLp: "LP-0001", title: "ルミアグラス", oldDisIds: ["DIS-LP-0004"] }, { oldLp: "LP-0014", title: "チョコボール", oldDisIds: [] }, { oldLp: "LP-0181", title: "Qast_Clone", oldDisIds: [] }] };
  const rel = { relations: [{ disId: "DIS-LP-0099", libraryId: "LP-0050" }] };
  assert.equal(resolveLp({ dis: "DIS-LP-0004", name: "x" }, map, rel).lp, "LP-0001");
  assert.equal(resolveLp({ dis: "DIS-LP-0099", name: "x" }, map, rel).lp, "LP-0050");
  assert.equal(resolveLp({ dis: "DIS-LP-0317", name: "チョコボール" }, map, rel).basis, "タイトル一致");
  assert.equal(resolveLp({ dis: "DIS-LP-0319", name: "Qast Clone" }, map, rel).lp, "LP-0181");
  assert.equal(resolveLp({ dis: "DIS-LP-0500", name: "全然ちがう" }, map, rel), null);
  assert.equal(norm("PASTA de PON"), norm("PASTA_de_PON"));
});

test("crop-fv: 全体画像の上端からFVを切り出し、02_セクション別/01_FVへ新規保存し、既存は上書きしない", async () => {
  const { planFv, cropFv } = await import("./crop-fv.mjs");
  const { default: sharp } = await import("sharp");
  const src = await fs.mkdtemp(path.join(os.tmpdir(), "cf-"));
  await fs.mkdir(path.join(src, "01_案件別/LP-0029_テスト"), { recursive: true });
  await fs.mkdir(path.join(src, "02_セクション別/01_FV/SP"), { recursive: true });
  await sharp({ create: { width: 390, height: 5000, channels: 3, background: "#cc8" } }).png().toFile(path.join(src, "01_案件別/LP-0029_テスト/LP-0029_テスト_SP_全体.png"));
  const plan = await planFv(src, "LP-0029", "SP");
  assert.ok(plan.out.endsWith("02_セクション別/01_FV/SP/LP-0029_テスト_SP_01_FV.png"));
  await assert.rejects(() => cropFv(plan, 9999), /不正/);
  const r = await cropFv(plan, 1200);
  assert.equal(r.height, 1200);
  const m = await sharp(plan.out).metadata();
  assert.deepEqual([m.width, m.height], [390, 1200]);
  await assert.rejects(() => cropFv(plan, 1200), /上書きしません/);
  await assert.rejects(() => planFv(src, "LP-0099", "SP"), /0 件/);
});

test("copy-lp-source: 旧ライブラリーの全体・FV画像を01_案件別へコピーし、元は変更せず、既存は上書きしない", async () => {
  const { planFor, applyCopy, TARGETS } = await import("./copy-lp-source.mjs");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cls-"));
  const items = planFor(root, TARGETS[0]);
  assert.equal(items.length, 4);
  assert.ok(items[0].to.endsWith("10_デザイン/01_言語化ラボ/10_LP/01_案件別/LP-0223_タニカのあまざけ/LP-0223_タニカのあまざけ_PC_全体.png"));
  assert.ok(items[0].from.includes("LP-0227_タニカのあまざけ") && items[0].from.endsWith("LP-0227_PC_full_page_20260927.png"));
  for (const it of items.slice(0, 3)) { await fs.mkdir(path.dirname(it.from), { recursive: true }); await fs.writeFile(it.from, it.what); }
  const r = await applyCopy(items);
  assert.equal(r.copied, 3); assert.equal(r.missing.length, 1);
  assert.equal(await fs.readFile(items[0].to, "utf8"), "PC 全体");
  assert.equal(await fs.readFile(items[0].from, "utf8"), "PC 全体");
  const again = await applyCopy(items);
  assert.equal(again.skipped, 3); assert.equal(again.copied, 0);
  await fs.writeFile(items[0].to, "different-size-content");
  await assert.rejects(() => applyCopy(items), /上書きしません/);
});

test("cut-sections: 計画を検証し（範囲・種類・順番・重なり）、全体画像から切り出して新規のみ保存する", async () => {
  const { validateSections, outName, runPlan, KINDS } = await import("./cut-sections.mjs");
  assert.equal(KINDS.length, 16);
  assert.equal(outName("LP-0227_タニカ", "PC", 0, "01_FV"), "LP-0227_タニカ_PC_01_FV.png");
  assert.equal(outName("LP-0227_タニカ", "SP", 5, "06_ベネフィット"), "LP-0227_タニカ_SP_06_ベネフィット.png");
  const bad = validateSections([{ y0: 0, y1: 50, kind: "01_FV" }, { y0: 40, y1: 3000, kind: "99_x" }], 2000);
  assert.ok(bad.errors.some((e) => /60px 未満/.test(e)));
  assert.ok(bad.errors.some((e) => /種類が不正/.test(e)));
  assert.ok(bad.errors.some((e) => /超えています/.test(e)));
  const ok = validateSections([{ y0: 0, y1: 900, kind: "01_FV" }, { y0: 850, y1: 2000, kind: "02_悩み提起" }], 2000);
  assert.equal(ok.errors.length, 0); assert.ok(ok.warnings.some((w) => /重なって/.test(w)));
  const { default: sharp } = await import("sharp");
  const src = await fs.mkdtemp(path.join(os.tmpdir(), "cs-"));
  await fs.mkdir(path.join(src, "01_案件別/LP-0227_テスト"), { recursive: true });
  await sharp({ create: { width: 300, height: 2000, channels: 3, background: "#aac" } }).png().toFile(path.join(src, "01_案件別/LP-0227_テスト/LP-0227_テスト_PC_全体.png"));
  const plan = { lp: "LP-0227", folder: "LP-0227_テスト", devices: { PC: { sections: [{ y0: 0, y1: 900, kind: "01_FV" }, { y0: 900, y1: 2000, kind: "11_フッター" }] } } };
  const dry = await runPlan(src, plan);
  assert.equal(dry.cuts.length, 2); assert.equal(dry.created, 0);
  const real = await runPlan(src, plan, { apply: true });
  assert.equal(real.created, 2); assert.equal(real.createdFiles.length, 2);
  const m = await sharp(path.join(src, "02_セクション別/01_FV/PC/LP-0227_テスト_PC_01_FV.png")).metadata();
  assert.deepEqual([m.width, m.height], [300, 900]);
  const again = await runPlan(src, plan, { apply: true });
  assert.equal(again.created, 0); assert.equal(again.skipped, 2);
  const badPlan = { ...plan, devices: { PC: { sections: [{ y0: 0, y1: 99999, kind: "01_FV" }] } } };
  const r2 = await runPlan(src, badPlan, { apply: true });
  assert.ok(r2.errors.length && r2.created === 0);
});

test("full-edge-audit: 末尾の空白・幅の違い・切り出し範囲の過不足を、疑いとして出す", async () => {
  const { tailBlank, mode, flagsFor } = await import("./full-edge-audit.mjs");
  assert.equal(tailBlank([false, true, true, true]), 3);
  assert.equal(tailBlank([true, false]), 0);
  assert.equal(mode([1366, 1366, 1280]), 1366);
  assert.deepEqual(flagsFor({ width: 1366, height: 5000, tailBlank: 20, bottomTouch: false, coverage: 1 }, 1366), []);
  assert.ok(flagsFor({ width: 1366, height: 5000, tailBlank: 1800, bottomTouch: false, coverage: 1 }, 1366)[0].includes("末尾が空白"));
  assert.ok(flagsFor({ width: 1366, height: 5000, tailBlank: 0, bottomTouch: true, coverage: 1 }, 1366)[0].includes("切れている"));
  assert.ok(flagsFor({ width: 750, height: 15046, tailBlank: 30, bottomTouch: false, coverage: 1 }, 390).some((s) => s.includes("幅が他と違う")));
  assert.ok(flagsFor({ width: 390, height: 6000, tailBlank: 30, bottomTouch: false, coverage: 0.3 }, 390).some((s) => s.includes("小さい")));
  assert.ok(flagsFor({ width: 390, height: 900, tailBlank: 30, bottomTouch: false, coverage: null }, 390).some((s) => s.includes("高さ")));
});

test("lp-master-export: DropboxのWeb URL・セクション名の分解・構成の文字列", async () => {
  const { dropboxUrl, parseSectionName, structureText, flowText } = await import("./lp-master-export.mjs");
  assert.equal(flowText([{ kindName: "FV" }, { kindName: "特徴" }, { kindName: "特徴" }]), "FV→特徴→特徴");
  assert.equal(dropboxUrl("10_デザイン/a b/LP-0001_x", "home"), "https://www.dropbox.com/home/10_%E3%83%87%E3%82%B6%E3%82%A4%E3%83%B3/a%20b/LP-0001_x");
  assert.ok(dropboxUrl("a/LP&b.png", "preview").startsWith("https://www.dropbox.com/preview/a/LP%26b.png"));
  assert.deepEqual(parseSectionName("LP-0001_a_PC_03_特徴.png"), { dev: "PC", seq: 3, kindName: "特徴" });
  assert.equal(parseSectionName("LP-0001_a_PC_全体.png"), null);
  assert.equal(structureText([{ kindName: "FV" }, { kindName: "CTA" }, { kindName: "CTA" }, { kindName: "FAQ" }]), "FV > CTA×2 > FAQ");
});

test("rename-lp-folder: フォルダとファイルの番号を付け替え（移動のみ）、既存の同名は止める", async () => {
  const { planRename, applyRename, swap } = await import("./rename-lp-folder.mjs");
  assert.equal(swap("LP-0227_x_PC_01_FV.png", "LP-0227_x", "LP-0223_x"), "LP-0223_x_PC_01_FV.png");
  const src = await fs.mkdtemp(path.join(os.tmpdir(), "rl-"));
  const w = async (rel) => { await fs.mkdir(path.dirname(path.join(src, rel)), { recursive: true }); await fs.writeFile(path.join(src, rel), "x"); };
  await w("01_案件別/LP-0227_x/LP-0227_x_PC_全体.png");
  await w("01_案件別/LP-0227_x/LP-0227_x_SP_全体.png");
  await w("02_セクション別/01_FV/PC/LP-0227_x_PC_01_FV.png");
  await w("02_セクション別/01_FV/PC/LP-0228_y_PC_01_FV.png");
  await w("91_参考_概観図/LP-0227_x_SP_概観.png");
  const plan = await planRename(src, "LP-0227_x", "LP-0223_x");
  assert.equal(plan.moves.length, 5); assert.equal(plan.conflicts.length, 0);
  await applyRename(plan);
  const has = (r) => fs.access(path.join(src, r)).then(() => true, () => false);
  assert.ok(await has("01_案件別/LP-0223_x/LP-0223_x_PC_全体.png"));
  assert.ok(await has("02_セクション別/01_FV/PC/LP-0223_x_PC_01_FV.png"));
  assert.ok(await has("91_参考_概観図/LP-0223_x_SP_概観.png"));
  assert.ok(await has("02_セクション別/01_FV/PC/LP-0228_y_PC_01_FV.png")); // 他のLPは触らない
  assert.ok(!(await has("01_案件別/LP-0227_x")));
  await w("01_案件別/LP-0227_x/LP-0227_x_PC_全体.png");
  await w("01_案件別/LP-0223_x/LP-0223_x_PC_全体.png");
  const p2 = await planRename(src, "LP-0227_x", "LP-0223_x");
  assert.ok(p2.conflicts.length > 0);
  await assert.rejects(() => applyRename(p2), /止めます/);
});

test("compare-trees: 名前が違っても中身（ハッシュ）が同じなら、同じものとして数える", async () => {
  const { compareTrees, walk } = await import("./compare-trees.mjs");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ct-"));
  const w = async (rel, t) => { await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true }); await fs.writeFile(path.join(root, rel), t); };
  await w("A/DIS-LP-0001_x/a.png", "aaaa");       // Bに、別名で同じ中身
  await w("A/DIS-LP-0002_y/b.png", "bbbb");       // Bに、同じ容量で中身が違う
  await w("A/DIS-LP-0003_z/c.png", "cccccc");     // Bに無い
  await w("B/LP-0001_x/renamed.png", "aaaa");
  await w("B/LP-0002_y/b.png", "bbbX");
  const A = []; for await (const f of walk(path.join(root, "A"))) A.push(f);
  const B = []; for await (const f of walk(path.join(root, "B"))) B.push(f);
  const r = await compareTrees(A, B);
  assert.equal(r.total, 3); assert.equal(r.matched, 1); assert.equal(r.unmatched.length, 2);
  assert.ok(r.unmatched.some((u) => u.reason.includes("中身が違う")));
  assert.ok(r.unmatched.some((u) => u.reason.includes("容量のファイルがBにない")));
});

test("move-reference-folders: 91〜96だけを10_LPの外へ移し、01・02は動かさず、同名があれば止める", async () => {
  const { isRef, planMove, applyMove } = await import("./move-reference-folders.mjs");
  assert.equal(isRef("91_参考_概観図"), true); assert.equal(isRef("96_参考_アーカイブ版"), true);
  assert.equal(isRef("01_案件別"), false); assert.equal(isRef("97_x"), false);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mrf-"));
  const w = async (rel) => { await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true }); await fs.writeFile(path.join(root, rel), "x"); };
  await w("10_LP/01_案件別/LP-0001_a/a.png"); await w("10_LP/02_セクション別/01_FV/PC/b.png");
  await w("10_LP/93_参考_DIS分析ファイル/LP-0001/28ch/x.md"); await w("10_LP/91_参考_概観図/o.png");
  const dest = path.join(root, "02_LP参考資料");
  const plan = await planMove(path.join(root, "10_LP"), dest);
  assert.equal(plan.moves.length, 2); assert.equal(plan.conflicts.length, 0);
  await applyMove(plan, dest);
  const has = (r) => fs.access(path.join(root, r)).then(() => true, () => false);
  assert.ok(await has("02_LP参考資料/93_参考_DIS分析ファイル/LP-0001/28ch/x.md"));
  assert.ok(await has("02_LP参考資料/README.txt"));
  assert.ok(await has("10_LP/01_案件別/LP-0001_a/a.png")); assert.ok(await has("10_LP/02_セクション別/01_FV/PC/b.png"));
  assert.ok(!(await has("10_LP/91_参考_概観図")));
  await w("10_LP/91_参考_概観図/again.png");
  const p2 = await planMove(path.join(root, "10_LP"), dest);
  assert.ok(p2.conflicts.length > 0);
  await assert.rejects(() => applyMove(p2, dest), /止めます/);
});

test("capture-to-case: フォルダ名・コピー計画を作り、全体とFVを新規のみ案件別へ保存する", async () => {
  const { folderName, planCopies, copyNew } = await import("./capture-to-case.mjs");
  assert.equal(folderName("LP-0227", " 自衛官 募集 "), "LP-0227_自衛官_募集");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ctc-"));
  const tmp = path.join(root, "tmp"), src = path.join(root, "10_LP");
  await fs.mkdir(path.join(tmp, "01_Normal_Images"), { recursive: true });
  for (const f of ["LP-0227_PC_full.png", "LP-0227_PC_first_view.png", "LP-0227_SP_full.png"]) await fs.writeFile(path.join(tmp, "01_Normal_Images", f), f);
  const plan = planCopies(src, "LP-0227_自衛官募集", tmp, "LP-0227", ["pc", "sp"]);
  assert.equal(plan.length, 4);
  assert.ok(plan[0].to.endsWith("01_案件別/LP-0227_自衛官募集/LP-0227_自衛官募集_PC_全体.png"));
  const r = await copyNew(plan);
  assert.equal(r.copied.length, 3); assert.equal(r.missing.length, 1);
  const r2 = await copyNew(plan);
  assert.equal(r2.copied.length, 0); assert.equal(r2.skipped.length, 3);
});

test("capture-to-case --replace: 既存は削除せず日時つきで差し替え前へ移し、新しいものを保存する（元が無ければ、既存は動かさない）", async () => {
  const { planCopies, copyReplace } = await import("./capture-to-case.mjs");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "rep-"));
  const tmp = path.join(root, "tmp"), src = path.join(root, "10_LP"), bak = path.join(root, "bak");
  await fs.mkdir(path.join(tmp, "01_Normal_Images"), { recursive: true });
  await fs.writeFile(path.join(tmp, "01_Normal_Images", "LP-0227_PC_full.png"), "NEW");
  const plan = planCopies(src, "LP-0227_x", tmp, "LP-0227", ["pc"]);
  await fs.mkdir(path.dirname(plan[0].to), { recursive: true });
  await fs.writeFile(plan[0].to, "OLD"); await fs.writeFile(plan[1].to, "OLDFV");
  const r = await copyReplace(plan, bak, "S1");
  assert.equal(r.copied.length, 1); assert.equal(r.replaced.length, 1); assert.equal(r.missing.length, 1);
  assert.equal(await fs.readFile(plan[0].to, "utf8"), "NEW");
  assert.equal(await fs.readFile(r.replaced[0].backup, "utf8"), "OLD");
  assert.equal(await fs.readFile(plan[1].to, "utf8"), "OLDFV");
});

test("アーカイブ画像の取得: lp-archive の PC版・スマホ版を alt で振り分け、jpg と webp を重複として数えない", async () => {
  const { parseArchiveDeviceImages, parseArchiveFullImages } = await import("./lib/capture.mjs");
  const html = `<a href="https://x/"><img src="/image/lp-archive/103545/full.jpg.webp" alt="自衛官募集のLPデザイン（中途採用）PC版"></a>
    <a href="https://x/"><img src="/image/lp-archive/103546/full.jpg.webp" alt="自衛官募集のLPデザイン（中途採用）スマホ版"></a>
    <img src="/image/lp-archive/103605/200x400.jpg.webp" alt="関連PC版">`;
  const d = parseArchiveDeviceImages(html, "https://rdlp.jp/archives/otherdesign/lp/229262");
  assert.deepEqual(d.pc.map((x) => x.url), ["https://rdlp.jp/image/lp-archive/103545/full.jpg.webp"]);
  assert.deepEqual(d.sp.map((x) => x.url), ["https://rdlp.jp/image/lp-archive/103546/full.jpg.webp"]);
  const legacy = `<script type="application/ld+json">{"contentUrl": "https://rdlp.jp/image/lp-archive/103545/full.jpg"}</script><img src="/image/lp-archive/103545/full.jpg.webp">`;
  assert.equal(parseArchiveFullImages(legacy, "https://rdlp.jp/archives/otherdesign/lp/229262").length, 1);
});

test("export-dis-layer: same_lp のみレコード化し、reserved_for_library は対象外にする", async () => {
  const { toLayerRecord } = await import("./export-dis-layer.mjs");
  const analysis = {
    disId: "DIS-LP-9999", media: "lp", reviewState: "未レビュー", generatedAt: "2026-12-11T00:00:00.000Z",
    caseSelection: { conversionGoal: "purchase", mindStage: "productAware", priceBand: "mid", considerationWeight: "medium", evidence: "e", confidence: "high" },
    axes: [{ key: "purpose_fit", score: 4, evidence: "ev", confidence: "medium" }],
    units: [{ id: "U1", sectionRef: "上部", lpSectionType: "hero", mustReplace: ["写真"], reuseStructure: "2カラム", confidence: "medium" }],
    rights: { noReuse: ["ロゴ"] },
  };
  const sameLp = { disId: "DIS-LP-9999", relation: "same_lp", primaryId: "LP-0001" };
  const rec = toLayerRecord(analysis, sameLp);
  assert.equal(rec.primaryId, "LP-0001");
  assert.equal(rec.relation, "same_lp");
  assert.equal(rec.axes[0].label, "目的適合"); // AXES のラベルで補完される
  assert.equal(rec.sections[0].lpSectionType, "hero");
  assert.deepEqual(rec.rights, { noReuse: ["ロゴ"] });
  const reserved = { disId: "DIS-LP-9999", relation: "reserved_for_library", primaryId: "LP-0245" };
  assert.equal(toLayerRecord(analysis, reserved), null);
  assert.equal(toLayerRecord(analysis, undefined), null);
});

test("export-dis-layer: ドライランで実データを集計できる（現状、same_lp と dis-2.1 分析の重なりは無い）", async () => {
  const root = path.resolve(here, "../..");
  const { stdout, status } = spawnSync(process.execPath, [path.join(root, "scripts/dis/export-dis-layer.mjs")], { encoding: "utf8" });
  assert.equal(status, 0);
  const report = JSON.parse(stdout);
  assert.equal(report.mode, "dry-run");
  assert.equal(report.v21FilesFound, 7);
  assert.equal(report.recordCount, 0);
  assert.equal(report.skippedNotSameLp.length, 7);
});
