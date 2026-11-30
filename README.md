# DontLift Premium API

Express backend cho mua Premium bằng payOS, dùng Firestore hiện tại trên Spark. Node 24; không Firebase Functions hoặc database thứ hai.

## Chạy

Tại thư mục `premium-api`, chạy `pnpm install`, bảo đảm `.env` có các biến cấu hình backend bên dưới, rồi chạy `pnpm dev` để mở API local tại `http://localhost:3000` (hoặc cổng trong `PORT`). `pnpm start` chạy tương tự nhưng không tự reload khi sửa code. `npm ci` / `npm start` cũng được hỗ trợ. `pnpm test` chạy tests; Firestore integration được skip khi chưa có emulator.

API local vẫn cần Firebase service account và credentials payOS hợp lệ để khởi động. `PUBLIC_BASE_URL` hiện phải là HTTPS origin vì URL này được gửi cho payOS làm return/cancel URL; khi chỉ thử endpoint local, dùng HTTPS origin của môi trường backend đã deploy. Webhook payOS không thể gọi trực tiếp `localhost`; để kiểm thử webhook local cần một URL HTTPS có thể truy cập từ Internet.

Các biến backend:

| Biến | Giá trị |
|---|---|
| PUBLIC_BASE_URL | HTTPS origin của host Express, không có path/query |
| FIREBASE_PROJECT_ID | Project Firebase của app |
| FIREBASE_SERVICE_ACCOUNT_PATH | Đường dẫn file JSON service account local; không Git/app |
| FIREBASE_SERVICE_ACCOUNT_JSON | JSON service account cho secret store trên host; không Git/app |
| PAYOS_CLIENT_ID / PAYOS_API_KEY / PAYOS_CHECKSUM_KEY | Ba credentials của một payOS payment channel |
| PORT | Host cấp hoặc mặc định 3000 |
| WEB_ORIGIN | Optional allowlisted web origin; native app không cần |
| CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET | Bộ credentials Cloudinary backend; cần đặt đủ cả ba để bật upload avatar và receipt evidence |

Có thể dùng Application Default Credentials thay JSON khi host hỗ trợ. Local nên đặt `FIREBASE_SERVICE_ACCOUNT_PATH` trỏ tới file JSON tải từ Firebase để tránh lỗi escape trong `.env`. Service account cần quyền Firestore read/write và quyền xác minh user/token revocation Firebase Auth; cấp quyền tối thiểu theo IAM của project. Không dùng Owner key và không đưa credential vào `EXPO_PUBLIC_*`.

Trong `dontlift-mobile/.env.local`, đặt `EXPO_PUBLIC_PREMIUM_API_URL` bằng origin Express rồi restart Expo. Expo Go cần URL điện thoại truy cập được. Expo `--tunnel` chỉ expose Metro, không expose Express.

## Upload ảnh đại diện

`POST /v1/profile/avatar` yêu cầu `Authorization: Bearer <Firebase ID token>` và body là byte ảnh thô (không phải JSON hoặc multipart). Hỗ trợ `image/jpeg`, `image/png`, `image/webp`, tối đa 5 MB. API kiểm tra chữ ký file ảnh, upload vào ID duy nhất theo UID, rồi lưu `avatarUri` và `avatarPublicId` vào `users/{uid}` bằng Firebase Admin. Response có dạng `{ "version": 1, "url": "...", "publicId": "...", "cleanupPending": false }`.

```sh
curl -X POST "$PREMIUM_API_URL/v1/profile/avatar" \
  -H "Authorization: Bearer $FIREBASE_ID_TOKEN" \
  -H "Content-Type: image/jpeg" \
  --data-binary @avatar.jpg
```

Khi thay ảnh, API tạo public ID mới (`avatars/{uid}/{assetId}`), cập nhật hồ sơ, rồi đưa public ID cũ vào hàng đợi dọn dẹp server-only. Nếu cập nhật hồ sơ lỗi, ảnh đang dùng vẫn giữ nguyên và ảnh mới được đưa vào hàng đợi dọn dẹp. API thử dọn các asset đang chờ ở mỗi thao tác avatar sau đó.

`DELETE /v1/profile/avatar` chỉ cần Firebase Bearer token; API lấy asset hiện tại từ hồ sơ, xóa tham chiếu avatar khỏi hồ sơ và đưa public ID vào hàng đợi dọn dẹp. Cả POST và DELETE trả `cleanupPending: true` nếu hồ sơ đã cập nhật nhưng Cloudinary chưa xác nhận xóa toàn bộ asset cũ. Response DELETE: `{ "version": 1, "removed": true, "cleanupPending": false }`. URL Cloudinary là public; người có URL có thể xem ảnh. Nếu thiếu cấu hình Cloudinary, upload trả `avatar-upload-unavailable`; yêu cầu gỡ vẫn ẩn ảnh khỏi hồ sơ và trả trạng thái dọn dẹp đang chờ.

## Quét hóa đơn qua PaddleOCR

`POST /v1/bills/scan?roomId=<roomId>` nhận byte ảnh thô với `Authorization: Bearer <Firebase ID token>` và `Content-Type: image/jpeg`, `image/png`, hoặc `image/webp`. Giới hạn request là 10 MiB. Trước khi gọi OCR, Express xác minh Firebase token, `users/{uid}.premiumExpiresAt` còn hiệu lực theo giờ máy chủ, caller là Host hiện tại với membership `HOST`/`ACTIVE`, và room ở trạng thái `COMPLETED`/`FINALIZED`.

Khi được phép, backend gửi ảnh dưới dạng multipart field `image` đến PaddleOCR HTTPS endpoint kết thúc bằng `/scan`, kèm header `X-API-Key`. Cấu hình tùy chọn để bật tính năng:

| Biến | Giá trị |
|---|---|
| `PADDLEOCR_SCAN_URL` | HTTPS URL của endpoint PaddleOCR `/scan` |
| `PADDLEOCR_API_KEY` | Khóa xác thực PaddleOCR, chỉ lưu trong secret store của Express host |

Phải cấu hình cả hai biến. Nếu thiếu cả hai, API Premium tiếp tục hoạt động và scan trả lỗi `ocr-unavailable`; cấu hình một phần hoặc URL không phải HTTPS `/scan` khiến backend từ chối khởi động. Timeout provider là 60 giây; backend không tự retry. Không ghi log hoặc lưu ảnh/JSON OCR vào Firestore, SQLite hay response lỗi.

Response version 1 chuyển tiếp `status`, nullable `amount`/`suggested_amount`, `currency: "VND"`, `needs_confirmation: true`, `evidence`, `warnings`, và `timings_ms`. Các số tiền chỉ là gợi ý; app yêu cầu Host xác nhận trước khi điền bill total, sau đó vẫn dùng preview và Publish flow hiện có. Errors được chuẩn hóa thành `unauthenticated` (401), `premium-required`/`host-required` (403), `invalid-image` (415), `image-too-large` (413), `invalid-argument` (400), `failed-precondition` (409), `ocr-unavailable` (503), `ocr-timeout` (504), hoặc `ocr-invalid-response` (502). Không để lộ API key hoặc nội dung provider.

## Ảnh hóa đơn làm evidence

Sau khi Host chấp nhận số tiền OCR, app gửi ảnh gốc tới `POST /v1/bills/evidence?roomId=<roomId>` với Firebase Bearer token và `Content-Type` ảnh. Express xác minh Premium còn hạn, Host hiện tại, membership ACTIVE, và room COMPLETED/FINALIZED; sau đó upload bytes sang Cloudinary với `type=private`. Ảnh giới hạn 10 MiB và JPEG/PNG/WEBP. Response `{ "version": 1, "path": "rooms/<roomId>/billEvidence/<uuid>.<ext>" }` chỉ chứa media path; app lưu path này cùng bill publication trong Firestore.

Room members gọi `GET /v1/bills/evidence?roomId=<roomId>&path=<path>` bằng Bearer token. Express chỉ cấp URL Cloudinary private-download còn hạn 5 phút nếu caller đang là ACTIVE hoặc EARLY_EXIT member và room đang có bill published với đúng path. `DELETE /v1/bills/evidence?roomId=<roomId>&path=<path>` cho phép Host xóa ảnh chưa liên kết với bill. Không lưu hoặc log URL ký tạm thời; ảnh hóa đơn không dùng chung public URL của avatar.

### Thử local cùng PaddleOCR

Khi Premium API và PaddleOCR chạy trên cùng máy, đặt `NODE_ENV=development` và `PADDLEOCR_SCAN_URL=http://127.0.0.1:8000/scan`. `PADDLEOCR_API_KEY` phải trùng với `SCAN_API_KEY` của PaddleOCR. Chạy PaddleOCR trên loopback (`127.0.0.1`) và chạy Express bằng `pnpm dev`. Cấu hình chỉ cho phép HTTP tới `localhost` hoặc `127.0.0.1` trong development; HTTP tới LAN/host khác và mọi HTTP khi `NODE_ENV=production` đều bị từ chối. Khi deploy, dùng HTTPS URL thật kết thúc bằng `/scan`.

Ví dụ PowerShell (dùng cùng một khóa thử local trong hai terminal):

```powershell
# Terminal PaddleOCR
$env:SCAN_API_KEY = "local-only-change-this-key"
cd D:\PaddleOCR
.\.venv\Scripts\python.exe -m uvicorn scan_service.main:app --host 127.0.0.1 --port 8000 --workers 1

# Terminal Premium API
$env:NODE_ENV = "development"
$env:PADDLEOCR_SCAN_URL = "http://127.0.0.1:8000/scan"
$env:PADDLEOCR_API_KEY = "local-only-change-this-key"
cd D:\premium-api
pnpm dev
```

`NODE_ENV` và các biến PaddleOCR chỉ tồn tại trong terminal Express hiện tại; dùng lại chúng sau khi mở terminal mới. Không dùng khóa thử hoặc HTTP loopback khi deploy.

## Nối payOS

1. Tạo/xác minh tài khoản cá nhân hoặc doanh nghiệp và payment channel trên my.payos.vn.
2. Điền ba credentials vào backend secret store. Host phải truy cập được Firestore; project không cần đổi Spark sang Blaze.
3. Deploy Express với health check `/health` và HTTPS. Dockerfile có sẵn; gói free/sleep/quotas của host cần kiểm tra tại thời điểm chọn. Source không tự đăng ký tài khoản hoặc bật billing host.
4. Đăng ký webhook `${PUBLIC_BASE_URL}/webhooks/payos` trong payOS. Probe đã ký được nhận mà không tạo Premium.
5. Return/cancel pages được backend phục vụ tại `/checkout/return` và `/checkout/cancel`. Quay về browser không tự cấp Premium; mở app để kiểm tra.
6. Sau khi review/test Rules, deploy từ `dontlift-mobile/functions`: `pnpm exec firebase deploy --config ../firebase.json --only firestore:rules --project august-monument-508716-u0`. Đây chỉ deploy Rules, không deploy Functions.

App sử dụng Bearer Firebase token cho `/v1/premium/orders`; amount/package ownership được backend kiểm tra. Tạo đơn dùng UUID requestId để retry không tạo payment thứ hai. Admin SDK bỏ qua Rules; credentials và endpoint auth phải được bảo vệ. Webhook xác minh chữ ký và đọc lại payment PAID bên payOS trước khi cấp entitlement trong transaction.

## Kiểm tra cục bộ

`npm test` kiểm tra calendar tháng Việt Nam, HTTP auth, chữ ký SDK, không tin redirect và provider failure. Để chạy Rules/integration, dùng Java 21+ và Firestore emulator; từ app/functions chạy emulator với demo project rồi chạy `node --test tests/premium-rules.emulator.test.cjs` và từ backend chạy `node --test test/firestore.integration.test.js`. Integration chỉ chạy khi `FIRESTORE_EMULATOR_HOST` có giá trị và `GCLOUD_PROJECT` bắt đầu `demo-`.

## Sau khi nối live

Thử merchant test environment trước: tạo đơn; hủy rồi mua lại; đóng app khi checkout; webhook trùng; gia hạn gói thứ hai; đổi account; expiry/quota. Không dùng payment thật mà không user thao tác duyệt. Chưa có host/keys thì source chạy unit tests được, nhưng checkout live chưa hoạt động.

Nếu đã trả tiền mà app vẫn pending, kiểm tra webhook delivery trong payOS và API logs; backend chỉ trả 2xx sau khi commit grant hoặc nhận duplicate/probe hợp lệ. Khi database/upstream lỗi, provider có thể retry. Giữ order documents/receipts để chống grant trùng; chưa tự xóa chúng khi D10 chưa được chốt. Không bật TTL tùy ý. Không tự động hoàn tiền hoặc hủy entitlement khi chỉ nhận redirect cancel.

Nguồn: https://payos.vn/docs/sdks/back-end/node/ và https://payos.vn/docs/api/.
