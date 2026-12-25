# DIS 層の書き出し（dis-layer export）: スキーマ設計案

状態: **設計提案（未実装）。** `docs/CBS_DIS_INTEGRATION_REQUIREMENTS.md` §8 の③「DIS 層の書き出し（dis-layer）と、書き出し先・状態の方針の確定」に対応する。
Dropbox への実際の書き込み・CBS 側の読み込みコードは、本ドキュメントの2つの決定事項（§3・§4）をユーザーが確定したあとに着手する。

## 1. 位置づけ

`docs/CBS_DIS_INTEGRATION_REQUIREMENTS.md` の実装順序は次の通りで、①②はすでに完了している。

1. ✅ 型の一覧づくり（19種、確定済み）
2. ✅ 分析スキーマの拡張（dis-2.1: `lpSectionType` + `caseSelection`、7件に後付け済み）
3. 🔲 **DIS 層の書き出し（本ドキュメント）**
4. 🔲 CBS 側: 読み込み・事例選び・3案の補強・実装の生成・根拠の表示
5. 🔲 媒体の拡張
6. 🔲 添削

## 2. 書き出す中身（1 `primaryId` あたり1レコード）

既存の dis-2.1 分析ファイル（`candidates/dis/**/*.analysis.json` または `*.v2_1.analysis.json`）から、CBS が使う項目だけを抜き出す。**元の分析ファイルは一切変更しない**（読み取り専用の派生データ）。

```jsonc
{
  "disId": "DIS-LP-0004",
  "primaryId": "LP-0001",          // CBSの creative-knowledge.json の referenceId と同じ。dis-relations.json の primaryId をそのまま使う
  "relation": "same_lp",            // dis-relations.json 由来。reserved_for_library は書き出し対象外（§3参照）
  "media": "lp",
  "reviewState": "未レビュー",       // dis-2.1 の既存フィールドをそのまま転記（新規フィールドなし、§4参照）
  "generatedAt": "2026-11-10T00:00:00.000Z",
  "caseSelection": { /* dis-2.1 の caseSelection をそのまま */ },
  "axes": [
    { "key": "purpose_fit", "label": "目的適合", "score": 4, "evidence": "...", "confidence": "medium" }
    // 9軸ぶん。scope/unverified は書き出さない（CBS側では不要なため）
  ],
  "sections": [
    {
      "id": "U1",
      "lpSectionType": "hero",         // 種類・型
      "lpSectionTypeNote": "...",      // 任意
      "range": "PC全体画像 最上部〜約20%", // 範囲（元の sectionRef）
      "mustReplace": ["商品写真", "..."], // 差し替え必須の要素
      "reuseStructure": "...",
      "confidence": "medium"
    }
    // units[] ぶん
  ],
  "rights": { "noReuse": ["ロゴ", "..."], "unverified": ["..."] } // ページ全体の権利（元の rights をそのまま）
}
```

書き出しファイル全体は、この配列をまとめた1つの集約ファイルとする（§3）。

## 3. 書き出し先（決定事項①）

**提案: Dropbox 共有フォルダに、集約ファイル1本を丸ごと上書きする方式。**

- パス: `Research_Library/Design/DIS_Layer_Export/dis-layer-export.json`（既存の `Research_Library/Design/...` 配下、新規フォルダ）
- 中身: `{ "schemaVersion": "dis-layer-1.0", "generatedAt": "...", "records": [ /* §2のレコード配列、relation=same_lp のみ */ ] }`
- 生成タイミング: DIS の分析実行後、手動または次回のスクリプトで再生成。**毎回まるごと上書き**（差分管理はしない）。理由: このファイルは完全に派生データで、元の分析ファイル・Notion・CBSの既存データは一切変更しないため、上書きしても失うものがない。CBS側は「読んだ時点の最新スナップショット」として扱えばよく、実装が一番簡単。
- 代替案（不採用の理由）: `primaryId` ごとに個別ファイルを置く方式も検討したが、CBS側が毎回フォルダ一覧を取得する必要があり、ローカル（Mac同期フォルダ）前提のQ13「CBSが直接読む」には集約ファイル1本の方が単純で事故が少ない。

## 4. 下書き／採用済みの状態（決定事項②）

**提案: 新規フィールドを増やさず、既存の `reviewState` をそのまま使う。**

- `reviewState: "未レビュー"` → CBS側では「下書き」扱い（§7リスク2の「下書きは優先度を下げる」に対応。3案生成時の重みを下げる、またはUIで「未レビュー」と明示する）
- `reviewState: "レビュー済み"` → 「採用済み」扱い（通常の重みで使う）
- 現状、全 dis-2.1 分析ファイルは `reviewState: "未レビュー"` のまま（レビュー済みへ上げる運用がまだ無い）。このため、今この書き出しを実行しても、CBS側は当面すべて「下書き」として受け取ることになる。レビュー運用（誰が・どう「レビュー済み」に上げるか）は、この設計の対象外とし、別途確認が必要なら後続課題とする。

## 5. Q8/Q9（28章分析との自動選択）への利用

CBS が同じ `primaryId` について28章分析とDIS層の両方を持つ場合、次を比較して高い方を採用する（上書きはしない、読み込み時の選択のみ）:

- DIS層の `confidence`（axesの最低値、または全体の確信度）と、`evidence` の有無
- `sections[]` の `confidence` 分布（Section分解の精度の代理指標）

この比較ロジック自体はCBS側（ステップ④）の実装範囲であり、本ドキュメントでは「DIS層側がこの2項目を持つ」ことだけを保証する。

## 6. 本ドキュメントで決めていないこと

- CBS側の読み込みコード（Dropboxパスの設定、パース、キャッシュ）
- 3案生成ロジックへの具体的な組み込み方
- レビュー運用（誰が・いつ `reviewState` を上げるか）
- 媒体拡張（バナー等、要素単位モデル）時のレコード形状

これらは §3・§4 の決定事項をユーザーが確認したあと、CBS側ブランチ（`feature/dis-integration`）で着手する。
