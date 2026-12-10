# DIS 分析スキーマ dis-2.1（dis-2.0 からの追加）

状態: 実装済み（2026-12-10）。`docs/CBS_DIS_INTEGRATION_REQUIREMENTS.md` §4・§8 の②。CBS・Notion・Dropbox への書き込みはない（このリポジトリ内で完結）。

## 1. バージョン
- `schemaVersion`: `dis-2.0` → `dis-2.1`、`analysisVersion`: `2.0` → `2.1`。
- 検証（`validateAnalysis`）は `dis-2.0` / `dis-2.1` の両方を受け付ける。`dis-2.1` は下の2項目が必須。`dis-2.0` は無くてもよい（書いてあれば検証する）。`dis-1.0` は従来どおり公開不可。
- `emptyAnalysis` は `dis-2.1` のテンプレートを返す。

## 2. 追加項目

### 2.1 `units[].lpSectionType`（LP・Webのみ）
Section の型。次の19種、または `未分類`。バナー等（要素単位）には付けない（付けると検証エラー）。

| 区分 | 型 |
|---|---|
| CBS既存13種（`src/types/lp.ts` の `LpSectionType`） | `hero` `problem` `empathy` `solution` `features` `howItWorks` `proof` `testimonials` `offer` `faq` `guarantee` `finalCta` `footer` |
| DIS実分析で既存13種に収まらなかった6種 | `notice`（注意喚起ヘッダー）`newsBand`（お知らせ帯）`socialBand`（SNS誘導帯）`terms`（応募条件・規約）`mediaEmbed`（動画等の埋め込み）`navigation`（Web限定ナビ） |

- どれにも当てはまらないUnitは、無理に当てはめず `未分類` にして、理由を `lpSectionTypeNote` に書く（型一覧の見直し材料）。
- 判断が分かれたUnitは、任意の `lpSectionTypeNote`（文字列）に理由を残す。
- **名称について**: このフィールドは、CBS の `LpSectionType`（`src/types/lp.ts`）と揃えて `lpSectionType` と呼ぶ。`roleType`（既存。FV・悩み提起などの日本語17種。切り出し・検証・CBS下書きで使用中）とは別のフィールド。`docs/SECTION_LAYOUT_ARCHETYPES_DRAFT.md`（2026-11-12の案）の `layoutArchetype`（cards／split-alternate など「形」による型）とも別で、`layoutArchetype` は、将来その形の型のために空けてある（dis-2.1 では使わない）。

### 2.2 `caseSelection`（全媒体・分析全体に1つ）
事例選びのための構造化項目。タグや文章ではなく、列挙値で持つ。

| 項目 | 値 | 備考 |
|---|---|---|
| `conversionGoal`（最終目的CV） | `awareness` `lpTraffic` `purchase` `inquiry` `documentRequest` `reservation` `event` `retargeting` `other` `unknown` | CBS の `BannerPurposeId` と同じ id。`other` は `goalNote`（内容）が必須 |
| `mindStage`（心理段階） | `unaware` `problemAware` `solutionAware` `productAware` `mostAware` `unknown` | CBS の `AwarenessStageId` と同じ id |
| `priceBand`（価格帯） | `free` `low`（〜3,000円）`mid`（〜3万円）`high`（〜30万円）`premium`（30万円超）`notApplicable` `unknown` | 画像から読み取れなければ `unknown`（推測しない） |
| `considerationWeight`（検討の重さ） | `light` `medium` `heavy` `notApplicable` `unknown` | |
| `goalNote` / `priceNote` | 文字列（なければ空） | |
| `evidence` | 文字列（必須） | 何を見てそう判断したか。推定なら、推定と書く |
| `confidence` | `high` / `medium` / `low`（必須） | |

## 3. 既存分析への後付け
- `npm run dis:add-schema-21`（既定はドライラン。`-- --write` で新規ファイルを作る）。
- 入力: `scripts/dis/migration/schema-2-1-overlay.json`（Unitごとの型と、案件ごとの `caseSelection`。既存分析の本文から付けた。画像は再確認していない）。
- 出力: 元ファイルと同じフォルダの `<ID>.v2_1.analysis.json`（新規のみ。既存は上書きしない）。**元ファイルは変更しない。**
- 元と出力の差分は、追加項目・`schemaVersion`・`analysisVersion`・`schemaMigration`（移行の記録）だけ。それ以外が変わると、スクリプトは書き込まずにエラーにする。
