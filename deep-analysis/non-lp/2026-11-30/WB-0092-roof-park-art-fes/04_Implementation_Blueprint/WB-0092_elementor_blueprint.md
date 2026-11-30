# WB-0092｜Elementor脳内実装設計

## 位置づけ

- 29章のデザイン分析（`03_Analysis/WB-0092_full_analysis_drs-deep-1.0_20261130.md`）とは分離した、WordPress／Elementor制作向けの実装設計である。
- 原サイトの固有イベント名、アーティスト名、作品写真、人物写真は再利用せず、コンテナ構造と情報設計だけを参照する。
- 正本画像は`WB-0092_SITE_PC_full.png`（1200×19068px）・`WB-0092_SITE_SP_full.png`（375×22764px）を使用。
- セクションのy/height値は画像の目視区切りに基づく推定であり、実DOMのコンテナ境界・正確なpx値は未確認（章17「未確認・failure_reason」参照）。「Roof Park Project」セクションは取得画像内で低コントラスト表示だったため、本設計書でもその旨を明示している。

## サイト共通設定

| 項目 | Elementor設定案 |
|---|---|
| Page Layout | Elementor Full Width |
| Outer Container | Full Width、Direction: Column |
| Content Width | 1200px前後。Information/Ticketsの定義リストは960px程度へ絞る |
| Gap | Section間96〜140px、内部24〜48px（推奨値、実測未確認） |
| Breakpoints | Desktop 1200、Mobile 375〜480（取得画像の実寸に基づく推奨値） |
| Typography | 見出しはコンデンス気味の太いセリフ／スラブセリフ系、本文は細めのサンセリフ |
| CTA | 黄色塗り＋黒文字で統一（複数箇所に同一スタイルで配置） |
| アクセントカラー | 黒背景＋オレンジ〜赤の発光グラデーション（FVおよびフッターのみ使用） |

## Elementor Navigator想定

```text
Page Root
├── Global Header [Sticky]
│   └── Header Inner: Logo / News Ticker(Marquee) / Instagram Icon / Tickets Button
├── FV（Hero）
│   └── Hero Inner: Glow Gradient Background(複数円) / Heading / Lead Text(EN) / Date Pill / Venue Pill
├── Sub Nav（Tab Anchor）
│   └── Tab Items: Information / Program / Map / News
├── コンセプト導入
│   └── Two Columns: Body Text(JP) / Body Text(EN) + Inline Images ×2
├── Information
│   └── Definition List Loop: Label(JP/EN) / Value(JP/EN) ×5（会期/時間/会場/チケット/主催）
├── Program（Main Installation）
│   └── Carousel/Loop Slider: Photo / Pagination(01/03) / Work Title / Body Text(JP/EN)
├── Special Performance
│   └── Card Container(White): Photo / Title / Bullet List(日程等) / Body Text(JP/EN)
├── Creative Team
│   └── Role Group Loop ×5: Role Label / Photo / Name(JP) / Name(EN)
├── Tickets
│   ├── Ticket Type Loop ×2: Pictogram Group(×3) / Weekday Price / Weekend Price / Notice
│   └── CTA Banner(Yellow): Heading / Arrow Icon
├── Map
│   ├── Overview Map Image(イラスト＋凡例オーバーレイ)
│   └── Entrance Access Loop ×4: Line Illustration / Address / Access / Google Map Link
├── 来場時の注意事項
│   └── Icon + Notice Text + CTA Banner(Yellow)
├── Roof Park Project（広域構想）※低コントラスト区間
│   └── Watermark Heading / Body Text(JP/EN) / Photo / ARTE TOKYO Logo + Statement
├── News
│   └── Loop List: Date / Title(Link) / Subtitle(EN)
├── Credits
│   └── Organizer Logos ×2 / Equipment Support Text
└── Footer
    ├── Quick Link List
    ├── Contact Block: Hours / Email / Tel / Form Link / Instagram
    └── Brand Lockup再掲（発光モチーフ再現）
```

## セクション別実装判断

| Section | 親Container | 主なWidget | 動的処理・Plugin候補 | SP変換 |
|---|---|---|---|---|
| Header | Row、Space Between | Logo、Marquee Text、Icon、Button | ニュースティッカーはJSライブラリ（Marquee系）連携 | そのまま横並び維持（本サイトはSPでも非ハンバーガー） |
| FV | Column、中央揃え | Background(SVG/画像)、Heading、Text、Badge | 発光グラデーションはCSS Blur＋Gradientまたは画像化 | 縦積みに変更 |
| Sub Nav | Row、均等幅 | Anchor Tab | スムーススクロールJS | PCと同一表示を維持（アコーディオン化しない） |
| コンセプト導入 | Row 2列（本文/画像） | Heading、テキストエディター、Image | 標準Widgetで実装可 | 1列縦積み |
| Information | Column | Icon List／テーブル（Label+Value） | ACF等でイベント基本情報を管理すると更新が容易 | 1列縦積み |
| Program | Column＋Loop | Loop Carousel（Image+Pagination+Text） | Swiper／Elementor Loop Carousel | ページネーション形式を維持 |
| Special Performance | Column、白背景カード | Image、Heading、Icon List、Text | 標準Widgetで実装可 | 1列縦積み |
| Creative Team | Grid | Loop Grid（Image+Role+Name） | Team Member CPTで管理すると人数変動に対応しやすい | 2列または1列に変更 |
| Tickets | Grid（PC）/縦積み（SP） | Icon List（ピクトグラム＋価格）、Button | 料金テーブルはACFリピーター推奨 | 縦積み、ピクトグラム幅を調整 |
| Map | Column | Image（俯瞰図）、Loop List（入場口） | 地図はSVGまたは画像、インタラクティブ地図は別途検討 | 1列縦積み |
| 来場時の注意事項 | Row | Icon、Text、Button | 標準Widgetで実装可 | 縦積み |
| Roof Park Project | Column、中央揃え | Watermark Text（大型背景文字）、Heading、Text、Image | スクロール連動フェードインはElementor Motion Effects | 1列縦積み |
| News | Column | Loop List（Posts） | WordPress投稿タイプ（news）で管理 | そのまま縦積み |
| Credits | Row | Image（ロゴ）、Text | 標準Widgetで実装可 | 縦積み |
| Footer | Column＋Grid | Nav Menu、Text、Icon | Theme Builder | 縦積み |

## 実装上の注意

1. 見た目を一枚の背景画像として再現せず、Sectionごとに独立した親Containerを作る。
2. FV・フッターの発光グラデーションは、同一のグラデーション素材（画像またはCSS）を再利用して世界観の一貫性を保つ。
3. Program（Main Installation）のカルーセルは、PC/SPで同一の表示ロジック（初期表示画像の一致）を徹底する。本分析ではPC/SPで1枚目の画像が一致しない事象が確認されたため、実装時は初期表示のキャッシュ・遅延読み込み設定に注意する。
4. Ticketsのピクトグラム＋料金表は、対象者区分（単独／ペア／車椅子）を混同しないよう、アイコンと価格の対応関係を明確にコーディングする。
5. 「Roof Park Project」セクションのスクロール連動フェードインは、無効化した状態（最終表示状態）でのデザインカンプを別途取得し、実装時の見た目を確定させることを推奨する。
6. タブ型サブナビはSPでも折りたたまずPCと同一表示を維持する（本サイトの特徴的な設計判断であり、安易にアコーディオン化・ハンバーガー化しない）。

## 未確認

- 実サイトのCMS、使用ライブラリ（ニュースティッカー、カルーセル、スクロール連動演出）、正確なブレークポイント値は未確認。
- セクションのy/height値は29章分析での目視区切りに基づく推定であり、実DOMのコンテナ境界・正確なpx値は未確認。
- Main Installationカルーセルの3作品目の内容、PC/SPでの初期表示画像不一致の原因は未確認。
- 「Roof Park Project」セクションの最終的な表示状態（完全な不透明度）は未確認。
- Elementorへ置き換える際の実装案であり、原サイトの内部実装を断定するものではない。
