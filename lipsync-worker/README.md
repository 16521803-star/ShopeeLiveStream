# DinCox Free AI Lip-Sync Worker (MuseTalk + edge-tts)

Worker Python giúp **DinCox Live Studio** sinh giọng đọc tiếng Việt miễn phí (`edge-tts`: Hoài My / Nam Minh) và ghép khẩu hình môi khớp 100% lên video MC MP4 hoặc ảnh chân dung (`MuseTalk v1.5` / `Wav2Lip`) hoàn toàn **0 đồng**.

## Cách 1: Chạy miễn phí trên Google Colab GPU T4 (Không cần máy có GPU)
1. Mở Google Colab (`colab.research.google.com`) -> tải file `colab_lipsync_worker.ipynb` trong thư mục này lên.
2. Chọn **Runtime ➔ Change runtime type ➔ T4 GPU**.
3. Bấm **Runtime ➔ Run all**.
4. Chờ ~3–4 phút cài đặt, copy đường link `https://xxxx.trycloudflare.com` hiện ở cell cuối và dán vào ô **AI Lip-Sync Worker URL** trong Studio.

## Cách 2: Chạy Local trên máy có NVIDIA GPU (RTX 3060 / 4060 trở lên)
```bash
# 1. Cài dependencies
pip install -r requirements.txt

# 2. Clone MuseTalk (hoặc Wav2Lip) và tải weights theo hướng dẫn của TMElyralab/MuseTalk
# Đặt biến môi trường trỏ tới thư mục MuseTalk:
set MUSETALK_DIR=D:\AI\MuseTalk

# 3. Khởi chạy API Worker
uvicorn server:app --host 0.0.0.0 --port 8000
```
Mặc định Web Studio kết nối tới `http://localhost:8000`.
