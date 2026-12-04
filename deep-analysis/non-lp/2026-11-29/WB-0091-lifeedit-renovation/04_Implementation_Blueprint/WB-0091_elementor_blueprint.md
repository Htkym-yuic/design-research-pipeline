# WB-0091｜Elementor脳内実装設計

## 位置づけ

- 29章のデザイン分析（`03_Analysis/WB-0091_full_analysis_drs-deep-1.0_20261129.md`）とは分離した、WordPress／Elementor制作向けの実装設計である。
- 原サイトの固有コピー、ロゴ、物件写真、ブランド名は再利用せず、コンテナ構造と情報設計だけを参照する。
- 正本画像は`WB-0091_SITE_PC_full.png`（1200×16425px）・`WB-0091_SITE_SP_full.png`（375×11986px）を使用。Feature写真領域はフルページ画像内で空白として記録されており、本設計書内でもその旨を明示している（29章分析チャプター17参照）。
- セクションのy/height値は画像の目視区切りに基づく推定であり、実DOMのコンテナ境界・正確なpx値は未確認（章17「未確認・failure_reason」参照）。

## サイト共通設定

| 項目 | Elementor設定案 |
|---|---|
| Page Layout | Elementor Full Width（ナビゲーションメニューを持たない単一スクロールページのため） |
| Outer Container | Full Width、Direction: Column |
| Content Width | 1200px前後。アーチパネル・物件情報テーブルは960px程度へ絞る |
| Gap | Section間96〜160px、内部24〜48px（推奨値、実測未確認） |
| Breakpoints | Desktop 1200、Mobile 375〜480（取得画像の実寸に基づく推奨値） |
| Typography | 見出しはセリフ体（大型タイトル）、本文は細めのゴシック体 |
| CTA | 明確なボタン要素が画像内で確認できないため、標準のElementorボタン（Primary: 茶系塗り）での新規設計を推奨 |
| Border Radius | アーチパネルは上部半円＋矩形下部（カスタムCSS Clip-pathまたは画像化が必要、標準Elementorでは再現困難なため注意） |

## Elementor Navigator想定

```text
Page Root
├── FV（Hero）
│   └── Hero Inner: Logo / Brand Lockup(MAJOR SCALE × PICNIC MOTEL) / Hero Image / Title(H1)
│       └── [SPのみ] Tab Anchor Nav: Renovated House / Custom Renovation
├── コンセプト説明
│   └── Arch Panel Container: Concept Text(JP) / Concept Text(EN) / Brand Lockup再掲
├── 物件紹介導入
│   └── Inner Container: Section Heading / Lead Text(EN併記)
├── 物件事例（vol.1）
│   ├── Property Summary: Label(vol.1) / Property Name / Catch Copy / Body Text
│   └── Property Spec Row: 住所 / アクセス / 間取り / 広さ
├── Feature Loop（01-05）
│   └── Feature Item ×5: Photo / Feature Number / Heading / Body Text
│       └── [SP] Swiper Carousel化（Pagination: 01｜05、矢印ナビ）
├── 物件詳細情報
│   ├── Property Info Table: 項目名+値 ×15
│   ├── Renovation Content List [SP: Accordion]
│   └── Furniture List [SP: Accordion]
├── News/Events
│   └── Loop Grid(PC 3列) / [SP] Swiper Carousel化
├── CTA_01（完成済み物件向け）
│   └── Heading / Body Text / CTA Button（未確認・新規設計要）
├── サービス紹介（フルリノベーション）
│   └── Inner Container: Section Heading(EN併記) / Lead Text
├── CTA_02（フルリノベーション向け）
│   └── Heading / Body Text / CTA Button（未確認・新規設計要）
└── Footer
    ├── Brand Lockup再掲 / Title(H1相当)再掲
    ├── Text Link Row: MAJOR SCALE / PICNIC MOTEL / PRIVACY POLICY
    └── Copyright Text
```

## セクション別実装判断

| Section | 親Container | 主なWidget | 動的処理・Plugin候補 | SP変換 |
|---|---|---|---|---|
| FV | Column、中央揃え | Image（背景）、Text、Heading(H1) | 背景画像はElementor Background、タブナビはAnchor Link | タブ型アンカーナビを追加表示 |
| コンセプト説明 | Column、中央揃え | テキストエディター×2（JP/EN） | アーチ形状はSVGマスクまたは画像をカスタムCSS clip-pathで実装（標準機能のみでは困難なため補助案としてAtomic Elements検討） | 幅100%でパネルを縮小表示 |
| 物件紹介導入＋物件事例 | Column | Heading、テキストエディター、アイコンリスト（スペック） | 物件データをCustom Fields/ACFで管理するとvol.2以降の追加が容易 | 1カラム縦積み |
| Feature Loop | Column＋Loop | Loop Grid（Image+Heading+Text） | PCは静的ループ、SPはSwiper／Elementor Loop Carouselで横スワイプ化 | カルーセル化、ページネーション「01｜05」表示 |
| 物件詳細情報 | Column | テーブルまたはIcon List（項目名+値）、Toggle（Accordion） | 物件情報テーブルはACFリピーターフィールド推奨 | リノベーション内容・家具一覧をAccordionウィジェットへ変換 |
| News/Events | Grid（PC） | Loop Grid、Posts Widget | WordPress投稿タイプ（news）で管理 | Swiper Carousel化 |
| CTA（×2） | Column、中央揃え | Heading、テキストエディター、Button | フォームはPopup Builder連携を推奨（未確認のため新規設計） | Button幅100%で縦積み |
| サービス紹介 | Column、中央揃え | Heading(EN併記)、テキストエディター | 標準Widgetで実装可 | 1カラム縦積み |
| Footer | Column | Heading再掲、Text Link、Text | Theme Builder | リンクを縦積み |

## 実装上の注意

1. 見た目を一枚の背景画像として再現せず、Sectionごとに独立した親Containerを作る。
2. アーチ型コンセプトパネルの上部半円形状は、標準Elementorのborder-radius設定のみでは再現が難しいため、画像化またはカスタムCSS（本サイトの原則不使用方針の例外として最小限の使用を検討）が必要。
3. Feature Loopは、PC/SPでDOM順を大きく変えず、PCは縦積みループ、SPはカルーセルという表示方法の違いとして実装する（Direction、Widget種別の切り替え）。
4. 物件詳細情報のAccordion化（SP）は、Elementor標準のToggleウィジェットで対応可能。
5. 本サイトはグローバルナビゲーションを持たないため、Headerの実装は最小限（ロゴのみ）とし、SPのタブ型アンカーナビのみページ内遷移として実装する。
6. CTAボタンの具体的なデザイン・遷移先が原画像内で確認できないため、実装時は新規にボタンスタイル・フォーム連携先を設計する必要がある。

## 未確認

- 実サイトのCMS、使用ライブラリ、アニメーション時間、正確なブレークポイント値は未確認。
- セクションのy/height値は29章分析での目視区切りに基づく推定であり、実DOMのコンテナ境界・正確なpx値は未確認。
- Feature 01〜05の写真内容は、取得画像内で空白領域として記録されており未確認（遅延読み込み疑い）。
- CTAボタンのデザイン・遷移先・問い合わせフォームの仕様は未確認。
- Elementorへ置き換える際の実装案であり、原サイトの内部実装（React/Vue等のフレームワーク使用有無を含む）を断定するものではない。
