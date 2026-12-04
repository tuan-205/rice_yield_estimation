# Ước lượng năng suất lúa

Khuyến nghị **Python 3.12 64-bit** (hỗ trợ 3.11–3.12). Chạy các lệnh từ gốc repository. Mô hình đã chọn và dữ liệu web đã được lưu, không cần huấn luyện lại sau khi pull.

## Cài đặt và chạy trên máy

```sh
git pull
python -m venv .venv
```

Windows PowerShell: `.venv\Scripts\Activate.ps1` (nếu máy chặn kích hoạt, dùng trực tiếp `.venv\Scripts\python.exe` thay cho `python`). macOS/Linux: `source .venv/bin/activate`.

```sh
python -m pip install --upgrade pip
python -m pip install -r requirements.txt
python -m web.run_local --credentials "C:\Users\ascha\Documents\=TAI LIEU DAI HOC CAN THO=\Nam4\HK1\NLNKHMT\test-gee-api\gee-key.json" --check-gee
```

Mở **http://127.0.0.1:8080**. Lịch sử và CSV dùng mô hình ở backend, không cần tài khoản GEE. Chế độ Vụ mới cần cấu hình GEE theo [hướng dẫn web](web/README.md). Các phiên bản thư viện mô hình được ghim để nạp đúng artifact đã lưu; XGBoost có lựa chọn gói theo hệ điều hành.

## Huấn luyện lại và lưu mô hình cho web

```sh
python notebook/train.py
```

Lệnh chạy toàn bộ notebook bằng chính Python trong môi trường hiện tại; nếu lỗi sẽ dừng. Khi thành công, notebook giữ output và xuất dữ liệu web. Có thể chạy tương tác bằng VS Code/Jupyter, chọn kernel của `.venv`, Restart Kernel → Run All, sau đó chạy `python web/tools/export_browser_model.py`.

- Ứng viên hiện tại: Extra Trees, Gradient Boosting, XGBoost, CatBoost, Ridge, SVR và KNN. Ridge/SVR/KNN có pipeline điền thiếu, chuẩn hóa số và one-hot riêng. Tham số được giữ cố định; chưa tái tìm kiếm siêu tham số cho tập ứng viên mới.
- CV tiến theo năm 2016/2017/2018 tạo dự đoán OOF cho cả bảy ứng viên. Sàng lọc theo mốc xu hướng tỉnh–vụ, MAE, ổn định theo năm/seed và khoảng cách train/validation; sau đó xem tương quan sai số OOF và họ thuật toán để chọn tối đa bốn base. Meta learner là Ridge trên 76 dự đoán OOF. `rice_base_selection.csv`, `rice_oof_error_correlation.csv`, `rice_seed_stability.csv` và `rice_stacking_comparison.csv` ghi chi tiết.
- CatBoost thử 10 cấu hình nông và có điều chuẩn; chọn bằng MAE gộp của ba fold tiến theo năm, phá hòa bằng RMSE rồi mã ứng viên. `rice_catboost_parameter_search.csv` lưu toàn bộ phép thử; Test không tham gia chọn tham số.
- Những CSV/biểu đồ `rice_tuning_trials`, `rice_tuning_summary`, `rice_tuning_before_after` và `figures/08*` còn trong thư mục báo cáo thuộc thí nghiệm cũ; pipeline mới không cập nhật chúng. Dùng các file OOF/sàng lọc nói trên để đọc thí nghiệm hiện tại.
- Test 2019–2022 so sánh stack với từng ứng viên. Mô hình được lưu theo MAE Test thấp nhất, hòa bằng RMSE rồi tên. Test đã từng dùng chọn mô hình nên điểm mô hình thắng không phải đánh giá độc lập; cần dữ liệu mới để kiểm tra.
- `models/model_comparison/rice_best_model.joblib` chứa đúng mô hình thắng và tiền xử lý cần thiết (nếu stacking thắng, chứa 4 base cùng meta learner).
- `rice_best_model_metadata.json` cùng thư mục lưu schema, tham số, phiên bản và chỉ số; `reports/model_comparison/` lưu bảng so sánh và biểu đồ.
- Kết quả hiện tại: **CatBoost** 200 cây, depth 2, learning rate 0.05, L2 10 thắng với MAE **0.4102 tấn/ha** (cũ 0.4160); RMSE **0.7143** (cũ 0.7063). Stacking Ridge đa dạng đạt MAE **0.6092 tấn/ha**. Mức giảm MAE nhỏ và Test đã từng được dùng chọn mô hình, nên cần dữ liệu mới để kiểm tra độc lập.
- Web nạp trực tiếp artifact được chọn qua `POST /v1/predict`; không huấn luyện lại trong request. Sau huấn luyện/xuất bundle, khởi động lại backend và tải lại trang để nạp phiên bản mới.

Chỉ nạp file joblib từ repository/nguồn bạn tin cậy. Không commit `.venv` hoặc file khóa GEE.

## Kiểm tra

```sh
python -m pip install -r requirements-dev.txt
python -m unittest web.tests.test_api web.tests.test_model_service -v
```

Với Node.js 20+ và backend đang chạy ở cổng 8080:

```sh
cd web
npm ci
```

PowerShell: `$env:PREDICTION_API="http://127.0.0.1:8080"`; macOS/Linux: `export PREDICTION_API=http://127.0.0.1:8080`. Sau đó chạy `npm test`, `node tests/ui.test.mjs`, `node tests/local-ui.test.mjs`, `node tests/interface.test.mjs`.
