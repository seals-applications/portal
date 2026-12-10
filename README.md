# 社内ポータル（GitHub Pages × GAS × スプレッドシート）

スマホのホーム画面に追加して使う社内ポータル（PWA）です。
最初の機能として、**有料Zoomライセンス1枠を社員で安全に共有する「Zoom URL発行」** を実装しています。

```
[スマホ / PC]
  └─ GitHub Pages（index.html / style.css / app.js）
        │  POST  Content-Type: text/plain（JSON文字列）… プリフライト無し
        ▼
  GAS Webアプリ（Code.gs：doPost → action でルーティング）
        ├─ 社員マスタ（認証）／Zoom発行ログ … Googleスプレッドシート
        └─ Zoom API（Server-to-Server OAuth）
```

---

## 1. ディレクトリ構成

```
/（GitHub Pages で公開するリポジトリ直下）
├── index.html            画面（ログイン／ホーム／Zoom発行をSPA風に切替）
├── style.css             スマホ最適化スタイル（ダークモード対応）
├── app.js                画面制御・API通信・デモモード  ← CONFIG.API_URL を設定
├── manifest.json         PWA設定（ホーム画面に追加）
├── sw.js                 Service Worker（画面ファイルのみキャッシュ）
├── icons/
│   ├── icon.svg
│   ├── icon-192.png / icon-512.png / icon-512-maskable.png
│   └── apple-touch-icon.png   （iPhone のホーム画面用）
└── gas/                  ※ GAS に貼り付けるコード（Pages には不要だが管理用に同梱）
    ├── Code.gs
    └── appsscript.json
```

> `gas/` を公開リポジトリに置いても秘密情報は含まれません（Zoom の鍵はスクリプトプロパティに保存）。

---

## 2. スプレッドシートの構成

1つの統合スプレッドシートに、機能別のタブを持たせます。
`社員マスタ` と `Zoom発行ログ` は GAS の **`setupSheets()` を実行すると自動作成** されます（既存シートは上書きしません）。

### 社員マスタ

| 列 | 見出し | 例 | 説明 |
|---|---|---|---|
| A | 社員ID | `000001` | ログインID。**6桁の数字**（000001〜）。**書式：書式なしテキスト**（先頭の0を保持） |
| B | 氏名 | `山田 太郎` | 画面表示・発行ログの「発行者名」に使用 |
| C | PIN | `0428` | 4〜8桁推奨。**書式：書式なしテキスト** |
| D | 有効 | ☑ | チェックボックス。**チェックが外れている（FALSE）とログイン不可**（退職者等） |
| E | 権限 | `admin` | 任意。将来の管理者機能用 |
| F | 備考 | | 任意 |

- 見出し名で列を探すので、列の順番を入れ替えたり列を追加しても動きます。
- PIN を5回連続で間違えると、その社員IDは15分ロックされます。
- 社員IDはログイン画面で `2` のように短く入力しても `000002` として扱います。シート側で先頭の0が消えて数値（例：`2`）になっていても照合できます。
- 旧見出し「社員コード」のままでも動作します。

#### 社員IDの採番ルール

| 社員ID | 割り当て |
|---|---|
| `000001` | 代表取締役 |
| `000002` | （導入担当） |
| `000003`〜`000012` | 今後割り当て |

- 6桁のため 999,999 名まで採番できます。
- 退職者のIDは**再利用せず**、`有効` のチェックを外して残してください（発行ログとの対応が崩れないようにするため）。

### Zoom発行ログ

| 列 | 見出し | 内容 |
|---|---|---|
| A | 発行日時 | 発行ボタンを押した日時 |
| B | 社員ID | 認証情報から自動（6桁） |
| C | 発行者名 | 認証情報（社員マスタの氏名）から自動 |
| D | 会議名 | 未入力時は「会議（氏名）」 |
| E | 開始日時 | |
| F | 終了日時 | |
| G | 所要時間(分) | 30 / 60 / 90 / 120 |
| H | ミーティングID | 文字列で保存（指数表記防止） |
| I | 参加URL | |
| J | パスコード | |
| K | 発行種別 | 今すぐ / 日時指定 |

> このログは空き状況の「発行：〇〇」表示にも使われます。
> 将来の `出退勤`・`シフト` タブも同じスプレッドシートに追加してください。

---

## 3. Zoom App Marketplace の設定（Server-to-Server OAuth）

**有料ライセンスを持つアカウントの管理者（またはアプリ作成権限のあるロール）** で行います。

1. <https://marketplace.zoom.us/> にサインイン → 右上 **Develop → Build App**
2. **Server-to-Server OAuth App** を選択 → アプリ名（例：`社内ポータル`）を入力して作成
3. **App Credentials** に表示される3つを控える
   - `Account ID` / `Client ID` / `Client Secret`
4. **Information**：会社名・開発者の氏名とメールアドレスを入力（必須項目）
5. **Scopes → Add Scopes** で以下を追加
   | 用途 | スコープ（Granular） |
   |---|---|
   | 会議一覧の取得（重複チェック・空き状況） | `meeting:read:list_meetings:admin` |
   | 会議の作成 | `meeting:write:meeting:admin` |
   | 疎通確認（`testZoomConnection`） | `user:read:user:admin` |

   ※ 画面が旧形式（Classic scopes）の場合は `meeting:read:admin` / `meeting:write:admin` / `user:read:admin`
6. **Activation → Activate your app** で有効化（これを忘れるとトークン取得が失敗します）

### 会議を作るユーザーについて
会議は `ZOOM_USER_ID`（スクリプトプロパティ）のユーザーの会議として作成されます。
**有料ライセンスが付いたユーザーのメールアドレスを必ず設定してください**（未設定時は `me` ＝アプリ作成者扱い）。
同じユーザーで会議を作るため、12名で1枠を共有しても会議が重ならないよう GAS 側でチェックします。

---

## 4. GAS（バックエンド）のデプロイ

1. Google ドライブで新規スプレッドシートを作成（例：`社内ポータルDB`）
   - **ファイル → 設定 → タイムゾーン** を `(GMT+09:00) 東京` にする
2. **拡張機能 → Apps Script** を開く
3. `Code.gs` の中身を `gas/Code.gs` の内容で置き換えて保存
4. **プロジェクトの設定（⚙）** →「`appsscript.json` マニフェスト ファイルをエディタで表示する」にチェック → エディタに出た `appsscript.json` を `gas/appsscript.json` の内容で置き換え
5. **プロジェクトの設定 → スクリプト プロパティ** に追加
   | プロパティ | 値 |
   |---|---|
   | `ZOOM_ACCOUNT_ID` | Zoom の Account ID |
   | `ZOOM_CLIENT_ID` | Zoom の Client ID |
   | `ZOOM_CLIENT_SECRET` | Zoom の Client Secret |
   | `ZOOM_USER_ID` | 有料ライセンスユーザーのメールアドレス |
   | `SPREADSHEET_ID` | （任意）スタンドアロンのスクリプトにした場合のみ |
6. エディタ上部の関数選択で **`setupSheets`** を選び **実行** → 権限の承認（「詳細 → 安全ではないページに移動」→ 許可）
   → `社員マスタ` と `Zoom発行ログ` タブが作成されます
7. `社員マスタ` に社員ID（000001〜）・氏名・PIN を入力（**有効にチェック**を忘れずに。チェックボックスは50行目まで用意されます）
8. **`testZoomConnection`** を実行 → 実行ログに「アクセストークン取得 OK」「ライセンス種別(type): 2」と出れば Zoom 連携OK
9. **デプロイ → 新しいデプロイ** → 種類「ウェブアプリ」
   - 次のユーザーとして実行：**自分**
   - アクセスできるユーザー：**全員**
   - 「デプロイ」→ 表示された **ウェブアプリURL（…/exec）** をコピー

> **コードを修正したとき**は「デプロイ → デプロイを管理 → ✏編集 → バージョン：新しいバージョン → デプロイ」。
> こうすると URL が変わらず、フロント側の修正が不要です（「新しいデプロイ」にすると URL が変わります）。

---

## 5. フロントエンド（GitHub Pages）の公開

1. `app.js` 冒頭の `CONFIG` を編集
   ```js
   API_URL: 'https://script.google.com/macros/s/xxxxxxxx/exec', // 手順4-9のURL
   ATTENDANCE_URL: 'https://…/attendance/',                       // 既存の出退勤アプリ（空なら「準備中」）
   ```
2. GitHub にリポジトリを作成し、ファイル一式を push
3. リポジトリの **Settings → Pages** → Source: `Deploy from a branch` / Branch: `main` ・ `/(root)` → Save
4. 数分後に `https://<ユーザー名>.github.io/<リポジトリ名>/` で公開されます
5. スマホで開き、ホーム画面に追加
   - **iPhone（Safari）**：共有ボタン → 「ホーム画面に追加」
   - **Android（Chrome）**：︙メニュー → 「ホーム画面に追加」／「アプリをインストール」

> 画面ファイルを更新したら `sw.js` の `CACHE_VERSION`（例：`portal-v2`）を上げると、古いキャッシュが確実に消えます。

### デモモード
`API_URL` が空のままだと **デモモード** で起動し、通信せずに画面だけ確認できます（PIN は `1234`）。

---

## 6. 仕組みのポイント

### CORS 対策
`fetch` の `Content-Type` を `text/plain;charset=utf-8` にして JSON 文字列を送っています。
これは「単純リクエスト」になるためプリフライト（OPTIONS）が発生せず、OPTIONS に応答できない GAS でもエラーになりません。GAS 側は `e.postData.contents` を `JSON.parse` して受け取ります。

### 認証
- 全リクエストに `code`（社員ID）と `pin` を付け、GAS が毎回 `社員マスタ` と照合します。
- 成功時は `localStorage` に保存し、次回は自動ログイン（裏で再照合し、PIN 変更・無効化されていれば自動でログアウト）。
- 退職・異動時は `有効` のチェックを外すだけで即座に使えなくなります。

### 二重発行・重複防止
1. `LockService.getScriptLock()` で「重複チェック → Zoom作成 → ログ記録」を直列化（同時押し対策）
2. Zoom API の `upcoming` と `live` の会議一覧を取得
3. `希望開始 < 既存終了 + 10分` かつ `希望終了 > 既存開始` なら `CONFLICT` エラー（重なった会議を画面に表示）
   - 開催中（live）の会議が予定時刻を過ぎて延長している場合は「現在時刻まで使用中」として扱います
   - Zoom 側の一覧反映遅れに備え、直近5分以内に発行したログも判定に含めます

### ホスト不在対策（会議作成時の固定設定）
`join_before_host: true` / `jbh_time: 0` / `waiting_room: false` / `mute_upon_entry: true`
（ほかに `approval_type: 2`、`auto_recording: none`、6桁のパスコードを自動生成）

> Zoom の**アカウント設定でこれらがロックされている**と会議単位の設定が効きません。
> Zoom 管理画面 → 設定 →「ホストより前の参加」「待機室」がロック（鍵マーク）されていないか確認してください。

---

## 7. 機能の追加方法（出退勤・シフト）

`Code.gs` の `doPost` の `switch` に `case` を足し、関数を追加するだけです。

```js
case 'clockIn':  data = clockIn_(user, req);  break;
case 'getShift': data = getShift_(user, req); break;
```

```js
function clockIn_(user, req) {
  getSheet_('出退勤').appendRow([new Date(), user.code, user.name, '出勤']);
  return { at: Date.now() };
}
```

フロント側は `index.html` に `<section class="view" id="view-xxx">` を追加し、`app.js` の `ROUTES` と `el.views` に登録、ホームのメニューにリンク（`href="#xxx"`）を足します。
既存の出退勤アプリを統合する場合は、そのGASの処理をこのルーターの `case` に移植すると、URL・認証を1本化できます。

---

## 8. 運用メモ

- **セキュリティ**：GAS の URL は「全員」アクセス可能ですが、社員ID＋PIN が一致しないと何もできません。PIN は推測されにくい値にし、リポジトリにPINや鍵を書かないでください。
- **ログ**：GAS エディタ → 実行数 で `console.error` を確認できます（Zoom API のエラー詳細もここに出ます）。
- **Zoom の上限**：1ユーザーあたり会議作成は1日100件まで。通常の社内利用では問題ありません。
