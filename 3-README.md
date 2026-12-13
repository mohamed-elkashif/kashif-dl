# Kashif Download

خدمة صغيرة بتنزّل فيديو أو صوت (MP3) من لينك ثريدز / يوتيوب / انستجرام / فيسبوك.

- `POST /info` — `{url, mode}` → عنوان + الجودات المتاحة
- `GET /file?token=&format=&mode=` — الملف نفسه
- `GET /health` — للتأكد إن الخدمة صاحية

بتستخدم [yt-dlp](https://github.com/yt-dlp/yt-dlp) و ffmpeg. التنزيل للاستعمال الشخصي، وإعادة نشر فيديو حد تاني محتاجة إذنه.

إنشاء وتطوير / محمد الكاشف / mhmmdelkashif@gmail.com
